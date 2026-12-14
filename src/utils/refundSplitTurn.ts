import type { Payload, PayloadRequest } from 'payload'

import { getTransactionID, getTransactionSession, resolveSqlTable, runAfterCommit, sqlIdLiteral, toSnakeCase } from '@xtr-dev/payload-tx'

import { refusal } from './refusal'
import { isSerializationFailure, isTransientTransactionError } from './transientError'

/**
 * Makes the refunds of one payment calculate their tax split one after another.
 *
 * A refund's split is what is left of the payment's tax after the refunds that came before
 * it, so it is calculated from the refunds that are stored at that moment. Two refunds of one
 * payment that are created at the same moment would each find none and both be split as the
 * first, and together return more tax than the invoice has. So before a refund reads the
 * earlier ones, it makes sure that no other refund of the same payment is between reading
 * and being stored. How, and for whom that holds, depends on the database:
 *
 * - Postgres: the payment's row is written in the request's transaction, with the value it
 *   already has, which locks the row until the transaction ends. A second refund waits there,
 *   also on another server. At the default isolation level, `read committed`, it then goes on
 *   and reads the first refund, which is committed by then. At `repeatable read` and
 *   `serializable` it cannot: its transaction keeps reading the database as it was when the
 *   transaction started, without the first refund. Postgres ends such a transaction when it
 *   writes a row that was changed after it started, which is why the row is written and not
 *   just locked. That request is refused with a 503 that says "try again" and stores nothing,
 *   as on MongoDB below. The row lock does not hold up reads of the payment, nor inserts of
 *   documents that refer to it.
 * - MongoDB with transactions (a replica set): the payment's `updatedAt` is written in the
 *   request's transaction. MongoDB does not make a second transaction wait: it ends the one
 *   that writes a document another transaction has changed since it started, on any server.
 *   That request is refused with a 503 that says "try again" and stores nothing; the error
 *   keeps MongoDB's `TransientTransactionError` label, which `refundPayment` and the plugin's
 *   recording of provider refunds answer by trying again themselves.
 * - SQLite, MongoDB without a replica set, and any request that runs without a transaction:
 *   the refunds of one payment take turns inside the server process. A turn ends when the
 *   refund is stored (with a transaction: when it ends), or after {@link TURN_LEASE_MS} when
 *   the create failed or hangs. Requests handled by different processes on one database are
 *   not kept apart; nothing in such a database can make them wait for each other.
 */

/**
 * How long a refund may keep its turn in the server process, in milliseconds. Storing a
 * refund takes milliseconds once its split is known. A create that fails after that point
 * (validation by Payload, a unique key) is not reported to any hook, so its turn ends by
 * this limit, and the next refund of the same payment waits that long at most.
 */
const TURN_LEASE_MS = 5_000

/** The last turn given out per payment, by Payload instance. A turn resolves when it ends. */
const lastTurns = new WeakMap<Payload, Map<string, Promise<void>>>()

/** Ends the turn a request holds, by request. */
const heldTurns = new WeakMap<PayloadRequest, Set<() => void>>()

/** The parts of Payload's database adapters this file uses; none is in Payload's public types. */
interface AdapterInternals {
  collections?: Record<
    string,
    { updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>, options: Record<string, unknown>) => Promise<unknown> } | undefined
  >
  drizzle?: unknown
  execute?: (args: { db?: unknown; drizzle?: unknown; raw: string }) => Promise<unknown>
  name?: string
}

/**
 * The refusal for a refund whose transaction the database ended because another refund of the
 * payment was stored at the same moment. It carries MongoDB's `TransientTransactionError`
 * label on Postgres too: that label is how the plugin's own callers (`refundPayment`, the
 * recording of provider refunds) tell that they should run the create again.
 */
const refundAtTheSameMoment = () =>
  Object.assign(refusal('Another refund of this payment was being stored at the same moment. Try again.', { status: 503 }), {
    errorLabels: ['TransientTransactionError'],
  })

