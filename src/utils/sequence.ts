import type { Payload, PayloadRequest } from 'payload'

import { randomUUID } from 'crypto'
import {
  getTransactionID,
  getTransactionSession,
  resolveSqlTable,
  runAfterCommit,
  sqlLiteral,
  toSnakeCase,
} from '@xtr-dev/payload-tx'

import { refusal } from './refusal'
import { wait } from './transientError'

/**
 * Counters for number series (invoice numbers today, credit notes later). A series is one
 * document in the sequences collection: `key` names it and `value` is the last number handed
 * out.
 *
 * A counter has to give every caller a different number, also when several servers ask at the
 * same moment, and it should give a number back when the document it was drawn for is not stored
 * after all. Both follow from one rule: the counter is raised by a single statement that the
 * database applies to one caller at a time, and that statement is part of the transaction of the
 * request that stores the document. What that gives per database:
 *
 * - Postgres: `INSERT … ON CONFLICT DO UPDATE … RETURNING` locks the counter's row until the
 *   request's transaction ends. A second request waits for that, then counts on from the
 *   committed value. A request that fails rolls its increment back: no number is lost.
 * - SQLite with `transactionOptions`: the same statement in the request's transaction, with the
 *   same result. SQLite lets one transaction write at a time.
 * - SQLite without transactions (Payload's default): the statement commits on its own. Numbers
 *   are still unique and consecutive, but a create that fails afterwards has used its number.
 * - MongoDB as a replica set: one `findOneAndUpdate` in the request's transaction, so a failed
 *   request gives its number back. MongoDB does not make a second transaction wait for a
 *   document the first one wrote: it aborts one of them with a write conflict. So requests take
 *   turns before they touch the counter, see {@link holdSequenceTurn}.
 * - MongoDB without a replica set: the `findOneAndUpdate` commits on its own, as on SQLite
 *   without transactions.
 */

/** The parts of Payload's database adapters this file reads; none is in Payload's public types. */
interface AdapterInternals {
  /** Mongoose models by collection slug (MongoDB adapter). */
  collections?: Record<string, { collection: MongoCollection } | undefined>
  /** The adapter's Drizzle database (Postgres and SQLite adapters). */
  drizzle?: unknown
  /** Runs raw SQL on `db` when given (a transaction), on `drizzle` otherwise. */
  execute?: (args: { db?: unknown; drizzle?: unknown; raw: string }) => Promise<{ rows?: unknown[] }>
  /** `'serial'` for numeric ids, `'uuid'` or `'uuidv7'` for text ids (Drizzle adapters). */
  idType?: string
  /** `'mongoose'` on the MongoDB adapter, `'postgres'` or `'sqlite'` on the Drizzle ones. */
  name?: string
}

/** The part of the MongoDB driver's collection this file uses. */
interface MongoCollection {
  findOneAndUpdate: (
    filter: Record<string, unknown>,
    update: Record<string, unknown> | Record<string, unknown>[],
    options: Record<string, unknown>,
  ) => Promise<unknown>
  updateOne: (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<unknown>
}

const internals = (payload: Payload) => payload.db as unknown as AdapterInternals

const isMongo = (payload: Payload) => internals(payload).name === 'mongoose'

const mongoCollection = (payload: Payload, collectionSlug: string): MongoCollection => {
  const model = internals(payload).collections?.[collectionSlug]
  if (!model) {
    throw new Error(`The sequences collection "${collectionSlug}" is not in the Payload config`)
  }
  return model.collection
}

interface NextSequenceValueArgs {
  /** Slug of the sequences collection. */
  collection: string
  /** Names the series, for example `invoice:2026`. */
  key: string
  /** The value the first call for this key returns. Later calls ignore it. */
  startAt: number
}

/**
 * Raises the counter of series `key` by one and returns the new value; the first call for a key
 * creates the counter and returns `startAt`. The write joins the transaction of `req` when it
 * has an open one, and is then undone with it.
 */
export async function nextSequenceValue(
  req: PayloadRequest,
  { collection, key, startAt }: NextSequenceValueArgs,
): Promise<number> {
  const { payload } = req
  if (!Number.isSafeInteger(startAt) || startAt < 0) {
    throw new Error(`The first number of series "${key}" must be a whole number of 0 or more, got ${String(startAt)}`)
  }

  if (isMongo(payload)) {
    // `undefined` without an open transaction; the update then commits on its own.
    const session = await getTransactionSession(payload, req)
    // An update pipeline, because the counter's start depends on whether the document exists:
    // `$inc` together with `$setOnInsert` on the same field is refused by MongoDB.
    const result = await mongoCollection(payload, collection).findOneAndUpdate(
      { key },
      [
        {
          $set: {
            createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
            updatedAt: '$$NOW',
            value: { $cond: [{ $isNumber: '$value' }, { $add: ['$value', 1] }, startAt] },
          },
        },
      ],
      { includeResultMetadata: false, returnDocument: 'after', upsert: true, ...(session ? { session } : {}) },
    )
    return readCounter(key, result)
  }

  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', 'key', 'value', 'created_at', 'updated_at'])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(
      `Cannot count series "${key}": the database adapter "${db.name ?? 'unknown'}" is not one of Payload's ` +
        `Postgres, SQLite or MongoDB adapters, or the table of the "${collection}" collection is missing ` +
        '(run your migrations). Set invoiceNumbers to "timestamp" to number invoices without a counter.',
    )
  }

  // A text id has no default in the database on SQLite (Payload generates it), so the row
  // brings its own. A numeric id is left to the database.
  const withId = typeof db.idType === 'string' && db.idType.startsWith('uuid')
  const now = sqlLiteral(payload, new Date())
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  // One statement that creates the counter or raises it, so no two callers can both create it
  // or both read the same value. `s` names the stored row in the update.
  const result = await db.execute({
    db: session,
    drizzle: db.drizzle,
    raw:
      `INSERT INTO ${table} AS s (${withId ? '"id", ' : ''}"key", "value", "created_at", "updated_at") ` +
      `VALUES (${withId ? `${sqlLiteral(payload, randomUUID())}, ` : ''}${sqlLiteral(payload, key)}, ` +
      `${sqlLiteral(payload, startAt)}, ${now}, ${now}) ` +
      `ON CONFLICT ("key") DO UPDATE SET "value" = s."value" + 1, "updated_at" = ${now} ` +
      'RETURNING "value"',
  })
  return readCounter(key, result?.rows?.[0])
}

