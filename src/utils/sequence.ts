import type { Payload, PayloadRequest } from 'payload'

import { createHash, randomUUID } from 'crypto'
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
 * Two properties are kept apart, because they do not cost the same:
 *
 * 1. No two callers ever get the same value. This rests on nothing but the database applying
 *    one statement to one document at a time: on SQL an upsert on the unique `key` column, on
 *    MongoDB a `findOneAndUpdate` on a fixed `_id`. It needs no lock, no secondary index and no
 *    transaction, and holds on every database Payload supports.
 * 2. A value is given back when the document it was drawn for is not stored after all (no
 *    gaps). This needs the increment to be part of the transaction that stores the document,
 *    so it only exists on a database with transactions, and it means that requests draw one
 *    after another, each for as long as its transaction lasts:
 *    - Postgres, and SQLite with `transactionOptions`: the statement locks the counter's row
 *      until the request's transaction ends. A second request waits there.
 *    - MongoDB as a replica set: MongoDB does not make a second transaction wait for a
 *      document the first one wrote, it aborts one of the two with a write conflict. So
 *      requests queue up before they touch the counter, see {@link holdSequenceTurn}. The
 *      queue is only about availability: if it fails, a request is refused, never numbered
 *      twice.
 *    - SQLite without transactions and MongoDB without a replica set: the increment commits
 *      on its own. A create that fails afterwards has used its number.
 */

/** The parts of Payload's database adapters this file reads; none is in Payload's public types. */
interface AdapterInternals {
  /**
   * Mongoose models by collection slug (MongoDB adapter). `base` is the Mongoose instance the
   * model belongs to; it is read for its `ObjectId` class.
   */
  collections?: Record<
    string,
    | {
        base?: { Types?: { ObjectId?: new (hex: string) => unknown } }
        collection: MongoCollection
        /** Resolves when Mongoose has built the model's indexes, rejects when a build failed. */
        init?: () => Promise<unknown>
      }
    | undefined
  >
  /** SQLite adapter: how long a statement waits for a locked file, in milliseconds; 0 is "not at all". */
  busyTimeout?: number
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
  createIndex: (keys: Record<string, 1>, options: Record<string, unknown>) => Promise<unknown>
  deleteOne: (filter: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>
  findOne: (filter: Record<string, unknown>, options?: Record<string, unknown>) => Promise<null | Record<string, unknown>>
  findOneAndUpdate: (
    filter: Record<string, unknown>,
    update: Record<string, unknown> | Record<string, unknown>[],
    options: Record<string, unknown>,
  ) => Promise<null | Record<string, unknown>>
  indexes: () => Promise<Array<{ key?: Record<string, unknown>; unique?: boolean }>>
  updateOne: (
    filter: Record<string, unknown>,
    update: Record<string, unknown> | Record<string, unknown>[],
    options?: Record<string, unknown>,
  ) => Promise<{ modifiedCount?: number }>
}

const internals = (payload: Payload) => payload.db as unknown as AdapterInternals

const isMongo = (payload: Payload) => internals(payload).name === 'mongoose'

const mongoCollection = (payload: Payload, collectionSlug: string): MongoCollection => {
  const model = internals(payload).collections?.[collectionSlug]
  if (!model) {
    throw new Error(`The collection "${collectionSlug}" is not in the Payload config`)
  }
  return model.collection
}

/**
 * The `_id` of the sequences document called `name` on MongoDB: an ObjectId made from the
 * name, so the same name is the same document on every server.
 *
 * Counters and the queue are found by `_id` and not by their `key` field, because `_id` is the
 * one index MongoDB always has. The unique index on `key` is built by Payload in the background
 * after the first start, and a design that needed it gave several counter documents for one
 * series while it was missing. The id is an ObjectId like every other id of the collection, so
 * Payload reads these documents like any other.
 */
const mongoSequenceId = (payload: Payload, collection: string, name: string): unknown => {
  const ObjectId = internals(payload).collections?.[collection]?.base?.Types?.ObjectId
  if (!ObjectId) {
    throw new Error(`Cannot address documents of "${collection}": its Mongoose model does not expose ObjectId`)
  }
  return new ObjectId(createHash('sha256').update(name).digest('hex').slice(0, 24))
}

/** MongoDB's error code for inserting a second document with a unique value (here: the `_id`). */
const MONGO_DUPLICATE_KEY = 11000
/** MongoDB's error codes for an index that exists with other options, or under another name. */
const MONGO_INDEX_CONFLICTS = [85, 86]
/** MongoDB's error code for a write that lost against another transaction's write. */
const MONGO_WRITE_CONFLICT = 112
/**
 * MongoDB's error code for an operation in a transaction that could not get its lock on the
 * collection at once, which happens while an index of that collection is being built.
 */
const MONGO_LOCK_TIMEOUT = 24

/** Whether MongoDB ended the request's transaction for a reason that sending it again resolves. */
const isMongoRetryable = (error: unknown): boolean =>
  mongoErrorCode(error) === MONGO_WRITE_CONFLICT || mongoErrorCode(error) === MONGO_LOCK_TIMEOUT

/** The collections whose background index builds were waited for, per Payload instance. */
const settledIndexBuilds = new WeakMap<Payload, Map<string, Promise<void>>>()

/**
 * Waits, once per server process, until Mongoose is done building the indexes of
 * `collection`. Payload starts those builds in the background when it connects, and while one
 * runs, a transaction that touches the collection can be refused its lock. Requests that are
 * about to use the collection in a transaction wait here first, outside of that transaction.
 * A build that failed is not this function's concern and does not stop the caller.
 */
const indexBuildsSettled = (payload: Payload, collection: string): Promise<void> => {
  const settled = settledIndexBuilds.get(payload) ?? new Map<string, Promise<void>>()
  settledIndexBuilds.set(payload, settled)
  let waiting = settled.get(collection)
  if (!waiting) {
    const model = internals(payload).collections?.[collection]
    waiting = Promise.resolve(model?.init?.()).then(
      () => undefined,
      () => undefined,
    )
    settled.set(collection, waiting)
  }
  return waiting
}

const mongoErrorCode = (error: unknown): unknown => (error as { code?: unknown } | null)?.code

/**
 * Runs an upsert on a fixed `_id` and repeats it when it lost the race to insert the document:
 * two upserts that both find nothing both try to insert, and MongoDB refuses the second with a
 * duplicate key error instead of applying it as an update. The repeat finds the document.
 */
const upsertById = async <T>(run: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (mongoErrorCode(error) !== MONGO_DUPLICATE_KEY || attempt >= 5) {
        throw error
      }
    }
  }
}

