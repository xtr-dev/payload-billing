import type { Payload } from 'payload'
import { resolveSqlTable, sqlIdLiteral, sqlLiteral, toSnakeCase } from '@xtr-dev/payload-tx'
import type { RunStepsOptions, UpgradeStatus, UpgradeStepDefinition, UpgradeStepResult } from './upgradeSteps/index'

import { collectionSlugByRole } from './collections/roles'
import { createUpgradeSteps } from './upgradeSteps/index'
import { createContextLogger } from './utils/logger'
import { paddedInvoiceNumbers, withoutPadding } from './utils/paddedNumbers'
import { PACKAGE_VERSION } from './version'

/**
 * The upgrade steps of this plugin: what each one changes, the registry that lists them, and
 * the functions a host calls. How steps are reported, locked, run and recorded is the same
 * for every plugin and lives in `src/upgradeSteps`, which knows nothing about billing.
 *
 * Each step is written once, as an `UpgradeStepDefinition`. The exports that 0.17 and older
 * gave a host (`removeStoredPaymentRefunds`, and the three objects with `check` and `run`)
 * are thin wrappers around the definitions, with the signatures and return values they always
 * had. A run through any of them takes the step's lock and is recorded.
 */

/** The part of a Mongoose model this file uses: the MongoDB driver's collection behind it. */
type MongoModel = {
  collection: {
    aggregate: (pipeline: Record<string, unknown>[]) => { toArray: () => Promise<Record<string, unknown>[]> }
    /** The name of the collection in the database, which is what a `$lookup` from another collection names. */
    collectionName: string
    countDocuments: (filter: Record<string, unknown>) => Promise<number>
    find: (filter: Record<string, unknown>, options?: Record<string, unknown>) => { toArray: () => Promise<Record<string, unknown>[]> }
    updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ modifiedCount: number }>
    updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ modifiedCount: number }>
  }
}

/**
 * One-time cleanup after upgrading from 0.7.0 or older on MongoDB: removes the list of refund
 * ids those versions stored in `refunds` on every payment. The field is a join now, computed
 * from the refunds collection, and the stored list is never read or written again; MongoDB
 * keeps it only because it has no schema migration that would drop it. No refund is touched:
 * each refund document carries its own `payment`.
 *
 * Returns the number of documents the list was removed from: payments, plus the stored
 * versions of payments when the payments collection was extended with `versions`. Run it again
 * and it returns 0. On any other database it does nothing and returns 0, because there the
 * list lived in a table that the upgrade's schema migration drops.
 *
 * Only that one field is unset. The write goes to the MongoDB driver directly, so no hook
 * runs, `updatedAt` and `version` stay as they are, and no other field is rewritten. It runs
 * outside of any transaction of the caller, as one `updateMany` per collection.
 *
 * Instances still running 0.7.0 keep writing the list, so call this once they are gone.
 *
 * Works in a migration file as well as in a script: it needs the database connection and the
 * Payload config, not the plugin's `onInit`, which `payload migrate` does not run.
 */
export async function removeStoredPaymentRefunds(payload: Payload): Promise<number> {
  return (await upgradeSteps.runStep(payload, removeStoredPaymentRefundsStep)).count
}

/**
 * The MongoDB collections that can still hold the stored list, each with the path of the list
 * in its documents: the payments, and their stored versions, which keep the document's fields
 * under `version`. Empty on any other database.
 */
const storedRefundLists = (payload: Payload): [MongoModel, string][] => {
  const db = payload.db as unknown as {
    collections?: Record<string, MongoModel | undefined>
    name?: string
    versions?: Record<string, MongoModel | undefined>
  }
  if (db.name !== 'mongoose') {
    return []
  }
  // Asked of the config, not of the running plugin: inside a migration file the plugin has
  // not been started (see `collectionSlugByRole`).
  const paymentsSlug = collectionSlugByRole(payload, 'payments')
  const targets: [MongoModel | undefined, string][] = [
    [db.collections?.[paymentsSlug], 'refunds'],
    [db.versions?.[paymentsSlug], 'version.refunds'],
  ]
  return targets.filter((target): target is [MongoModel, string] => target[0] !== undefined)
}

