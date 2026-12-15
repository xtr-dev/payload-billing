import { LOST_TO_ANOTHER_REQUEST } from './transientError'
import type { CollectionSlug, Payload, PayloadRequest } from 'payload'

import { createHash, randomUUID } from 'crypto'
import {
  getTransactionID,
  getTransactionSession,
  resolveSqlTable,
  runAfterCommit,
  sqlLiteral,
  toSnakeCase,
  sqlIdLiteral,
} from '@xtr-dev/payload-tx'

import { refusal } from './refusal'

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
 *    so it only exists where a second request can wait for the first one's transaction, and
 *    it means that requests draw one after another, each for as long as its transaction lasts:
 *    - Postgres, and SQLite with `transactionOptions`: the statement locks the counter's row
 *      until the request's transaction ends. A second request waits there.
 *    - MongoDB, with or without a replica set: the increment is never part of the request's
 *      transaction and commits on its own. MongoDB does not make a second transaction wait
 *      for a document the first one wrote, it ends one of the two with a write conflict, so
 *      a counter inside transactions would refuse requests whenever two overlap. A create
 *      that fails after its draw has used its number.
 *    - SQLite without transactions: the increment commits on its own, with the same result.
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
        /** Mongoose's `Model.updateOne`, which casts the filter and the update to the types of the schema. */
        updateOne?: (
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          options?: Record<string, unknown>,
        ) => PromiseLike<unknown>
      }
    | undefined
  >
  /** SQLite adapter: how long a statement waits for a locked file, in milliseconds; 0 is "not at all". */
  busyTimeout?: number
  /** SQLite adapter: the options for its transactions, absent when it runs requests without them. */
  transactionOptions?: unknown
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
 * Counters and markers are found by `_id` and not by their `key` field, because `_id` is the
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

const SQLITE_BUSY_MESSAGE =
  'The SQLite file was locked by another program at this moment (a backup, a dump, a second server process), so ' +
  'the invoice could not be written. Nothing of this request was stored. If the other program only reads the ' +
  'file, send the request again; a busyTimeout on sqliteAdapter (for example 20000) makes the server wait for ' +
  'such a program instead of failing. If the other program writes to the file, restart this server process ' +
  "first: after this error Payload's SQLite adapter can answer later writes without storing them."

/**
 * The answer to a request that failed because the SQLite file was locked: a 503 that says what
 * happened and when the request can be sent again, in place of Payload's 500 without a reason.
 * `undefined` for every other error and on other databases.
 *
 * SQLite reports a locked file when another connection holds it: a backup or a dump that reads
 * the file, a tool with a transaction open, or a second server process. What follows depends
 * on what that connection did, and the plugin cannot see which it was:
 *
 * - It only read. The error fails this one request, and the next request finds the file free.
 * - It wrote. Payload's SQLite adapter then leaves the server's connection inside a
 *   transaction that is never committed: later writes are answered with success and are not
 *   in the file, a retry of this request included, until the server process is restarted. The
 *   counter of a series is lost with them, so after the restart their numbers are drawn again.
 *   A `busyTimeout` does not prevent this.
 *
 * An earlier version stopped numbering for good after one such error, because of the second
 * case; that also stopped a server whose file was only being backed up.
 */
export const sqliteBusyAnswer = (
  payload: Payload,
  error: unknown,
): { response: { errors: { message: string }[] }; status: number } | undefined =>
  internals(payload).name === 'sqlite' && isSqliteBusy(error)
    ? { response: { errors: [{ message: SQLITE_BUSY_MESSAGE }] }, status: 503 }
    : undefined

/**
 * Tells the host at start, once, that its SQLite adapter does not wait for a locked file: any
 * other program that holds the file for a moment then fails the invoice request that meets it.
 * The warning also names the limit that a `busyTimeout` does not lift: the server process has
 * to be the only program that writes to the file.
 */