/** Names a counter and a value of it. */
interface SequenceValueArgs {
  /** Slug of the sequences collection. */
  collection: string
  /** Names the series, for example `invoice:2026`. */
  key: string
  value: number
}

interface NextSequenceValueArgs {
  /** Slug of the sequences collection. */
  collection: string
  /** Names the series, for example `invoice:2026`. */
  key: string
  /**
   * The lowest value the series hands out: the first call returns it, and a counter that is
   * below it jumps to it. A counter that is past it counts on by one.
   */
  startAt: number
}

const sqlSequencesTable = (payload: Payload, collection: string, key: string): string => {
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', 'key', 'value', 'created_at', 'updated_at'])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(
      `Cannot count series "${key}": the database adapter "${db.name ?? 'unknown'}" is not one of Payload's ` +
        `Postgres, SQLite or MongoDB adapters, or the table of the "${collection}" collection is missing ` +
        '(run your migrations). Set invoiceNumbers to "timestamp" to number invoices without a counter.',
    )
  }
  return table
}

/**
 * The Payload instances on SQLite that were refused a write because the file was locked. See
 * {@link noteLockedSqliteFile}.
 */
const sqliteFilesSeenLocked = new WeakSet<Payload>()

/** Whether the SQLite adapter gives up on a locked file at once (`busyTimeout` missing or 0). */
const sqliteDoesNotWait = (payload: Payload): boolean => {
  const db = internals(payload)
  return db.name === 'sqlite' && !(typeof db.busyTimeout === 'number' && db.busyTimeout > 0)
}

const isSqliteBusy = (error: unknown): boolean => {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    const { cause, code, message } = current as { cause?: unknown; code?: unknown; message?: unknown }
    if ((typeof code === 'string' && code.startsWith('SQLITE_BUSY')) || (typeof message === 'string' && /database is locked/i.test(message))) {
      return true
    }
    current = cause
  }
  return false
}

const SQLITE_LOCKED_MESSAGE =
  'This server process was refused a write because the SQLite file was locked by another process. After such an ' +
  "error Payload's SQLite adapter can answer writes that never reach the file, so this process issues no further " +
  'invoice numbers. Restart it, and run a single server process on the file (or use Postgres). A busyTimeout on ' +
  'sqliteAdapter (for example 20000) makes the error rarer, not impossible.'

/**
 * Looks at an error of a write, and when it says that the SQLite file was locked, stops this
 * server process from numbering invoices (see {@link refuseIfSqliteFileWasLocked}) and logs why,
 * once.
 *
 * One process never locks itself out without transactions, so that error means a second
 * process writes to the same file. After it, Payload's SQLite adapter was measured to go on
 * answering creates with documents that are not in the file afterwards, counter included:
 * the numbers such a process hands out are issued again after its restart. That was seen
 * with `busyTimeout` at 0 and, under load, with 20 seconds. Nothing in the plugin can repair
 * it. Requests in a transaction (`transactionOptions`) are left alone: there the adapter
 * reports a busy file for requests of one process too, and rolls back what failed.
 *
 * The plugin sees the error in two places only: at its own statement that draws a number, and
 * in an invoice request over REST or GraphQL that failed with it (the collection's
 * `afterError` hook). A write of the Local API that Payload itself runs is not seen.
 */
export const noteLockedSqliteFile = (payload: Payload, error: unknown, inTransaction: boolean): void => {
  if (inTransaction || internals(payload).name !== 'sqlite' || !isSqliteBusy(error) || sqliteFilesSeenLocked.has(payload)) {
    return
  }
  sqliteFilesSeenLocked.add(payload)
  payload.logger.error(`[@xtr-dev/payload-billing] ${SQLITE_LOCKED_MESSAGE}`)
}

