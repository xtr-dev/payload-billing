import type { Payload, PayloadRequest } from 'payload'

import { getTransactionID, getTransactionSession, resolveSqlTable, runAfterCommit, sqlIdLiteral, toSnakeCase } from '@xtr-dev/payload-tx'

import { refusal } from './refusal'
import { isTransientTransactionError } from './transientError'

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
 * - Postgres: the payment's row is locked (`FOR NO KEY UPDATE`) until the request's
 *   transaction ends. A second refund waits there, also on another server, and reads the
 *   first one once it is committed. The lock does not hold up reads of the payment, nor
 *   inserts of documents that refer to it.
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
 * Returns once the request may read the earlier refunds of payment `paymentId` and calculate
 * its own split from them. `paymentId` is the id as the database returned it. Call
 * {@link passRefundSplitTurn} when the refund is stored.
 */
export async function holdRefundSplitTurn(req: PayloadRequest, paymentsSlug: string, paymentId: number | string): Promise<void> {
  const { payload } = req
  const db = payload.db as unknown as AdapterInternals
  const transactionID = await getTransactionID(payload, req)

  if (transactionID !== undefined && db.name === 'postgres') {
    const table = resolveSqlTable(payload, toSnakeCase(paymentsSlug), ['id'])
    if (table && typeof db.execute === 'function') {
      await db.execute({
        db: await getTransactionSession(payload, req),
        drizzle: db.drizzle,
        raw: `SELECT "id" FROM ${table} WHERE "id" = ${sqlIdLiteral(payload, paymentId)} FOR NO KEY UPDATE`,
      })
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
        const again = refusal('Another refund of this payment was being stored at the same moment. Try again.', { status: 503 })
        // Callers that repeat an operation MongoDB ended tell by this label.
        Object.assign(again, { errorLabels: ['TransientTransactionError'] })
        throw again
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