export const warnIfSqliteDoesNotWait = (payload: Payload): void => {
  if (sqliteDoesNotWait(payload)) {
    payload.logger.warn(
      '[@xtr-dev/payload-billing] The SQLite adapter has no busyTimeout. A request that writes while another ' +
        'program reads the file (a backup, a dump) then fails at once with a 503. Set busyTimeout (for example ' +
        '20000) on sqliteAdapter to make it wait. Another program that writes to the file while the server runs ' +
        '(a second server process, a migration, a tool) is not supported, with or without busyTimeout: writes ' +
        'can be lost and invoice numbers issued twice; use Postgres for that.',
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
 * `startAt` when that is higher or the series is new. On SQL the write joins the transaction of
 * `req` when it has an open one, and is then undone with it. On MongoDB it never does.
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
    const _id = mongoSequenceId(payload, collection, key)
    // Without the request's session on purpose: the update commits on its own, also when the
    // request has a transaction open (see the note at the top of this file). MongoDB applies
    // updates of one document one after another, so no two callers get the same value and
    // none of them is refused or kept waiting.
    //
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
        { includeResultMetadata: false, returnDocument: 'after', upsert: true },
      ),
    )
    return readCounter(key, result)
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
    // Without a transaction this statement is the whole draw: nothing was written, and the
    // caller is told why and that it can try again. Inside a transaction the adapter's own
    // error is kept, because Payload ends the transaction on it.
    if (session === undefined && sqliteBusyAnswer(payload, error)) {
      throw refusal(SQLITE_BUSY_MESSAGE, { status: 503 })
    }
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
 * gets it, with or without transactions.
 *
 * On SQL the write joins the request's transaction when it has one; a second request then
 * waits in this statement until the first one's transaction has ended. On MongoDB it is
 * written outside of any transaction, because a second transaction would not wait there but
 * be ended with a write conflict; the second request sees the marker at once and gets `false`.
 *
 * A marker is a document like a counter, with the time it was put there (in milliseconds) as
 * its `value`. One that is older than `staleAfterMs` belongs to a request that is gone (its
 * server stopped before it could take the marker away) and is taken over.
 *
 * On MongoDB both the time that is stored and the time a marker's age is judged by are the
 * database server's (`$$NOW`), never the clock of the server process that asks: two servers
 * whose clocks differ by more than the lifetime would otherwise take each other's markers
 * over while their requests are still at work. On SQL the marker is used by one server process
 * (SQLite) or held by a row lock (with transactions), and its age never decides between two
 * live servers.
 */
export async function takeMarker(req: PayloadRequest, { collection, key, staleAfterMs }: { staleAfterMs: number } & MarkerArgs): Promise<boolean> {
  const { payload } = req
  if (isMongo(payload)) {
    // One statement that the database runs on its own clock: where there is no marker, or one
    // that is older than its lifetime, it writes this attempt's name and the time; a fresh
    // marker is left as it is. The answer is the marker as it is afterwards, and whose name
    // is on it tells whether this attempt got it. (The age cannot be part of the filter: an
    // upsert may not carry an expression there.)
    const attempt = randomUUID()
    const free = { $lt: [{ $ifNull: ['$value', 0] }, { $subtract: [{ $toLong: '$$NOW' }, staleAfterMs] }] }
    try {
      const marker = await mongoCollection(payload, collection).findOneAndUpdate(
        { _id: mongoSequenceId(payload, collection, key) },
        [
          {
            $set: {
              createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
              key,
              takenBy: { $cond: [free, attempt, '$takenBy'] },
              updatedAt: { $cond: [free, '$$NOW', '$updatedAt'] },
              value: { $cond: [free, { $toLong: '$$NOW' }, '$value'] },
            },
          },
        ],
        { includeResultMetadata: false, returnDocument: 'after', upsert: true },
      )
      return (marker as { takenBy?: unknown } | null)?.takenBy === attempt
    } catch (error) {
      // Two attempts that both found no marker both try to insert it; the one that loses is
      // told that the `_id` exists.
      if (mongoErrorCode(error) === MONGO_DUPLICATE_KEY) {
        return false
      }
      throw error
    }
  }
  const now = Date.now()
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
export async function releaseMarker(req: PayloadRequest, { collection, key }: MarkerArgs): Promise<void> {
  const { payload } = req
  if (isMongo(payload)) {
    await mongoCollection(payload, collection).deleteOne({ _id: mongoSequenceId(payload, collection, key) })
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

/** What a request finds when it claims a document, see {@link claimByUniqueText}. */
export interface ClaimedDocument {
  /** The stored value of the field that was asked for, `null` when it has none. */
  read: unknown
}

interface ClaimByUniqueTextArgs {
  /** Slug of the collection that holds the document. */
  collection: string
  /** Name of a top-level text field with a unique value per document, by which it is found. */
  field: string
  /** Name of the top-level field whose stored value is returned. */
  read: string
  /** The value of `field` the document had when the request read it. */
  value: number | string
}

/**
 * Whether a MongoDB request runs in a transaction. There a request can claim a document
 * ({@link claimByUniqueText}) and needs no marker to keep a second request away from it.
 */
export async function claimsInTransaction(req: PayloadRequest): Promise<boolean> {
  return isMongo(req.payload) && (await getTransactionID(req.payload, req)) !== undefined
}

/**
 * Claims the document whose `field` is `value` for the request and returns what its `read`
 * field holds now, or `null` when no document has that value any more (another request
 * changed it, or deleted the document).
 *
 * A request reads a document, runs its hooks and writes. What it decides in between rests on
 * what it read, and another request can have changed the document since. After this call that
 * is settled, where the database can settle it:
 *
 * - Postgres in a transaction: the row is locked (`FOR UPDATE`) until the request's
 *   transaction ends, and the value returned is what is committed now. A second request that
 *   claims the same row waits here for the first.
 * - MongoDB in a transaction: the document is written (its `updatedAt`), which MongoDB only
 *   allows when no other transaction has written the document since this one began, committed
 *   or not. So what the request read is still what is stored, and until this transaction ends
 *   every other write of the document fails. When another request was first, MongoDB ends
 *   this transaction; that is reported as a 503 with `claimLost` set on the error.
 * - Without a transaction (SQLite by default, MongoDB without a replica set): a plain read.
 *   It shows a change that was written before it, and cannot keep one away after it.
 */
export async function claimByUniqueText(
  req: PayloadRequest,
  { collection, field, read, value }: ClaimByUniqueTextArgs,
): Promise<ClaimedDocument | null> {
  const { payload } = req
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  if (isMongo(payload)) {
    const documents = mongoCollection(payload, collection)
    if (!session) {
      const found = await documents.findOne({ [field]: value }, { projection: { [read]: 1 } })
      return found ? { read: found[read] ?? null } : null
    }
    try {
      const found = await documents.findOneAndUpdate(
        { [field]: value },
        { $currentDate: { updatedAt: true } },
        { includeResultMetadata: false, projection: { [read]: 1 }, returnDocument: 'after', session },
      )
      return found ? { read: found[read] ?? null } : null
    } catch (error) {
      if (isMongoRetryable(error)) {
        throw Object.assign(refusal('Another request changed this document at the same moment. Try again.', { status: 503 }), {
          claimLost: true,
          [LOST_TO_ANOTHER_REQUEST]: true,
        })
      }
      throw error
    }
  }
  const column = toSnakeCase(field)
  const readColumn = toSnakeCase(read)
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', column, readColumn])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(`Cannot read "${read}" of collection "${collection}": its table was not found on this database adapter`)
  }
  const lock = db.name === 'postgres' && session ? ' FOR UPDATE' : ''
  const result = await withLockWaitLimit(payload, session, 'this document', () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw: `SELECT "${readColumn}" AS "read" FROM ${table} WHERE "${column}" = ${sqlLiteral(payload, value)}${lock}`,
    }),
  )
  const row = result?.rows?.[0] as { read?: unknown } | undefined
  return row ? { read: row.read ?? null } : null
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

interface ReplaceTextWithMoreArgs {
  /** Slug of the collection that holds the document. */
  collection: string
  /** Top-level date fields to store with the same statement: ISO text, or `null` to empty one. */
  dates?: Record<string, null | string>
  /** A top-level text field with a unique value per document, and its value in the document that is meant. */
  document: { field: string; value: string }
  /** The value `field` must still have for the write to happen. */
  expected: string
  /** Name of the top-level text field to replace. */
  field: string
  /** Top-level relationship fields (to one collection) to store with the same statement: an id, or `null`. */
  relationships?: Record<string, null | number | string>
  /** The value to store in `field`. */
  value: string
}

/**
 * Replaces the value of a text field of one document, and stores dates and relationships
 * along with it, in one statement that only applies while the field still holds `expected`.
 * Tells whether it did. The write joins the request's transaction when it has one.
 *
 * One statement, so that no reader and no failure in between finds part of it: an invoice's
 * status `paid` is stored together with the date it was paid and the payment that paid it, or
 * none of the three is.
 */
export async function replaceTextWithMore(
  req: PayloadRequest,
  { collection, dates = {}, document, expected, field, relationships = {}, value }: ReplaceTextWithMoreArgs,
): Promise<boolean> {
  const { payload } = req
  if (isMongo(payload)) {
    // Payload's adapter turns this into one `findOneAndUpdate` with the conditions in its
    // filter, and stores the dates and ids in the types the collection uses.
    try {
      const written = await payload.db.updateOne({
        collection: collection as CollectionSlug,
        data: { ...dates, ...relationships, [field]: value },
        req,
        where: { and: [{ [document.field]: { equals: document.value } }, { [field]: { equals: expected } }] },
      })
      return Boolean(written)
    } catch (error) {
      if (isMongoRetryable(error)) {
        throw refusal('Another request changed this document at the same moment. Try again.', { status: 503 })
      }
      throw error
    }
  }
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  const column = toSnakeCase(field)
  const documentColumn = toSnakeCase(document.field)
  const assignments: [string, string][] = [
    [column, sqlLiteral(payload, value)],
    ...Object.entries(dates).map(([name, date]): [string, string] => [
      toSnakeCase(name),
      sqlLiteral(payload, date === null ? null : new Date(date)),
    ]),
    ...Object.entries(relationships).map(([name, id]): [string, string] => [
      `${toSnakeCase(name)}_id`,
      id === null ? sqlLiteral(payload, null) : sqlIdLiteral(payload, id),
    ]),
  ]
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', documentColumn, ...assignments.map(([name]) => name)])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(`Cannot write "${field}" of collection "${collection}": its table was not found on this database adapter`)
  }
  const result = await withLockWaitLimit(payload, session, 'this document', () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw:
        `UPDATE ${table} SET ${assignments.map(([name, literal]) => `"${name}" = ${literal}`).join(', ')} ` +
        `WHERE "${column}" = ${sqlLiteral(payload, expected)} AND "${documentColumn}" = ${sqlLiteral(payload, document.value)} RETURNING "id"`,
    }),
  )
  return (result?.rows?.length ?? 0) === 1
}