/**
 * Refuses to draw a number in a server process that has seen its SQLite file locked, with a
 * 503 that names the cause: a number drawn now could be one that never reaches the file.
 */
const refuseIfSqliteFileWasLocked = (payload: Payload): void => {
  if (sqliteFilesSeenLocked.has(payload)) {
    throw refusal(SQLITE_LOCKED_MESSAGE, { status: 503 })
  }
}

/**
 * Tells the host at start, once, that its SQLite adapter does not wait for a locked file. With
 * one server process that is harmless; with several on one file it loses writes (see
 * {@link noteLockedSqliteFile}), and the number of processes cannot be seen from inside
 * one of them, so the setting is what is reported.
 */
export const warnIfSqliteDoesNotWait = (payload: Payload): void => {
  if (sqliteDoesNotWait(payload)) {
    payload.logger.warn(
      '[@xtr-dev/payload-billing] The SQLite adapter has no busyTimeout. That is fine for one server process. With ' +
        'several processes on the same file, creates can be answered without being stored and invoice numbers can be ' +
        'issued twice: set busyTimeout (for example 20000) on sqliteAdapter, or use Postgres.',
    )
  }
}

/**
 * How long a statement of this file waits for a row that another transaction has locked, on
 * Postgres, in milliseconds. A request that draws a number waits for the request before it to
 * end its transaction; without a limit one transaction that never ends (a hook that hangs,
 * host code that forgot to commit) would keep every later request waiting, each on a
 * connection of the pool, until no connection is left for anything else.
 */
const SQL_LOCK_WAIT_MS = 30_000

/**
 * The lock wait in use. An object, so that a test can shorten it and see a request time out
 * without waiting half a minute.
 *
 * @internal Exported for dev/invoice-number-integrity.spec.ts; not part of the package's API.
 */
export const sqlLockWait = { ms: SQL_LOCK_WAIT_MS }

/** Postgres error codes for which the same request, sent again, can succeed. */
const POSTGRES_LOCK_NOT_AVAILABLE = '55P03'
const POSTGRES_RETRYABLE = [
  POSTGRES_LOCK_NOT_AVAILABLE,
  // deadlock_detected: Postgres ended this transaction to let another one through.
  '40P01',
  // serialization_failure: at `repeatable read` or `serializable`, a row this transaction
  // wants to write was changed after it started.
  '40001',
]
/** Postgres' and SQLite's error codes for a value that a unique index refuses. */
const SQL_UNIQUE_VIOLATIONS = ['23505', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT']

/**
 * The database's error code of a failed statement. Drizzle wraps the driver's error ("Failed
 * query: ..."), so the code is looked for along the chain of causes.
 */
const sqlErrorCode = (error: unknown): string | undefined => {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    const { cause, code } = current as { cause?: unknown; code?: unknown }
    if (typeof code === 'string') {
      return code
    }
    current = cause
  }
  return undefined
}

/** Whether a statement failed because a unique index refused its value. */
export const isUniqueViolation = (error: unknown): boolean => {
  const code = sqlErrorCode(error)
  return (code !== undefined && SQL_UNIQUE_VIOLATIONS.includes(code)) || mongoErrorCode(error) === MONGO_DUPLICATE_KEY
}

/**
 * Runs a statement that may have to wait for a row another transaction has locked, and limits
 * that wait on Postgres to {@link SQL_LOCK_WAIT_MS}. A wait that runs out, a deadlock and a
 * serialization failure are reported as a 503 that says to try again: Postgres has ended the
 * request's transaction, nothing of it is stored.
 *
 * The limit is Postgres' `lock_timeout`, set for the request's transaction and put back to
 * what it was after the statement, so the host's own statements in that transaction keep the
 * limit they had. A host limit that is shorter is left as it is. Without a transaction there
 * is no connection to set it on, and the statement waits as long as the database lets it.
 */
const withLockWaitLimit = async <T>(
  payload: Payload,
  session: { db?: unknown } | undefined,
  what: string,
  run: () => Promise<T>,
): Promise<T> => {
  const db = internals(payload)
  if (db.name !== 'postgres') {
    return run()
  }
  const execute = (raw: string) => db.execute!({ db: session, drizzle: db.drizzle, raw })
  let previous: string | undefined
  if (session) {
    const current = await execute(`SELECT setting FROM pg_settings WHERE name = 'lock_timeout'`)
    const milliseconds = Number((current?.rows?.[0] as { setting?: unknown } | undefined)?.setting)
    // 0 is Postgres' "wait forever".
    if (Number.isFinite(milliseconds) && (milliseconds === 0 || milliseconds > sqlLockWait.ms)) {
      previous = String(milliseconds)
      await execute(`SELECT set_config('lock_timeout', '${sqlLockWait.ms}', true)`)
    }
  }
  let result: T
  try {
    result = await run()
  } catch (error) {
    const code = sqlErrorCode(error)
    if (code === POSTGRES_LOCK_NOT_AVAILABLE) {
      throw refusal(
        `Timed out waiting for ${what}: the requests ahead took longer than ${sqlLockWait.ms / 1000} seconds. Try again.`,
        { status: 503 },
      )
    }
    if (code !== undefined && POSTGRES_RETRYABLE.includes(code)) {
      throw refusal(`Another request was working on ${what} at the same moment. Try again.`, { status: 503 })
    }
    throw error
  }
  if (previous !== undefined) {
    await execute(`SELECT set_config('lock_timeout', '${previous}', true)`)
  }
  return result
}