/**
 * Returns once the request may read the earlier refunds of payment `paymentId` and calculate
 * its own split from them. `paymentId` is the id as the database returned it. Call
 * {@link passRefundSplitTurn} when the refund is stored.
 */
export async function holdRefundSplitTurn(req: PayloadRequest, paymentsSlug: string, paymentId: number | string): Promise<void> {
  const { payload } = req
  const db = payload.db as unknown as AdapterInternals
  const transactionID = await getTransactionID(payload, req)

  if (transactionID !== undefined && db.name === 'postgres') {
    const tableName = toSnakeCase(paymentsSlug)
    const writable = resolveSqlTable(payload, tableName, ['id', 'updated_at'])
    const table = writable ?? resolveSqlTable(payload, tableName, ['id'])
    if (table && typeof db.execute === 'function') {
      const id = sqlIdLiteral(payload, paymentId)
      try {
        await db.execute({
          db: await getTransactionSession(payload, req),
          drizzle: db.drizzle,
          // The write stores the value the column already has. A payments table without the
          // column (a host that turned `timestamps` off) is only locked, which keeps refunds
          // apart at `read committed` alone.
          raw: writable
            ? `UPDATE ${table} SET "updated_at" = "updated_at" WHERE "id" = ${id}`
            : `SELECT "id" FROM ${table} WHERE "id" = ${id} FOR NO KEY UPDATE`,
        })
      } catch (error) {
        if (!isSerializationFailure(error)) {
          throw error
        }
        throw refundAtTheSameMoment()
      }
      return
    }
  }

  if (transactionID !== undefined && db.name === 'mongoose') {
    const model = db.collections?.[paymentsSlug]
    if (model) {
      try {
        // Through the Mongoose model, which casts the id to the type the collection uses.
        await model.updateOne({ _id: paymentId }, { $set: { updatedAt: new Date() } }, { session: await getTransactionSession(payload, req) })
      } catch (error) {
        if (!isTransientTransactionError(error)) {
          throw error
        }
        throw refundAtTheSameMoment()
      }
      return
    }
  }

  const turns = lastTurns.get(payload) ?? new Map<string, Promise<void>>()
  lastTurns.set(payload, turns)
  const key = `${paymentsSlug}:${String(paymentId)}`
  const previous = turns.get(key)
  let end: () => void = () => undefined
  const turn = new Promise<void>((resolve) => {
    end = resolve
  })
  turns.set(key, turn)
  await previous

  const lease = setTimeout(end, TURN_LEASE_MS)
  lease.unref?.()
  const held = heldTurns.get(req) ?? new Set<() => void>()
  heldTurns.set(req, held)
  const pass = () => {
    clearTimeout(lease)
    held.delete(pass)
    // The entry is only removed by the turn that is still the last one; a later turn has
    // replaced it and is waiting on this one.
    if (turns.get(key) === turn) {
      turns.delete(key)
    }
    end()
  }
  held.add(pass)
}

/**
 * Ends the turns the request holds in the server process. Without a transaction the refund is
 * stored and visible when this is called. With one (SQLite with `transactionOptions`) it is
 * only visible after the commit, so the turn is passed on when the transaction ends, whichever
 * way. Does nothing for a request that holds no turn.
 */
export async function passRefundSplitTurn(req: PayloadRequest): Promise<void> {
  const held = heldTurns.get(req)
  if (!held || held.size === 0) {
    return
  }
  const passAll = () => {
    for (const pass of [...held]) {
      pass()
    }
  }
  const transactionID = await getTransactionID(req.payload, req)
  if (transactionID === undefined) {
    passAll()
    return
  }
  try {
    runAfterCommit(
      req.payload,
      transactionID,
      () => {
        passAll()
        return Promise.resolve()
      },
      passAll,
    )
  } catch {
    // The transaction ended in the meantime, so there is no commit left to wait for.
    passAll()
  }
}