interface ReplaceRelationshipArgs {
  /** Slug of the collection that holds the document. */
  collection: string
  /** The id the relationship must still hold for the write to happen, `null` for an empty one. */
  expected: null | number | string
  /** Name of a top-level relationship field that points into one collection. */
  field: string
  /** The document's id, in the type the collection uses. */
  id: number | string
  /** The `updatedAt` the document must still have for the write to happen (ISO text). Left out, it is not compared. */
  unchangedSince?: string
  /** An `updatedAt` to store with the same statement (ISO text). Left out, the document keeps its own. */
  updatedAt?: string
  /** The id to store, `null` to empty the relationship. */
  value: null | number | string
}

/**
 * Stores a relationship of one document with one statement that only applies while the
 * relationship still holds `expected` (and, when asked, while the document still has the
 * `updatedAt` the caller read), and tells whether it did. Nothing else of the document is
 * written and no hook runs. The write joins the request's transaction when it has one.
 *
 * This is how two requests that both want to link one document are told apart on every
 * database, with or without transactions: the database applies the statement of one of them,
 * and the other finds the relationship changed and gets `false`. A check on the document as
 * each request read it earlier cannot do that, because both read it before either wrote.
 *
 * - Postgres in a transaction: the row stays locked until the request's transaction ends, also
 *   when the value stored is the one that was there. A second request waits in its own
 *   statement and is then judged by what the first one committed.
 * - MongoDB in a transaction: a write of a document that another open transaction has written
 *   ends this transaction; that is reported as a 503. A statement that stores what is there
 *   already writes nothing, so a caller that needs the document to count as written passes
 *   `updatedAt`.
 */