/**
 * Raises the counter of series `key` and returns the new value: one more than the last, or
 * `startAt` when that is higher or the series is new. The write joins the transaction of `req`
 * when it has an open one, and is then undone with it.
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
    const _id = mongoSequenceId(payload, collection, key)
    try {
      // An update pipeline, because the new value depends on the stored one in a way `$inc`
      // cannot express (a start value, and a floor).
      const result = await upsertById(() =>
        mongoCollection(payload, collection).findOneAndUpdate(
          { _id },
          [
            {
              $set: {
                createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
                key,
                updatedAt: '$$NOW',
                value: { $max: [{ $add: [{ $ifNull: ['$value', startAt - 1] }, 1] }, startAt] },
              },
            },
          ],
          { includeResultMetadata: false, returnDocument: 'after', upsert: true, ...(session ? { session } : {}) },
        ),
      )
      return readCounter(key, result)
    } catch (error) {
      if (isMongoRetryable(error)) {
        // Another transaction raised the counter while this one was open, or the collection
        // was locked for an index build. MongoDB has ended this transaction; nothing was
        // numbered twice. The request can be sent again.
        throw refusal(`Another request was drawing a number from series "${key}" at the same moment. Try again.`, { status: 503 })
      }
      throw error
    }
  }

  const table = sqlSequencesTable(payload, collection, key)
  const db = internals(payload)
  // A text id has no default in the database on SQLite (Payload generates it), so the row
  // brings its own. A numeric id is left to the database.
  const withId = typeof db.idType === 'string' && db.idType.startsWith('uuid')
  const now = sqlLiteral(payload, new Date())
  const floor = sqlLiteral(payload, startAt)
  // The larger of two values is `GREATEST` on Postgres and the two-argument `MAX` on SQLite.
  const larger = db.name === 'sqlite' ? 'MAX' : 'GREATEST'
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  refuseIfSqliteFileWasLocked(payload)
  // One statement that creates the counter or raises it, so no two callers can both create it
  // or both read the same value. `s` names the stored row in the update.
  const result = await withLockWaitLimit(payload, session, `a number from series "${key}"`, () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw:
        `INSERT INTO ${table} AS s (${withId ? '"id", ' : ''}"key", "value", "created_at", "updated_at") ` +
        `VALUES (${withId ? `${sqlLiteral(payload, randomUUID())}, ` : ''}${sqlLiteral(payload, key)}, ` +
        `${floor}, ${now}, ${now}) ` +
        `ON CONFLICT ("key") DO UPDATE SET "value" = ${larger}(s."value" + 1, ${floor}), "updated_at" = ${now} ` +
        'RETURNING "value"',
    }),
  ).catch((error: unknown) => {
    noteLockedSqliteFile(payload, error, session !== undefined)
    refuseIfSqliteFileWasLocked(payload)
    throw error
  })
  return readCounter(key, result?.rows?.[0])
}

/**
 * Raises the counter of series `key` to `value` when it is below it, outside of any
 * transaction, and creates the counter with that value when the series has none yet. A counter
 * that is already there, or past it, is left alone. For numbers that are known to be in use:
 * the next draw returns `value + 1` at the earliest.
 *
 * The counter is created here too, because the first draw of a series can be the one that
 * finds the numbers in use: its transaction is rolled back and takes the new counter with it,
 * and an update of a counter that is not there would then keep nothing.
 */
export async function raiseSequenceValue(payload: Payload, { collection, key, value }: SequenceValueArgs): Promise<void> {
  if (isMongo(payload)) {
    await upsertById(() =>
      mongoCollection(payload, collection).findOneAndUpdate(
        { _id: mongoSequenceId(payload, collection, key) },
        [
          {
            $set: {
              createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
              key,
              updatedAt: '$$NOW',
              value: { $max: [{ $ifNull: ['$value', value] }, value] },
            },
          },
        ],
        { includeResultMetadata: false, upsert: true },
      ),
    )
    return
  }
  const db = internals(payload)
  const withId = typeof db.idType === 'string' && db.idType.startsWith('uuid')
  const now = sqlLiteral(payload, new Date())
  const larger = db.name === 'sqlite' ? 'MAX' : 'GREATEST'
  await db.execute!({
    drizzle: db.drizzle,
    raw:
      `INSERT INTO ${sqlSequencesTable(payload, collection, key)} AS s (${withId ? '"id", ' : ''}"key", "value", "created_at", "updated_at") ` +
      `VALUES (${withId ? `${sqlLiteral(payload, randomUUID())}, ` : ''}${sqlLiteral(payload, key)}, ` +
      `${sqlLiteral(payload, value)}, ${now}, ${now}) ` +
      `ON CONFLICT ("key") DO UPDATE SET "value" = ${larger}(s."value", ${sqlLiteral(payload, value)}), "updated_at" = ${now}`,
  })
}

interface MarkerArgs {
  /** Slug of the sequences collection. */
  collection: string
  /** Names what is being worked on, for example `finalizing:invoices:42`. */
  key: string
}