const removeStoredPaymentRefundsStep: UpgradeStepDefinition = {
  id: 'remove-stored-payment-refunds',
  beforeServing: false,
  call: 'removeStoredPaymentRefunds(payload)',
  check: async (payload) => {
    let pending = 0
    for (const [model, path] of storedRefundLists(payload)) {
      pending += await model.collection.countDocuments({ [path]: { $exists: true } })
    }
    return { pending }
  },
  description:
    'MongoDB only. Removes the list of refund ids that 0.7.0 and older stored on every payment. ' +
    'The field is a join now, and the stored list is never read again.',
  run: async (payload) => {
    let removed = 0
    for (const [model, path] of storedRefundLists(payload)) {
      const result = await model.collection.updateMany({ [path]: { $exists: true } }, { $unset: { [path]: '' } })
      removed += result.modifiedCount
    }
    return removed
  },
  safeWhileOldInstancesRun: true,
  sinceVersion: '0.8.0',
}

/**
 * A one-off change to stored data that an upgrade of the plugin asks for, in the shape the
 * steps of 0.17 are exported in. Unless the host turns automatic running on, the plugin never
 * runs a step by itself: at start it logs one warning per step whose `check` finds work, and
 * the host calls `run`, or `runUpgradeSteps` for all of them, from a migration file or a
 * script.
 *
 * `check` and `run` need a Payload instance that is connected to the database and has
 * `billingPlugin` in its config. They do not need the plugin's `onInit` to have run, which
 * `payload migrate` skips for the instance it hands to a migration.
 */
export interface UpgradeStep {
  /**
   * How many documents still need the step. It asks the data, not a record of earlier runs, so
   * it is also right for a database restored from an old backup. 0 on a database the step does
   * not apply to.
   */
  check: (payload: Payload) => Promise<number>
  /** Names the step; stays the same in every later version. */
  id: string
  /**
   * Changes the documents that need the step and returns how many it changed. Safe to run
   * again: a second run finds nothing and returns 0. The run is recorded in the
   * `billing-upgrade-steps` collection. While another run of the step is in progress, on this
   * or another instance, it waits for that run to end first.
   */
  run: (payload: Payload) => Promise<number>
  /**
   * Whether the step may run while instances of the version before `sinceVersion` still
   * serve requests.
   */
  safeWhileOldInstancesRun: boolean
  /** The first version of the plugin that asks for the step. */
  sinceVersion: string
}

/**
 * The invoice figures the step below repairs, with their SQL columns. `emptyIsLegacy` says
 * whether an empty value (`null`) is something only 0.16.0 stored. That is so for the tax:
 * this version stores a number there on every create and update. An empty discount is still
 * stored today when a caller sends `discountAmount: null`, means "no discount", and is left
 * as it is.
 */
const LEGACY_FIGURES = [
  { column: 'tax_amount', emptyIsLegacy: true, field: 'taxAmount' },
  { column: 'discount_amount', emptyIsLegacy: false, field: 'discountAmount' },
] as const

/** The SQL condition for a column that holds a value the step replaces by 0. */
const sqlNeedsRepair = ({ column, emptyIsLegacy }: (typeof LEGACY_FIGURES)[number]): string =>
  // 'NaN' matches the numeric NaN of Postgres and the text 'NaN' that SQLite keeps in a
  // numeric column for a value it could not store as a number.
  emptyIsLegacy ? `("${column}" = 'NaN' OR "${column}" IS NULL)` : `"${column}" = 'NaN'`

/**
 * The MongoDB filter for the same. `null` in a filter also matches a document that does not
 * have the field at all.
 */
const mongoNeedsRepair = ({ emptyIsLegacy, field }: (typeof LEGACY_FIGURES)[number]): Record<string, unknown> =>
  emptyIsLegacy ? { [field]: { $in: [Number.NaN, null] } } : { [field]: Number.NaN }

/** The parts of Payload's Postgres and SQLite adapters the step below uses. */
type SqlAdapter = {
  drizzle?: unknown
  execute?: (args: { drizzle?: unknown; raw: string }) => Promise<{ rows?: unknown[] }>
  name?: string
}

/**
 * Where the invoices are, for the statements of `repairUnreadableInvoiceFigures`: the
 * MongoDB collection, the SQL table, or neither on another database or before the tables
 * exist.
 */