export async function replaceRelationship(
  req: PayloadRequest,
  { id, collection, expected, field, unchangedSince, updatedAt, value }: ReplaceRelationshipArgs,
): Promise<boolean> {
  const { payload } = req
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  if (isMongo(payload)) {
    const model = internals(payload).collections?.[collection]
    if (typeof model?.updateOne !== 'function') {
      throw new Error(`Cannot write "${field}" of collection "${collection}": its Mongoose model was not found`)
    }
    try {
      // Mongoose turns the ids and the dates into the types the collection stores them in. A
      // filter on `null` also matches a document that does not have the field at all.
      const result = (await model.updateOne(
        { _id: id, [field]: expected, ...(unchangedSince === undefined ? {} : { updatedAt: new Date(unchangedSince) }) },
        { $set: { [field]: value, ...(updatedAt === undefined ? {} : { updatedAt: new Date(updatedAt) }) } },
        { ...(session ? { session } : {}), timestamps: false },
      )) as { matchedCount?: number }
      return result.matchedCount === 1
    } catch (error) {
      if (isMongoRetryable(error)) {
        throw Object.assign(refusal('Another request changed this document at the same moment. Try again.', { status: 503 }), {
          [LOST_TO_ANOTHER_REQUEST]: true,
        })
      }
      throw error
    }
  }
  const column = `${toSnakeCase(field)}_id`
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', column, 'updated_at'])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(`Cannot write "${field}" of collection "${collection}": its table was not found on this database adapter`)
  }
  const assignments = [
    `"${column}" = ${value === null ? 'NULL' : sqlIdLiteral(payload, value)}`,
    ...(updatedAt === undefined ? [] : [`"updated_at" = ${sqlLiteral(payload, new Date(updatedAt))}`]),
  ]
  const conditions = [
    `"id" = ${sqlIdLiteral(payload, id)}`,
    expected === null ? `"${column}" IS NULL` : `"${column}" = ${sqlIdLiteral(payload, expected)}`,
    ...(unchangedSince === undefined ? [] : [`"updated_at" = ${sqlLiteral(payload, new Date(unchangedSince))}`]),
  ]
  const result = await withLockWaitLimit(payload, session, 'this document', () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw: `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${conditions.join(' AND ')} RETURNING "id"`,
    }),
  )
  return (result?.rows?.length ?? 0) === 1
}