/**
 * Puts a marker called `key` in the sequences collection, and tells whether this caller got
 * it: `false` when another request has put it there less than `staleAfterMs` ago and has not
 * taken it away. One statement, so of two requests that try at the same moment exactly one
 * gets it, with or without transactions. The write joins the request's transaction when it
 * has one; a second request then waits in this statement until the first one's transaction
 * has ended.
 *
 * A marker is a document like a counter, with the time it was put there (in milliseconds) as
 * its `value`. One that is older than `staleAfterMs` belongs to a request that is gone (its
 * server stopped before it could take the marker away) and is taken over.
 */
export async function takeMarker(req: PayloadRequest, { collection, key, staleAfterMs }: { staleAfterMs: number } & MarkerArgs): Promise<boolean> {
  const { payload } = req
  const now = Date.now()
  if (isMongo(payload)) {
    const session = await getTransactionSession(payload, req)
    try {
      // Matches a marker that is stale, or none. With a fresh marker in place the filter
      // matches nothing, the upsert tries to insert a second document with the same `_id`,
      // and MongoDB refuses that with a duplicate key error: the marker is taken.
      await mongoCollection(payload, collection).findOneAndUpdate(
        { _id: mongoSequenceId(payload, collection, key), value: { $lt: now - staleAfterMs } },
        [{ $set: { createdAt: { $ifNull: ['$createdAt', '$$NOW'] }, key, updatedAt: '$$NOW', value: now } }],
        { includeResultMetadata: false, upsert: true, ...(session ? { session } : {}) },
      )
      return true
    } catch (error) {
      if (mongoErrorCode(error) === MONGO_DUPLICATE_KEY) {
        return false
      }
      if (isMongoRetryable(error)) {
        // Another transaction is working on the same document, and MongoDB has ended this
        // one. The request can be sent again.
        throw refusal('Another request changed this document at the same moment. Try again.', { status: 503 })
      }
      throw error
    }
  }
  const db = internals(payload)
  const withId = typeof db.idType === 'string' && db.idType.startsWith('uuid')
  const stamp = sqlLiteral(payload, new Date(now))
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  const result = await withLockWaitLimit(payload, session, 'this document', () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw:
        `INSERT INTO ${sqlSequencesTable(payload, collection, key)} AS s (${withId ? '"id", ' : ''}"key", "value", "created_at", "updated_at") ` +
        `VALUES (${withId ? `${sqlLiteral(payload, randomUUID())}, ` : ''}${sqlLiteral(payload, key)}, ` +
        `${sqlLiteral(payload, now)}, ${stamp}, ${stamp}) ` +
        `ON CONFLICT ("key") DO UPDATE SET "value" = ${sqlLiteral(payload, now)}, "updated_at" = ${stamp} ` +
        `WHERE s."value" < ${sqlLiteral(payload, now - staleAfterMs)} RETURNING "value"`,
    }),
  )
  return (result?.rows?.length ?? 0) === 1
}

/** Takes the marker `key` away again, see {@link takeMarker}. */
export async function dropMarker(req: PayloadRequest, { collection, key }: MarkerArgs): Promise<void> {
  const { payload } = req
  if (isMongo(payload)) {
    const session = await getTransactionSession(payload, req)
    await mongoCollection(payload, collection).deleteOne(
      { _id: mongoSequenceId(payload, collection, key) },
      session ? { session } : {},
    )
    return
  }
  const db = internals(payload)
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  await db.execute!({
    db: session,
    drizzle: db.drizzle,
    raw: `DELETE FROM ${sqlSequencesTable(payload, collection, key)} WHERE "key" = ${sqlLiteral(payload, key)}`,
  })
}

/** Reads `value` from what the database returned for a counter and refuses anything but a number. */
const readCounter = (key: string, row: unknown): number => {
  const value = Number((row as { value?: unknown } | null | undefined)?.value)
  if (!Number.isSafeInteger(value)) {
    throw new Error(`The database returned no value for the counter of series "${key}"`)
  }
  return value
}

interface ReplaceUniqueTextArgs {
  /** Slug of the collection that holds the field. */
  collection: string
  /** The value the document must still have for the write to happen. */
  expected: string
  /** Name of a top-level text field with a unique value per document. */
  field: string
  /** The value to store in its place. */
  value: string
}

/**
 * Replaces the value of a unique text field with one statement that only applies while the
 * field still holds `expected`, and tells whether it did. The write joins the request's
 * transaction when it has one.
 *
 * This is how two requests that both want to give one document its number are told apart: the
 * database applies the statement of one of them, the other finds the value changed and gets
 * `false`. A check on the document as the request read it earlier cannot do that, because both
 * requests read it before either wrote.
 */