const invoiceStore = (payload: Payload): { model?: MongoModel; sql?: { db: Required<Pick<SqlAdapter, 'execute'>> & SqlAdapter; table: string } } => {
  // Asked of the config, not of the running plugin: inside a migration file the plugin has
  // not been started (see `collectionSlugByRole`).
  const invoicesSlug = collectionSlugByRole(payload, 'invoices')
  const db = payload.db as unknown as { collections?: Record<string, MongoModel | undefined> } & SqlAdapter
  if (db.name === 'mongoose') {
    return { model: db.collections?.[invoicesSlug] }
  }
  const table = resolveSqlTable(payload, toSnakeCase(invoicesSlug), ['id', ...LEGACY_FIGURES.map(({ column }) => column)])
  if (!table || typeof db.execute !== 'function') {
    return {}
  }
  return { sql: { db: db as Required<Pick<SqlAdapter, 'execute'>> & SqlAdapter, table } }
}

/**
 * Upgrade step for invoices that 0.16.0 stored with a figure this version never stores: a
 * `taxAmount` or `discountAmount` that is "not a number", or an empty `taxAmount`.
 *
 * - **Not a number.** 0.16.0 stored that on Postgres and SQLite when a create or update sent
 *   text that is no number (`taxAmount: 'abc'` over REST) or a JavaScript `NaN` (a calculation
 *   of the host's that went wrong, through the Local API). The API shows the field as empty.
 *   The database keeps the value `NaN`, which a sum in SQL turns into `NaN` as well and which
 *   the invoice PDF refuses to print.
 * - **An empty tax.** 0.16.0 stored `null` when a create or update sent `taxAmount: null`, on
 *   every database. A sum in SQL skips it, and code that reads the field has to expect `null`
 *   next to a number.
 *
 * 0.16.0 counted such a figure as 0 in the `amount` it stored, and this version does the
 * same: the invoice can be read, edited and paid, and the first update of it stores 0 in
 * place of the value. `run` does that for all of them at once. No total changes, because the
 * stored `amount` was calculated with 0 already.
 *
 * - `check` returns how many invoices have such a figure. One query over the invoices.
 * - `run` returns how many invoices it changed; a second run returns 0. Only those two fields
 *   are written, with one statement per field straight to the database: no hook runs,
 *   `updatedAt` stays as it is, and stored versions of invoices (the `versions` option) are
 *   not touched. It runs outside of any transaction of the caller.
 *
 * On MongoDB 0.16.0 refused a figure that is not a number, so there only the empty tax is
 * found. The step may run while instances of 0.16.0 are still up. They can store new such
 * figures, so run it again once they are gone.
 */
export const repairUnreadableInvoiceFigures: UpgradeStep = legacyStep(() => repairUnreadableInvoiceFiguresStep)

/** How many invoices hold a figure that `repairUnreadableInvoiceFigures` replaces by 0. */
const unreadableFigures = async (payload: Payload): Promise<number> => {
  const { model, sql } = invoiceStore(payload)
  if (model) {
    return model.collection.countDocuments({ $or: LEGACY_FIGURES.map(mongoNeedsRepair) })
  }
  if (!sql) {
    return 0
  }
  const result = await sql.db.execute({
    drizzle: sql.db.drizzle,
    raw: `SELECT count(*) AS "pending" FROM ${sql.table} WHERE ${LEGACY_FIGURES.map(sqlNeedsRepair).join(' OR ')}`,
  })
  return Number((result.rows?.[0] as { pending?: unknown } | undefined)?.pending ?? 0)
}