/** Reads `value` from what the database returned for a counter and refuses anything but a number. */
const readCounter = (key: string, row: unknown): number => {
  const value = Number((row as { value?: unknown } | null | undefined)?.value)
  if (!Number.isSafeInteger(value)) {
    throw new Error(`The database returned no value for the counter of series "${key}"`)
  }
  return value
}

/** How long a turn may be kept before another request may take it over, in milliseconds. */
const TURN_LEASE_MS = 60_000
/** How long a request waits for its turn before it gives up, in milliseconds. */
const TURN_WAIT_MS = 20_000

/** The turns held by this process, by Payload instance and transaction id. */
const heldTurns = new WeakMap<Payload, Set<number | string>>()

/**
 * Makes requests that are about to draw a number take turns, on MongoDB with transactions. It
 * returns once it is this request's turn; the turn is handed on when the request's transaction
 * ends, committed or not. On any other database it returns at once: there the counter's
 * statement waits by itself.
 *
 * Why MongoDB needs it: a transaction there reads the data as it was at its first operation,
 * and a write to a document that another transaction changed since then (or is changing now) is
 * refused with a write conflict, which ends the whole transaction. Two requests that each raise
 * the counter in their own transaction can therefore not overlap. A turn is a lock document
 * (`lock:<name>` in the sequences collection) that is written outside of any transaction; a
 * request that finds it taken waits and asks again. Because a request takes its turn before its
 * transaction has run anything, the transaction's view of the data starts after the previous
 * holder's commit, and its increment cannot conflict.
 *
 * Call it before the request's first database operation (the collection's `beforeOperation`
 * hook). A transaction that had already read something when it took its turn can still be
 * refused with a write conflict, when another request committed a number in between; the caller
 * of such a transaction runs it again, as for any write conflict on MongoDB.
 *
 * A server that stops while it holds the turn leaves the lock document behind. It names a time
 * (`lockedUntil`) after which the turn may be taken over. That time is longer than MongoDB lets
 * a transaction live by default (60 seconds), so the holder's increment is gone by then.
 */
export async function holdSequenceTurn(req: PayloadRequest, collection: string, name: string): Promise<void> {
  const { payload } = req
  if (!isMongo(payload)) {
    return
  }
  const transactionID = await getTransactionID(payload, req)
  if (transactionID === undefined) {
    return
  }
  // One request can store several invoices in one transaction; it keeps the turn it has.
  const held = heldTurns.get(payload) ?? new Set()
  heldTurns.set(payload, held)
  if (held.has(transactionID)) {
    return
  }
  held.add(transactionID)

  const locks = mongoCollection(payload, collection)
  const key = `lock:${name}`
  const token = randomUUID()
  const release = async () => {
    held.delete(transactionID)
    try {
      await locks.updateOne({ key, lockToken: token }, { $set: { lockedUntil: null, lockToken: null } })
    } catch (error) {
      // The lock then stays until `lockedUntil`. Requests wait that long at most.
      payload.logger.error(`Could not hand on the turn for number series "${name}": ${String(error)}`)
    }
  }

  const deadline = Date.now() + TURN_WAIT_MS
  for (let attempt = 0; ; attempt += 1) {
    const now = new Date()
    let taken: unknown = null
    try {
      taken = await locks.findOneAndUpdate(
        { $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }], key },
        { $set: { lockedUntil: new Date(now.getTime() + TURN_LEASE_MS), lockToken: token, updatedAt: now }, $setOnInsert: { createdAt: now } },
        { includeResultMetadata: false, returnDocument: 'after', upsert: true },
      )
    } catch (error) {
      // The lock document exists and is held, so the upsert tried to insert a second one and
      // the unique index on `key` refused it (E11000). That is the "not your turn yet" answer.
      if ((error as { code?: unknown })?.code !== 11000) {
        held.delete(transactionID)
        throw error
      }
    }
    if (taken) {
      break
    }
    if (Date.now() > deadline) {
      held.delete(transactionID)
      throw refusal(
        `Timed out waiting for a number from series "${name}": other requests held it for ${TURN_WAIT_MS / 1000} seconds. Try again.`,
        { status: 503 },
      )
    }
    // Short waits first: the holder is usually one document write away from its commit.
    await wait(Math.min(5 + attempt * 5, 50) + Math.random() * 5)
  }

  try {
    // Registered for both ends of the transaction: the turn is handed on after a commit and
    // after a rollback alike.
    runAfterCommit(payload, transactionID, release, () => void release())
  } catch (error) {
    // The transaction ended while this request waited, so nothing will end it again.
    await release()
    throw error
  }
}