export async function replaceUniqueText(
  req: PayloadRequest,
  { collection, expected, field, value }: ReplaceUniqueTextArgs,
): Promise<boolean> {
  const { payload } = req
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  if (isMongo(payload)) {
    try {
      const result = await mongoCollection(payload, collection).updateOne(
        { [field]: expected },
        { $set: { [field]: value } },
        session ? { session } : {},
      )
      return result.modifiedCount === 1
    } catch (error) {
      if (isMongoRetryable(error)) {
        // Another transaction wrote this document while this one was open, and MongoDB has
        // ended this transaction. The request can be sent again.
        throw refusal('Another request changed this document at the same moment. Try again.', { status: 503 })
      }
      throw error
    }
  }
  const column = toSnakeCase(field)
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', column])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(`Cannot write "${field}" of collection "${collection}": its table was not found on this database adapter`)
  }
  const result = await withLockWaitLimit(payload, session, 'this document', () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw:
        `UPDATE ${table} SET "${column}" = ${sqlLiteral(payload, value)} ` +
        `WHERE "${column}" = ${sqlLiteral(payload, expected)} RETURNING "id"`,
    }),
  )
  return (result?.rows?.length ?? 0) === 1
}

/** The unique-index checks that passed, per Payload instance and collection. */
const uniqueIndexChecks = new WeakMap<Payload, Map<string, Promise<void>>>()

/**
 * Makes sure that MongoDB refuses a second document with the same `field` value in
 * `collection`, before the caller relies on it. Returns at once on SQL, where the unique
 * constraint is part of the table that the migration (or the development push) created.
 *
 * Payload's MongoDB adapter builds its indexes in the background after start-up unless
 * `ensureIndexes` is set, so the first requests of a new deployment can run before the unique
 * index on an invoice's `number` exists. A number from the counter is unique without it, but a
 * number a caller wrote itself is only kept unique by that index. So the index is looked up
 * and, when missing, built here and waited for. When it cannot be built (the collection
 * already holds two documents with the same value) this throws, and no number is issued until
 * someone has resolved the duplicates: a clear failure in place of a silent second duplicate.
 */
export async function ensureUniqueIndex(payload: Payload, collection: string, field: string): Promise<void> {
  if (!isMongo(payload)) {
    return
  }
  const checks = uniqueIndexChecks.get(payload) ?? new Map<string, Promise<void>>()
  uniqueIndexChecks.set(payload, checks)
  const name = `${collection}.${field}`
  const known = checks.get(name)
  if (known) {
    return known
  }

  const documents = mongoCollection(payload, collection)
  const exists = async (): Promise<boolean> => {
    try {
      const indexes = await documents.indexes()
      return indexes.some((index) => index.unique === true && Object.keys(index.key ?? {}).join() === field)
    } catch {
      // The collection does not exist yet (nothing was stored), so it has no indexes.
      return false
    }
  }
  const check = (async () => {
    await indexBuildsSettled(payload, collection)
    try {
      // Asked for on every first use, also when the index seems to be there: a listing shows an
      // index that is still being built, and a build fails at its end when it meets two equal
      // values. This call returns once an index with these keys is ready, and fails with that
      // build.
      await documents.createIndex({ [field]: 1 }, { unique: true })
    } catch (error) {
      // An index on the same field under other options (a host's own, with a collation for
      // example) is reported as a conflict. It serves when it is unique.
      const conflict = MONGO_INDEX_CONFLICTS.includes(Number(mongoErrorCode(error)))
      if (conflict && (await exists())) {
        return
      }
      throw new Error(
        `Cannot issue numbers: MongoDB could not build the unique index on "${field}" of collection "${collection}" ` +
          `(${error instanceof Error ? error.message : String(error)}). ` +
          'If two documents hold the same value, give one of them another value and try again.',
      )
    }
  })()
  checks.set(name, check)
  try {
    await check
  } catch (error) {
    // Not remembered: the next request looks again, so a repaired collection recovers
    // without a restart.
    checks.delete(name)
    throw error
  }
}

/**
 * How often the request whose turn it is tells the queue that its server is still there, in
 * milliseconds.
 */
const TURN_BEAT_MS = 1_000
/**
 * How long the request whose turn it is may stay silent before a waiting request moves the
 * queue past it, in milliseconds: ten missed beats. Only a server that has stopped, or one
 * that cannot run a timer for this long, is passed. Passing a request that is still at work is
 * safe, see `holdSequenceTurn`: the two then draw at the same moment and MongoDB ends one.
 */
const TURN_LEASE_MS = 10_000
/**
 * How long a request reports that it still has the turn, in milliseconds. After that it falls
 * silent and is passed like a server that stopped. MongoDB ends a transaction that is older
 * than `transactionLifetimeLimitSeconds`, 60 seconds by default, without telling the server
 * that opened it, so a request that still has the turn after this long is one whose
 * transaction is gone (host code that never ended it, for example). Without this limit such a
 * request would keep every other one waiting for as long as its server runs.
 */
const TURN_HOLD_LIMIT_MS = 65_000
/**
 * How long the queue waits for the request with the next ticket to take its turn before it is
 * skipped, in milliseconds. A waiting request looks every {@link TURN_POLL_MS}, so only one
 * that is gone (timed out, or its server stopped) or whose server is blocked for seconds
 * misses this. A skipped request that is still there takes a new ticket.
 */
const TURN_CLAIM_MS = 2_000
/** How long a request waits in the queue before it gives up, in milliseconds. */
const TURN_WAIT_MS = 30_000
/** How often the request that is next looks whether it is its turn, in milliseconds. */
const TURN_POLL_MS = 10