const repairUnreadableInvoiceFiguresStep: UpgradeStepDefinition = {
  id: 'repair-unreadable-invoice-figures',
  beforeServing: false,
  call: 'repairUnreadableInvoiceFigures.run(payload)',
  check: async (payload) => ({ pending: await unreadableFigures(payload) }),
  description:
    'Writes 0 into every invoice tax or discount that 0.16.0 stored as "not a number", and into every empty tax. ' +
    'The plugin counts these figures as 0 already, so no total changes.',
  run: async (payload) => {
    const { model, sql } = invoiceStore(payload)
    const changed = new Set<string>()
    if (model) {
      // Counted before the writes: an invoice with both figures in need is one invoice.
      const pending = await unreadableFigures(payload)
      for (const figure of LEGACY_FIGURES) {
        await model.collection.updateMany(mongoNeedsRepair(figure), { $set: { [figure.field]: 0 } })
      }
      return pending
    }
    if (!sql) {
      return 0
    }
    for (const figure of LEGACY_FIGURES) {
      const result = await sql.db.execute({
        drizzle: sql.db.drizzle,
        raw: `UPDATE ${sql.table} SET "${figure.column}" = 0 WHERE ${sqlNeedsRepair(figure)} RETURNING "id"`,
      })
      for (const row of result.rows ?? []) {
        changed.add(String((row as { id?: unknown }).id))
      }
    }
    return changed.size
  },
  safeWhileOldInstancesRun: true,
  sinceVersion: '0.17.0',
}

/** MongoDB's error code for a write that would store a unique value a second time. */
const MONGO_DUPLICATE_KEY = 11000

/**
 * Upgrade step for invoices whose stored number has white space around it (`"INV-2026-0007 "`).
 * Versions up to 0.16.0 stored a number exactly as it was sent, so a number that was typed or
 * pasted with a space, or imported from a file with the line ending still on it, is stored
 * that way. This version trims a number when it is written.
 *
 * Such an invoice works without the step: it can be read, saved and paid, its number is
 * trimmed by the first update that sends the number without the white space, and the series
 * does not hand its number out again (it compares numbers without their white space). What
 * the step changes is what the invoice shows and prints, what a search for the number finds,
 * and that the unique index on `number` then stands behind the number as it is printed.
 *
 * - `check` returns how many invoices have such a number. One query over the invoices.
 * - `run` stores the number without the white space, one invoice at a time, and returns how
 *   many it changed. A number that another invoice already has in its trimmed form is not
 *   written, because two invoices would share a number then. It is left as it is and logged
 *   as a warning that names both invoices, and `check` keeps counting it until one of the two
 *   has been given another number. Only `number` is written, straight to the database: no hook
 *   runs, `updatedAt` stays as it is, and stored versions of invoices (the `versions` option)
 *   are not touched. It runs outside of any transaction of the caller.
 *
 * What is removed is the white space JavaScript's `trim()` removes, which is also what this
 * version removes from a number it stores: the space, the tab and the line endings, and the
 * ones that arrive by paste or import, such as the no-break space and the byte order mark.
 * The step may run while instances of 0.16.0 are still up. They can store new such numbers, so run it again once
 * they are gone.
 */
export const trimInvoiceNumbers: UpgradeStep = legacyStep(() => trimInvoiceNumbersStep)