interface ReplaceCountedRelationshipArgs {
  /** Slug of the collection that holds the document. */
  collection: string
  /** Name of a top-level number field that this function adds one to with every write. */
  counter: string
  /** The number the counter must still hold for the write to happen. Left out, it is not compared. */
  counterIs?: number
  /** The id the relationship must still hold for the write to happen, `null` for an empty one. */
  expected: null | number | string
  /** Name of a top-level relationship field that points into one collection. */
  field: string
  /** The document's id, in the type the collection uses. */
  id: number | string
  /** The `updatedAt` the document must still have for the write to happen (ISO text). Left out, it is not compared. */
  unchangedSince?: string
  /** The id to store, `null` to empty the relationship. */
  value: null | number | string
}

/**
 * {@link replaceRelationship} for a relationship that is guarded by a counter: one statement
 * that stores the relationship and adds one to the counter, and only applies while the
 * relationship still holds `expected` (and, when asked, while the counter still holds
 * `counterIs`). Returns the number the counter holds after the write, or `null` when the
 * statement did not apply. `updatedAt` is not written.
 *
 * The addition happens inside the database (`counter = counter + 1`), not from a value the
 * caller read, so every statement that applies leaves a number that the document never held
 * before, whatever else is written to the document in the meantime and whatever the clock
 * of the server says. A caller that keeps the number it got back can later ask for a write
 * that only applies while nobody has gone through this function for the same document since.
 *
 * A document from before the counter existed has no value there (`NULL` in SQL, no field on
 * MongoDB). That counts as 0, for the comparison and for the addition.
 *
 * On MongoDB the statement always writes, also when the relationship keeps its value, so
 * inside a transaction it ends any other transaction that writes the document.
 */
