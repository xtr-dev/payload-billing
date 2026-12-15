import type { Payload } from 'payload'

import { createHash, randomUUID } from 'node:crypto'
import { resolveSqlTable, sqlLiteral, toSnakeCase } from '@xtr-dev/payload-tx'

/**
 * The lock that keeps two runs of one upgrade step apart: two admins who click at the same
 * moment, two instances that start together, a click during an automatic run.
 *
 * The lock is two fields on the step's document in the record collection: `lockedBy`, a name
 * for the run that holds it, and `lockedAt`, the time that run last showed it is alive. One
 * statement takes it, so of two attempts at the same moment exactly one succeeds, with or
 * without transactions. The holder writes the time again every few seconds. A lock whose
 * time is older than its lifetime belongs to a run whose process is gone, and the next
 * attempt takes it over.
 *
 * Every time is the database server's own, in the statement that writes or compares it.
 * Instances whose clocks differ can therefore not take a live lock from each other.
 *
 * The lock is never part of a transaction: it has to be visible to other instances while the
 * step runs, and released whatever became of the run.
 */

/**
 * How long a lock lives without a sign of life, how often the holder gives one, and how often
 * a caller that waits looks again, in milliseconds. An object, so that a test can shorten the
 * times and see a lock expire without waiting half a minute. Not part of the package's API.
 */
export const upgradeStepLockTimes = { heartbeatMs: 10_000, lifetimeMs: 30_000, pollMs: 500 }

/** The parts of Payload's database adapters this file reads; none is in Payload's public types. */
interface AdapterInternals {
  collections?: Record<
    string,
    | {
        base?: { Types?: { ObjectId?: new (hex: string) => unknown } }
        collection: {
          find: (filter: Record<string, unknown>, options?: Record<string, unknown>) => { toArray: () => Promise<Record<string, unknown>[]> }
          findOneAndUpdate: (
            filter: Record<string, unknown>,
            update: Record<string, unknown>[],
            options: Record<string, unknown>,
          ) => Promise<null | Record<string, unknown>>
          updateOne: (filter: Record<string, unknown>, update: Record<string, unknown> | Record<string, unknown>[]) => Promise<{ matchedCount?: number }>
        }
      }
    | undefined
  >
  drizzle?: unknown
  execute?: (args: { drizzle?: unknown; raw: string }) => Promise<{ rows?: unknown[] }>
  idType?: string
  name?: string
}

const internals = (payload: Payload) => payload.db as unknown as AdapterInternals

/** MongoDB's error code for inserting a second document with the same `_id`. */
const MONGO_DUPLICATE_KEY = 11000

/** The lifetime as it is written into a statement: a whole number of milliseconds. */
const lifetime = (): number => Math.max(1, Math.round(upgradeStepLockTimes.lifetimeMs))

/**
 * The model of the record collection and the `_id` of a step's document on MongoDB: an
 * ObjectId made from the step's id, so that the document is found by the one index MongoDB
 * always has. The unique index on `step` is built in the background after the first start,
 * and two attempts that both find no document must still end with one.
 */
const mongoTarget = (payload: Payload, collection: string, step: string) => {
  const model = internals(payload).collections?.[collection]
  const ObjectId = model?.base?.Types?.ObjectId
  if (!model || !ObjectId) {
    throw new Error(`The collection "${collection}" is not in the Payload config`)
  }
  return { _id: new ObjectId(createHash('sha256').update(step).digest('hex').slice(0, 24)), documents: model.collection }
}

/** The current time on the database server in milliseconds, as an SQL expression. */
const sqlNow = (payload: Payload): string =>
  internals(payload).name === 'sqlite'
    ? // SQLite counts days; 2440587.5 is the day the Unix epoch began.
      "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
    : '(extract(epoch from clock_timestamp()) * 1000)::bigint'

/** The table of the record collection, or an error that says why there is no statement for it. */
const sqlTable = (payload: Payload, collection: string): string => {
  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', 'step', 'locked_at', 'locked_by', 'created_at', 'updated_at'])
  if (!table || typeof internals(payload).execute !== 'function') {
    throw new Error(
      `The database adapter "${internals(payload).name ?? 'unknown'}" is not one of Payload's Postgres, SQLite or MongoDB adapters, ` +
        `or the "${collection}" collection is not in the Payload config`,
    )
  }
  return table
}

const execute = (payload: Payload, raw: string) => internals(payload).execute!({ drizzle: internals(payload).drizzle, raw })

/**
 * The ids of the steps that have a run in progress: a lock that is younger than its lifetime.
 *
 * This is also how the engine learns whether the record collection can be used at all. On
 * Postgres and SQLite the statement fails while the collection's table does not exist, which
 * is the state of a host that installed a version with the collection and has not run its
 * migration yet. The caller catches that; nothing is written here.
 */