const trimInvoiceNumbersStep: UpgradeStepDefinition = {
  id: 'trim-invoice-numbers',
  // The upgrade notes ask for this step before the new version serves requests: until it has
  // run, the unique index does not see that a padded number and its trimmed form are one.
  beforeServing: true,
  call: 'trimInvoiceNumbers.run(payload)',
  check: async (payload) => {
    const pending = (await paddedInvoiceNumbers(payload, collectionSlugByRole(payload, 'invoices'))).length
    // Which of them the step cannot change takes a query per number, so it is only asked
    // when there are any.
    return { pending, unchangeable: pending > 0 ? await numbersToRename(payload) : 0 }
  },
  decide: 'Without the white space around it, the number of such an invoice is the number of another invoice (or nothing is left of it): give one of the two another number',
  description:
    'Stores invoice numbers without the white space that 0.16.0 and older kept around them. ' +
    'A number that another invoice already has in its trimmed form is left as it is.',
  run: async (payload) => {
    const { model, sql } = invoiceStore(payload)
    const logger = createContextLogger(payload, 'Upgrade')
    let changed = 0
    for (const { id, number } of await paddedInvoiceNumbers(payload, collectionSlugByRole(payload, 'invoices'))) {
      const trimmed = withoutPadding(number)
      // A number of white space only has no trimmed form; the invoice keeps what it has.
      if (trimmed === '') {
        logger.warn(`Invoice ${String(id)} has a number of white space only; it was left as it is`)
        continue
      }
      let written = false
      let holder: unknown
      if (model) {
        // Looked up first: on MongoDB the unique index on `number` can be missing (it cannot
        // be built while two invoices share a number), and then nothing else would refuse.
        holder = (await model.collection.find({ number: trimmed }, { projection: { _id: 1 } }).toArray())[0]?._id
        if (holder === undefined) {
          try {
            written = (await model.collection.updateOne({ _id: id, number }, { $set: { number: trimmed } })).modifiedCount === 1
          } catch (error) {
            // Another invoice got the number between the lookup and the write.
            if ((error as { code?: unknown } | null)?.code !== MONGO_DUPLICATE_KEY) {
              throw error
            }
            holder = 'another invoice'
          }
        }
      } else if (sql) {
        const literal = (text: string) => sqlLiteral(payload, text)
        const taken = await sql.db.execute({
          drizzle: sql.db.drizzle,
          raw: `SELECT "id" FROM ${sql.table} WHERE "number" = ${literal(trimmed)}`,
        })
        holder = (taken.rows?.[0] as { id?: unknown } | undefined)?.id
        if (holder === undefined) {
          // The statement itself looks once more, so a number taken since the lookup is not
          // written either; the unique index on `number` stands behind both.
          const result = await sql.db.execute({
            drizzle: sql.db.drizzle,
            raw:
              `UPDATE ${sql.table} SET "number" = ${literal(trimmed)} ` +
              `WHERE "id" = ${sqlIdLiteral(payload, id as number | string)} AND "number" = ${literal(number)} ` +
              `AND NOT EXISTS (SELECT 1 FROM ${sql.table} WHERE "number" = ${literal(trimmed)}) RETURNING "id"`,
          })
          written = (result.rows?.length ?? 0) === 1
        }
      }
      if (written) {
        changed += 1
      } else if (holder !== undefined) {
        logger.warn(
          `Invoice ${String(id)} keeps the number ${JSON.stringify(number)}: without the white space around it, ` +
            `it is the number of invoice ${String(holder)}. Give one of the two another number.`,
        )
      }
    }
    return changed
  },
  safeWhileOldInstancesRun: true,
  sinceVersion: '0.17.0',
}

/** An invoice that records a payment which does not point back at it. */
type UnlinkedRecording = {
  invoice: unknown
  payment: unknown
  /** The invoice the payment points at; `null` when it points nowhere. */
  pointsAt: unknown
}

/**
 * The invoices that record a payment (`invoice.payment`) which does not point back at them
 * (`payment.invoice`), ordered by payment. One query that joins the two collections; empty on
 * a database it cannot ask. An invoice whose payment no longer exists is not among them.
 */
const unlinkedRecordings = async (payload: Payload): Promise<UnlinkedRecording[]> => {
  // Asked of the config, not of the running plugin: inside a migration file the plugin has
  // not been started (see `collectionSlugByRole`).
  const invoicesSlug = collectionSlugByRole(payload, 'invoices')
  const paymentsSlug = collectionSlugByRole(payload, 'payments')
  const db = payload.db as unknown as { collections?: Record<string, MongoModel | undefined> } & SqlAdapter
  if (db.name === 'mongoose') {
    const invoices = db.collections?.[invoicesSlug]
    const payments = db.collections?.[paymentsSlug]
    if (!invoices || !payments) {
      return []
    }
    const found = await invoices.collection
      .aggregate([
        { $match: { payment: { $ne: null } } },
        { $lookup: { as: 'recorded', foreignField: '_id', from: payments.collection.collectionName, localField: 'payment' } },
        { $unwind: '$recorded' },
        // A payment without the field compares as unequal to every invoice id.
        { $match: { $expr: { $ne: ['$recorded.invoice', '$_id'] } } },
        { $sort: { payment: 1, _id: 1 } },
        { $project: { _id: 1, payment: 1, pointsAt: { $ifNull: ['$recorded.invoice', null] } } },
      ])
      .toArray()
    return found.map((row) => ({ invoice: row._id, payment: row.payment, pointsAt: row.pointsAt ?? null }))
  }
  const invoices = resolveSqlTable(payload, toSnakeCase(invoicesSlug), ['id', 'payment_id'])
  const payments = resolveSqlTable(payload, toSnakeCase(paymentsSlug), ['id', 'invoice_id'])
  if (!invoices || !payments || typeof db.execute !== 'function') {
    return []
  }
  const result = await db.execute({
    drizzle: db.drizzle,
    raw:
      `SELECT i."id" AS "invoice", p."id" AS "payment", p."invoice_id" AS "points_at" ` +
      `FROM ${invoices} i JOIN ${payments} p ON p."id" = i."payment_id" ` +
      `WHERE p."invoice_id" IS NULL OR p."invoice_id" <> i."id" ORDER BY p."id", i."id"`,
  })
  return (result.rows ?? []).map((row) => {
    const { invoice, payment, points_at: pointsAt } = row as { invoice: unknown; payment: unknown; points_at: unknown }
    return { invoice, payment, pointsAt: pointsAt ?? null }
  })
}