export async function replaceCountedRelationship(
  req: PayloadRequest,
  { id, collection, counter, counterIs, expected, field, unchangedSince, value }: ReplaceCountedRelationshipArgs,
): Promise<null | number> {
  const { payload } = req
  const session = await getTransactionSession<{ db?: unknown }>(payload, req)
  if (isMongo(payload)) {
    const model = internals(payload).collections?.[collection] as
      | { findOneAndUpdate?: (filter: unknown, update: unknown, options: unknown) => Promise<null | Record<string, unknown>> }
      | undefined
    if (typeof model?.findOneAndUpdate !== 'function') {
      throw new Error(`Cannot write "${field}" of collection "${collection}": its Mongoose model was not found`)
    }
    try {
      // Mongoose turns the ids and the dates into the types the collection stores them in. A
      // filter on `null` also matches a document that does not have the field at all, and
      // `$inc` starts from 0 for a document without the counter.
      const stored = await model.findOneAndUpdate(
        {
          _id: id,
          [field]: expected,
          ...(counterIs === undefined ? {} : { [counter]: counterIs === 0 ? { $in: [0, null] } : counterIs }),
          ...(unchangedSince === undefined ? {} : { updatedAt: new Date(unchangedSince) }),
        },
        { $inc: { [counter]: 1 }, $set: { [field]: value } },
        { lean: true, new: true, projection: { [counter]: 1 }, ...(session ? { session } : {}), timestamps: false },
      )
      return stored ? Number(stored[counter]) : null
    } catch (error) {
      if (isMongoRetryable(error)) {
        throw Object.assign(refusal('Another request changed this document at the same moment. Try again.', { status: 503 }), {
          [LOST_TO_ANOTHER_REQUEST]: true,
        })
      }
      throw error
    }
  }
  const column = `${toSnakeCase(field)}_id`
  const counterColumn = toSnakeCase(counter)
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', column, counterColumn, 'updated_at'])
  const db = internals(payload)
  if (!table || typeof db.execute !== 'function') {
    throw new Error(`Cannot write "${field}" of collection "${collection}": its table was not found on this database adapter`)
  }
  const conditions = [
    `"id" = ${sqlIdLiteral(payload, id)}`,
    expected === null ? `"${column}" IS NULL` : `"${column}" = ${sqlIdLiteral(payload, expected)}`,
    ...(counterIs === undefined ? [] : [`COALESCE("${counterColumn}", 0) = ${String(Math.trunc(counterIs))}`]),
    ...(unchangedSince === undefined ? [] : [`"updated_at" = ${sqlLiteral(payload, new Date(unchangedSince))}`]),
  ]
  const result = await withLockWaitLimit(payload, session, 'this document', () =>
    db.execute!({
      db: session,
      drizzle: db.drizzle,
      raw:
        `UPDATE ${table} SET "${column}" = ${value === null ? 'NULL' : sqlIdLiteral(payload, value)}, ` +
        `"${counterColumn}" = COALESCE("${counterColumn}", 0) + 1 WHERE ${conditions.join(' AND ')} RETURNING "${counterColumn}" AS "counter"`,
    }),
  )
  const row = result?.rows?.[0] as { counter?: unknown } | undefined
  return row ? Number(row.counter) : null
}