/** What this process still has to finish for transactions that were rolled back, by Payload instance and transaction id. */
const rollbackWork = new WeakMap<Payload, Map<string, Promise<void>[]>>()

/** Marks a database adapter whose `rollbackTransaction` waits for the work registered here. */
const ROLLBACK_WAITS = Symbol.for('@xtr-dev/payload-billing.rollbackWaits')

/**
 * Makes the adapter's `rollbackTransaction` return only after the work that was registered
 * for that transaction with {@link runAfterRollback} is done. Applied once per Payload instance.
 *
 * A rollback only tells its listeners, and does not wait for them, so without this the
 * request's error would reach its caller while a write that has to follow the rollback is
 * still on its way: the next request could arrive before it, and a process that stops right
 * then (a script that ends, a serverless function that is frozen after its response) would
 * never send it.
 *
 * Payload calls `payload.db.rollbackTransaction` as a property at the moment it ends a
 * transaction, which is what lets a replacement take part. `@xtr-dev/payload-tx` replaces the
 * same method to notify the listeners; this is applied after it, so the listeners have run
 * when the original call returns.
 */
const waitForRollbackWork = (payload: Payload): void => {
  const db = payload.db as unknown as {
    [ROLLBACK_WAITS]?: true
    rollbackTransaction: (id: unknown) => Promise<void>
  }
  if (db[ROLLBACK_WAITS]) {
    return
  }
  const rollback = db.rollbackTransaction
  db.rollbackTransaction = async function (this: unknown, incomingID: unknown) {
    try {
      return await rollback.call(this, incomingID)
    } finally {
      const id = incomingID instanceof Promise ? await incomingID.catch(() => undefined) : incomingID
      const pending = rollbackWork.get(payload)
      const work = pending?.get(String(id))
      if (work) {
        await Promise.all(work)
        pending?.delete(String(id))
      }
    }
  }
  Object.defineProperty(db, ROLLBACK_WAITS, { enumerable: false, value: true })
}

/**
 * Runs `run` once the transaction `transactionID` has been rolled back, outside of it, and
 * makes the rollback wait for it (see {@link waitForRollbackWork}). `afterCommit` runs in its
 * place when the transaction commits. Errors of `run` are its own to handle: nothing is left
 * to fail by the time it runs.
 */
export const runAfterRollback = (
  payload: Payload,
  transactionID: number | string,
  run: () => Promise<void>,
  afterCommit: () => Promise<void> = () => Promise.resolve(),
): void => {
  runAfterCommit(payload, transactionID, afterCommit, () => {
    const pending = rollbackWork.get(payload) ?? new Map<string, Promise<void>[]>()
    rollbackWork.set(payload, pending)
    const key = String(transactionID)
    pending.set(key, [...(pending.get(key) ?? []), run().catch(() => undefined)])
  })
  waitForRollbackWork(payload)
}

/** The turns held by this process, by Payload instance and transaction id. */
const heldTurns = new WeakMap<Payload, Set<number | string>>()