export const lockedSteps = async (payload: Payload, collection: string): Promise<Set<string>> => {
  if (internals(payload).name === 'mongoose') {
    const model = internals(payload).collections?.[collection]
    if (!model) {
      throw new Error(`The collection "${collection}" is not in the Payload config`)
    }
    const found = await model.collection
      .find(
        { $expr: { $gte: [{ $ifNull: ['$lockedAt', 0] }, { $subtract: [{ $toLong: '$$NOW' }, lifetime()] }] }, lockedBy: { $type: 'string' } },
        { projection: { step: 1 } },
      )
      .toArray()
    return new Set(found.map((document) => String(document.step)))
  }
  const result = await execute(
    payload,
    `SELECT "step" FROM ${sqlTable(payload, collection)} WHERE "locked_by" IS NOT NULL AND "locked_at" >= ${sqlNow(payload)} - ${lifetime()}`,
  )
  return new Set((result.rows ?? []).map((row) => String((row as { step?: unknown }).step)))
}

/**
 * Takes the lock of `step` for a new run and returns the name of that run, or `undefined`
 * when another run holds a lock that is still alive. Creates the step's document when it has
 * none, so that a run always has a document to record itself in.
 */
export const takeStepLock = async (payload: Payload, collection: string, step: string): Promise<string | undefined> => {
  const holder = randomUUID()
  if (internals(payload).name === 'mongoose') {
    const { _id, documents } = mongoTarget(payload, collection, step)
    // The lock is free when it was never taken, was released, or is older than its lifetime.
    const free = {
      $or: [
        { $not: [{ $eq: [{ $type: '$lockedBy' }, 'string'] }] },
        { $lt: [{ $ifNull: ['$lockedAt', 0] }, { $subtract: [{ $toLong: '$$NOW' }, lifetime()] }] },
      ],
    }
    try {
      const document = await documents.findOneAndUpdate(
        { _id },
        [
          {
            $set: {
              createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
              lockedAt: { $cond: [free, { $toLong: '$$NOW' }, '$lockedAt'] },
              lockedBy: { $cond: [free, holder, '$lockedBy'] },
              step,
              updatedAt: { $ifNull: ['$updatedAt', '$$NOW'] },
            },
          },
        ],
        { includeResultMetadata: false, returnDocument: 'after', upsert: true },
      )
      return document?.lockedBy === holder ? holder : undefined
    } catch (error) {
      // Two attempts that both found no document both try to insert it; the one that loses is
      // told that the `_id` exists, which means the other one has the lock.
      if ((error as { code?: unknown } | null)?.code === MONGO_DUPLICATE_KEY) {
        return undefined
      }
      throw error
    }
  }
  const table = sqlTable(payload, collection)
  const db = internals(payload)
  // A text id has no default in the database on SQLite (Payload generates it), so the row
  // brings its own. A numeric id is left to the database.
  const withId = typeof db.idType === 'string' && db.idType.startsWith('uuid')
  const stamp = sqlLiteral(payload, new Date())
  const now = sqlNow(payload)
  const result = await execute(
    payload,
    `INSERT INTO ${table} AS s (${withId ? '"id", ' : ''}"step", "locked_at", "locked_by", "created_at", "updated_at") ` +
      `VALUES (${withId ? `${sqlLiteral(payload, randomUUID())}, ` : ''}${sqlLiteral(payload, step)}, ${now}, ` +
      `${sqlLiteral(payload, holder)}, ${stamp}, ${stamp}) ` +
      `ON CONFLICT ("step") DO UPDATE SET "locked_at" = ${now}, "locked_by" = ${sqlLiteral(payload, holder)} ` +
      `WHERE s."locked_by" IS NULL OR s."locked_at" IS NULL OR s."locked_at" < ${now} - ${lifetime()} RETURNING "locked_by"`,
  )
  return (result.rows?.length ?? 0) === 1 ? holder : undefined
}

/**
 * Writes the time into the lock again, to show that the run `holder` is alive. Returns
 * `false` when the lock is no longer this run's: it expired and another run took it over.
 */
export const renewStepLock = async (payload: Payload, collection: string, step: string, holder: string): Promise<boolean> => {
  if (internals(payload).name === 'mongoose') {
    const { _id, documents } = mongoTarget(payload, collection, step)
    const result = await documents.updateOne({ _id, lockedBy: holder }, [{ $set: { lockedAt: { $toLong: '$$NOW' } } }])
    return (result.matchedCount ?? 0) === 1
  }
  const result = await execute(
    payload,
    `UPDATE ${sqlTable(payload, collection)} SET "locked_at" = ${sqlNow(payload)} ` +
      `WHERE "step" = ${sqlLiteral(payload, step)} AND "locked_by" = ${sqlLiteral(payload, holder)} RETURNING "step"`,
  )
  return (result.rows?.length ?? 0) === 1
}

/** Gives the lock back, when it is still the lock of the run `holder`. */
export const releaseStepLock = async (payload: Payload, collection: string, step: string, holder: string): Promise<void> => {
  if (internals(payload).name === 'mongoose') {
    const { _id, documents } = mongoTarget(payload, collection, step)
    await documents.updateOne({ _id, lockedBy: holder }, { $set: { lockedAt: null, lockedBy: null } })
    return
  }
  await execute(
    payload,
    `UPDATE ${sqlTable(payload, collection)} SET "locked_at" = NULL, "locked_by" = NULL ` +
      `WHERE "step" = ${sqlLiteral(payload, step)} AND "locked_by" = ${sqlLiteral(payload, holder)} RETURNING "step"`,
  )
}