interface WriteDocumentFieldsArgs {
  /** Slug of the collection that holds the document. */
  collection: string
  /** Top-level date fields to store, as ISO text. */
  dates?: Record<string, string>
  /** The document's id, in the type the collection uses. */
  id: number | string
  /** Top-level text or select fields to store. */
  texts?: Record<string, string>
}

/**
 * Stores the given top-level fields of one document and nothing else of it, without running
 * the collection's hooks. The write joins the transaction of `req` when it has one.
 *
 * It does not go through the adapter's `updateOne` with partial `data`, because what that does
 * with the rest of the document depends on the Payload version:
 *
 * - Before Payload 3.47 the Postgres and SQLite adapters wrote the `data` as a whole row: an
 *   insert of the given fields that turns into an update when the id exists, followed by the
 *   removal of the rows of every array field the data does not hold. The database refuses that
 *   insert when the collection has a required field without a default (`null value in column …
 *   violates not-null constraint` on Postgres, `NOT NULL constraint failed` on SQLite), as
 *   payments and invoices have; a collection without one would lose its array rows instead.
 *   Here it is one `UPDATE` that names only these columns.
 * - The MongoDB adapter has always set only the given fields, but older versions let Mongoose
 *   stamp the document with the time of the write on top of them, which replaces an
 *   `updatedAt` that is among the fields. Here the update goes to the Mongoose model with its
 *   timestamps turned off, so the document gets the `updatedAt` it is given, or keeps its own.
 *
 * Either way the write cannot put back a value that another request changed in the meantime.
 * The adapter's `updateOne` is what is left for an adapter or table this function cannot
 * address itself (a third-party adapter, a collection without one of the columns).
 */
export async function writeDocumentFields(
  payload: Payload,
  req: Partial<PayloadRequest> | undefined,
  { id, collection, dates = {}, texts = {} }: WriteDocumentFieldsArgs,
): Promise<void> {
  const db = internals(payload)
  const model = isMongo(payload) ? db.collections?.[collection] : undefined
  if (typeof model?.updateOne === 'function') {
    const session = await getTransactionSession(payload, req)
    // Mongoose turns the id and the dates into the types the collection stores them in.
    await model.updateOne({ _id: id }, { $set: { ...dates, ...texts } }, { ...(session ? { session } : {}), timestamps: false })
    return
  }
  const columns = [...Object.keys(dates), ...Object.keys(texts)].map(toSnakeCase)
  const table =
    !isMongo(payload) && typeof db.execute === 'function'
      ? resolveSqlTable(payload, toSnakeCase(collection), ['id', ...columns])
      : undefined
  if (!table) {
    await payload.db.updateOne({
      id,
      collection: collection as CollectionSlug,
      data: { ...dates, ...texts },
      req,
      returning: false,
    })
    return
  }
  const assignments = [
    ...Object.entries(dates).map(([name, date]) => `"${toSnakeCase(name)}" = ${sqlLiteral(payload, new Date(date))}`),
    ...Object.entries(texts).map(([name, text]) => `"${toSnakeCase(name)}" = ${sqlLiteral(payload, text)}`),
  ]
  await db.execute!({
    db: await getTransactionSession(payload, req),
    drizzle: db.drizzle,
    raw: `UPDATE ${table} SET ${assignments.join(', ')} WHERE "id" = ${sqlIdLiteral(payload, id)}`,
  })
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