/**
 * Makes requests that are about to draw a number wait their turn, on MongoDB with
 * transactions. It returns once it is this request's turn; the turn passes on when the
 * request's transaction ends, committed or not. On any other database it returns at once:
 * there the counter's statement waits by itself.
 *
 * Why MongoDB needs it: a transaction there reads the data as it was at its first operation,
 * and a write to a document that another transaction changed since then (or is changing now)
 * is refused with a write conflict, which ends the whole transaction. Two requests that each
 * raise the counter in their own transaction can therefore not overlap. Because a request
 * takes its turn before its transaction has run anything, the transaction's view of the data
 * starts after the previous holder's commit, and its increment cannot conflict.
 *
 * The queue is one document with a fixed `_id` (see `mongoSequenceId`), written outside of
 * any transaction:
 *
 * - `next`: the last ticket handed out. A request takes a ticket by raising it.
 * - `serving`: the ticket whose turn it is. Tickets are served in the order they were taken,
 *   so a request that arrived earlier is never overtaken by later ones, however many there are.
 * - `claimed`: whether the owner of `serving` has taken its turn, and `since`: when `serving`
 *   or `claimed` last changed.
 * - `abandoned`: tickets whose request gave up waiting; they are passed over at once.
 *
 * A request waits until `serving` is its ticket, claims it, and on the end of its transaction
 * sets `serving` to the next ticket. While it has the turn it renews `since` every
 * {@link TURN_BEAT_MS}, for at most {@link TURN_HOLD_LIMIT_MS}. Two things keep the queue moving when a ticket's owner is gone: a
 * ticket that is not claimed within {@link TURN_CLAIM_MS} is skipped, and so is a claimed one
 * whose `since` is older than {@link TURN_LEASE_MS}. Both ages are measured by the database's
 * own clock (`$$NOW`), so servers whose clocks differ agree on them.
 *
 * What the queue is not: it is not what keeps numbers unique. When it is bypassed (a server
 * that was passed over although it was still at work, or one that died with its transaction
 * open, which MongoDB only ends after `transactionLifetimeLimitSeconds`), two transactions
 * raise the counter at once and MongoDB ends one of them with a write conflict, which
 * `nextSequenceValue` reports as "try again".
 *
 * Call it before the request's first database operation (the collection's `beforeOperation`
 * hook). A transaction that had already read something when it took its turn can still be
 * refused with a write conflict, when another request committed a number in between; the
 * caller of such a transaction runs it again, as for any write conflict on MongoDB.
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

  await indexBuildsSettled(payload, collection)
  const queue = mongoCollection(payload, collection)
  const _id = mongoSequenceId(payload, collection, `lock:${name}`)
  const options = { includeResultMetadata: false, returnDocument: 'after' }

  /** Takes the next ticket. The first call creates the queue with ticket 1 being served. */
  const takeTicket = async (): Promise<number> => {
    const queued = await upsertById(() =>
      queue.findOneAndUpdate(
        { _id },
        [
          {
            $set: {
              claimed: { $ifNull: ['$claimed', false] },
              createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
              key: `lock:${name}`,
              next: { $add: [{ $ifNull: ['$next', 0] }, 1] },
              serving: { $ifNull: ['$serving', 1] },
              since: { $ifNull: ['$since', '$$NOW'] },
              updatedAt: '$$NOW',
            },
          },
        ],
        { ...options, upsert: true },
      ),
    )
    return Number(queued?.next)
  }
  /** Moves the queue past ticket `from` when it is still the one being served. */
  const pass = (from: number, filter: Record<string, unknown> = {}) =>
    queue.updateOne(
      { _id, serving: from, ...filter },
      [
        {
          $set: {
            abandoned: { $filter: { cond: { $gt: ['$$this', from] }, input: { $ifNull: ['$abandoned', []] } } },
            claimed: false,
            serving: from + 1,
            since: '$$NOW',
            updatedAt: '$$NOW',
          },
        },
      ],
    )

  let ticket: number | undefined
  const deadline = Date.now() + TURN_WAIT_MS
  try {
    ticket = await takeTicket()
    for (let lastStaleCheck = Date.now(); ; ) {
      const state = await queue.findOne({ _id })
      const serving = Number(state?.serving)
      if (serving > ticket) {
        // The queue went past this ticket while this server was too busy to claim it.
        ticket = await takeTicket()
        continue
      }
      if (serving === ticket && state?.claimed !== true) {
        const claim = await queue.updateOne(
          { _id, claimed: false, serving: ticket },
          [{ $set: { claimed: true, since: '$$NOW', updatedAt: '$$NOW' } }],
        )
        if (claim.modifiedCount === 1) {
          break
        }
        continue
      }
      if (serving < ticket && state?.claimed !== true && Array.isArray(state?.abandoned) && state.abandoned.includes(serving)) {
        // The request with that ticket gave up waiting and said so: nobody will claim it.
        await pass(serving, { claimed: false })
        continue
      }
      if (Date.now() - lastStaleCheck > TURN_CLAIM_MS / 4) {
        lastStaleCheck = Date.now()
        // Move the queue on when the ticket being served has no owner any more: not claimed
        // in time, or claimed longer ago than a transaction can live.
        const stale = await pass(serving, {
          $expr: { $lt: ['$since', { $subtract: ['$$NOW', { $cond: ['$claimed', TURN_LEASE_MS, TURN_CLAIM_MS] }] }] },
        })
        if (stale.modifiedCount === 1) {
          continue
        }
      }
      if (Date.now() > deadline) {
        throw refusal(
          `Timed out waiting for a number from series "${name}": the requests ahead took longer than ${TURN_WAIT_MS / 1000} seconds. Try again.`,
          { status: 503 },
        )
      }
      // Requests far back in the queue look less often than the one that is next.
      await wait(Math.min(TURN_POLL_MS * (ticket - serving), 150) + Math.random() * 5)
    }
  } catch (error) {
    held.delete(transactionID)
    if (ticket !== undefined) {
      // Tells the queue not to wait for this ticket. Best effort: without it the ticket is
      // skipped after TURN_CLAIM_MS.
      await queue.updateOne({ _id }, { $addToSet: { abandoned: ticket } }).catch(() => undefined)
    }
    throw error
  }

  const heldTicket = ticket
  // Tells waiting requests that this server is still there. Not kept alive for: a process
  // that is shutting down does not wait for this timer.
  const claimedAt = Date.now()
  const beat = setInterval(() => {
    if (Date.now() - claimedAt > TURN_HOLD_LIMIT_MS) {
      clearInterval(beat)
      return
    }
    void queue
      .updateOne({ _id, claimed: true, serving: heldTicket }, [{ $set: { since: '$$NOW' } }])
      .catch(() => undefined)
  }, TURN_BEAT_MS)
  beat.unref?.()
  const release = async () => {
    clearInterval(beat)
    held.delete(transactionID)
    try {
      await pass(heldTicket, { claimed: true })
    } catch (error) {
      // Waiting requests then move the queue on after TURN_LEASE_MS.
      payload.logger.error(`Could not pass on the turn for number series "${name}": ${String(error)}`)
    }
  }

  try {
    // Registered for both ends of the transaction: the turn passes on after a commit and
    // after a rollback alike, and in both cases before the request's caller has its answer.
    runAfterRollback(payload, transactionID, release, release)
  } catch (error) {
    // The transaction ended while this request waited, so nothing will end it again.
    await release()
    throw error
  }
}