/**
 * Upgrade step for invoices that record a payment which does not point back at them.
 *
 * This version keeps a payment with one invoice: an invoice that records a payment
 * (`invoice.payment`) is written into that payment (`payment.invoice`), and a payment that
 * points at one invoice cannot be recorded by another. Versions up to 0.16.0 wrote that link
 * back only when an invoice was created with a payment. An invoice that was marked paid by
 * hand with a payment, by an update, left the payment pointing nowhere, and nothing kept a
 * second invoice from recording the same payment.
 *
 * Such documents work without the step: both can be read and saved, and an invoice that
 * names a payment is still refused when another invoice records it, because the invoices are
 * asked as well. What the step adds is the link itself, which is what decides between two
 * requests that reach for one payment at the same moment.
 *
 * - `check` returns how many invoices record a payment that does not point back at them. One
 *   query that joins invoices and payments.
 * - `run` writes the invoice into the payment where that is beyond doubt: one invoice records
 *   the payment and the payment points nowhere. It returns how many payments it changed. A
 *   payment that two invoices record, or that points at another invoice than the one that
 *   records it, is left as it is and logged as a warning that names the documents: which
 *   invoice the money belongs to is for a person to say. Take the payment off the invoice it
 *   did not pay (empty `payment` there) and run the step again; `check` counts these until
 *   then. Only `payment.invoice` is written, straight to the database: no hook runs and
 *   `updatedAt` stays as it is. It runs outside of any transaction of the caller.
 *
 * The step may run while instances of 0.16.0 are still up. They can store new such
 * invoices, so run it again once they are gone.
 */
export const linkRecordedPayments: UpgradeStep = legacyStep(() => linkRecordedPaymentsStep)

const linkRecordedPaymentsStep: UpgradeStepDefinition = {
  id: 'link-recorded-payments',
  beforeServing: false,
  call: 'linkRecordedPayments.run(payload)',
  check: async (payload) => {
    const pending = (await unlinkedRecordings(payload)).length
    return { pending, unchangeable: pending > 0 ? await recordingsToDecide(payload) : 0 }
  },
  decide: 'Such a payment is recorded by two invoices, or points at another invoice than the one that records it: empty `payment` on the invoice it did not pay',
  description:
    'Writes the invoice into every payment that an invoice records and that does not point back at it, where 0.16.0 and older left that link out. ' +
    'A payment that two invoices record is left as it is.',
  run: async (payload) => {
    const logger = createContextLogger(payload, 'Upgrade')
    const paymentsSlug = collectionSlugByRole(payload, 'payments')
    const db = payload.db as unknown as { collections?: Record<string, MongoModel | undefined> } & SqlAdapter
    const byPayment = new Map<string, UnlinkedRecording[]>()
    for (const recording of await unlinkedRecordings(payload)) {
      byPayment.set(String(recording.payment), [...(byPayment.get(String(recording.payment)) ?? []), recording])
    }
    let changed = 0
    for (const recordings of byPayment.values()) {
      const [{ invoice, payment, pointsAt }] = recordings
      if (recordings.length > 1 || pointsAt !== null) {
        logger.warn(
          `Payment ${String(payment)} is recorded as the payment of invoice(s) ${recordings.map((recording) => String(recording.invoice)).join(', ')}` +
            // An id is a number, text or, on MongoDB, an ObjectId, which prints as its hex text.
            (pointsAt === null ? '' : ` and points at invoice ${String(pointsAt as number | string)}`) +
            '; it was left as it is. A payment can be the payment of one invoice: empty `payment` on the invoice it did not pay.',
        )
        continue
      }
      // Both statements apply only while the payment still points nowhere, so a link that a
      // request wrote since the query above is not overwritten.
      if (db.name === 'mongoose') {
        const result = await db.collections?.[paymentsSlug]?.collection.updateOne({ _id: payment, invoice: null }, { $set: { invoice } })
        changed += result?.modifiedCount ?? 0
      } else {
        const table = resolveSqlTable(payload, toSnakeCase(paymentsSlug), ['id', 'invoice_id'])
        const result = await db.execute!({
          drizzle: db.drizzle,
          raw:
            `UPDATE ${table!} SET "invoice_id" = ${sqlIdLiteral(payload, invoice as number | string)} ` +
            `WHERE "id" = ${sqlIdLiteral(payload, payment as number | string)} AND "invoice_id" IS NULL RETURNING "id"`,
        })
        changed += result.rows?.length ?? 0
      }
    }
    return changed
  },
  safeWhileOldInstancesRun: true,
  sinceVersion: '0.17.0',
}

/**
 * How many of the invoices `trimInvoiceNumbers` counts it cannot change: a number of white
 * space only, and a number that another invoice has in its trimmed form.
 */
const numbersToRename = async (payload: Payload): Promise<number> => {
  const { model, sql } = invoiceStore(payload)
  let count = 0
  for (const { number } of await paddedInvoiceNumbers(payload, collectionSlugByRole(payload, 'invoices'))) {
    const trimmed = withoutPadding(number)
    if (trimmed === '') {
      count += 1
    } else if (model) {
      count += (await model.collection.find({ number: trimmed }, { projection: { _id: 1 } }).toArray()).length > 0 ? 1 : 0
    } else if (sql) {
      const taken = await sql.db.execute({
        drizzle: sql.db.drizzle,
        raw: `SELECT "id" FROM ${sql.table} WHERE "number" = ${sqlLiteral(payload, trimmed)}`,
      })
      count += (taken.rows?.length ?? 0) > 0 ? 1 : 0
    }
  }
  return count
}

/**
 * How many of the invoices `linkRecordedPayments` counts it cannot change: the ones whose
 * payment two invoices record, or whose payment points at another invoice.
 */
const recordingsToDecide = async (payload: Payload): Promise<number> => {
  const recordings = await unlinkedRecordings(payload)
  const perPayment = new Map<string, number>()
  for (const { payment } of recordings) {
    perPayment.set(String(payment), (perPayment.get(String(payment)) ?? 0) + 1)
  }
  return recordings.filter(({ payment, pointsAt }) => pointsAt !== null || (perPayment.get(String(payment)) ?? 0) > 1).length
}

/** The path of the status endpoint of the upgrade steps, below the API route. The run endpoint is `/run` under it. */
export const UPGRADE_STEPS_ENDPOINT_PATH = '/payload-billing/upgrade-steps'

/** The path of the admin view of the upgrade steps, below the admin route. */
export const UPGRADE_STEPS_VIEW_PATH = '/billing-upgrade-steps'

/**
 * The registry: every upgrade step of the plugin, oldest first. A new step is added here and
 * nowhere else; CONTRIBUTING.md has the convention.
 *
 * @internal Exported for the tests, which add steps of their own; not part of the package's API.
 */
export const billingUpgradeSteps: UpgradeStepDefinition[] = [
  removeStoredPaymentRefundsStep,
  repairUnreadableInvoiceFiguresStep,
  trimInvoiceNumbersStep,
  linkRecordedPaymentsStep,
]

/**
 * Whether the database holds no payment, invoice or refund. On such a database no upgrade
 * step has anything to change, which is what the engine needs to know for a step whose need
 * cannot be seen in the data.
 */
const holdsNoBillingDocuments = async (payload: Payload): Promise<boolean> => {
  for (const role of ['payments', 'invoices', 'refunds'] as const) {
    const { docs } = await payload.find({ collection: collectionSlugByRole(payload, role), depth: 0, limit: 1, pagination: false })
    if (docs.length > 0) {
      return false
    }
  }
  return true
}

/**
 * The engine for this plugin's steps. Exported for the plugin's own start-up code, its
 * endpoints and the tests; hosts use `getUpgradeStatus` and `runUpgradeSteps`.
 */
export const upgradeSteps = createUpgradeSteps({
  guide: 'UPGRADING.md',
  isFreshInstall: holdsNoBillingDocuments,
  logger: (payload) => createContextLogger(payload, 'Upgrade'),
  packageName: '@xtr-dev/payload-billing',
  packageVersion: PACKAGE_VERSION,
  // Asked of the config, not of the running plugin: inside a migration file the plugin has
  // not been started (see `collectionSlugByRole`).
  recordCollection: (payload) => collectionSlugByRole(payload, 'upgradeSteps'),
  runFunction: 'runUpgradeSteps',
  steps: billingUpgradeSteps,
})

/**
 * A registered step in the shape 0.17 exported its steps in. The definition is looked up when
 * a function is called, because the exports stand above the definitions in this file.
 */
function legacyStep(definition: () => UpgradeStepDefinition): UpgradeStep {
  return {
    get id() {
      return definition().id
    },
    check: async (payload) => (await definition().check!(payload)).pending,
    run: async (payload) => (await upgradeSteps.runStep(payload, definition())).count,
    get safeWhileOldInstancesRun() {
      return definition().safeWhileOldInstancesRun
    },
    get sinceVersion() {
      return definition().sinceVersion
    },
  }
}

/**
 * Where every upgrade step of the plugin stands on this database: whether documents still
 * need it, how many, how many of those it cannot change, whether a run is in progress, and
 * when, by which version and by what it last ran.
 *
 * Whether a step is needed is asked of the data each time, so the answer is also right for a
 * database restored from an old backup and for a step that was run by hand. `pendingSteps`
 * lists the ids of the steps that running would change something for. The function reads and
 * never writes, and it does not throw when the `billing-upgrade-steps` table is missing:
 * `recordStore` then says so, and the steps are reported from the data alone.
 *
 * Works in a migration file as well as in a script or a request handler: it needs the
 * database connection and the Payload config, not the plugin's `onInit`.
 */
export const getUpgradeStatus = (payload: Payload): Promise<UpgradeStatus> => upgradeSteps.getStatus(payload)

/** What `runUpgradeSteps` takes next to the Payload instance. */
export interface RunUpgradeStepsOptions {
  /**
   * The ids of the steps to run. Without it every step runs, in the order of their versions.
   * An id that is not a step of the plugin is an error, before anything runs.
   */
  ids?: string[]
  /** Where the call comes from, for the record of the run. Without it the record says `function`. */
  trigger?: 'migration' | 'script'
}

/**
 * Runs upgrade steps, one after another, and returns what each came to: its id, how many
 * documents it changed, and whether the run was recorded. Every step is safe to run twice, so
 * a step that has nothing to do runs as well, changes nothing and returns 0.
 *
 * Each step runs under its lock. While another run of a step is in progress, on this or
 * another instance, this call waits for it to end and then runs the step, which finds nothing
 * left. A step that throws stops the call with its error; the steps before it stay done.
 *
 * The steps write outside of any transaction of the caller, as they always did. On Postgres
 * and SQLite, call this from a migration file that runs after the migration that creates the
 * `billing-upgrade-steps` table. Before that table exists the steps run all the same, without
 * a lock and without a record, and each says so in the log.
 *
 * Works in a migration file as well as in a script: it needs the database connection and the
 * Payload config, not the plugin's `onInit`, which `payload migrate` does not run.
 */
export const runUpgradeSteps = (payload: Payload, { ids, trigger }: RunUpgradeStepsOptions = {}): Promise<UpgradeStepResult[]> => {
  const options: RunStepsOptions = { ids, ifBusy: 'wait', trigger: trigger ?? 'function' }
  return upgradeSteps.run(payload, options)
}

/**
 * Logs one warning for every upgrade step that still has work, and one when the table of the
 * record collection is missing. Called when Payload starts. It changes nothing and never
 * throws; the wording is the engine's, see `warnAboutPending` in `src/upgradeSteps/engine.ts`.
 *
 * @internal Exported for the spec files; not part of the package's API.
 */
export async function warnAboutPendingUpgradeSteps(payload: Payload): Promise<void> {
  await upgradeSteps.warnAboutPending(payload)
}
