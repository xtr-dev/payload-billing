import type { Payload } from 'payload'
import { resolveSqlTable, toSnakeCase } from '@xtr-dev/payload-tx'
import { defaults } from './plugin/config'
import { extractSlug } from './plugin/utils'
import { billing } from './refunds'
import { createContextLogger } from './utils/logger'

/** The part of a Mongoose model this file uses: the MongoDB driver's collection behind it. */
type MongoModel = {
  collection: {
    countDocuments: (filter: Record<string, unknown>) => Promise<number>
    updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ modifiedCount: number }>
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
 */
export async function removeStoredPaymentRefunds(payload: Payload): Promise<number> {
  const db = payload.db as unknown as {
    collections?: Record<string, MongoModel | undefined>
    name?: string
    versions?: Record<string, MongoModel | undefined>
  }
  if (db.name !== 'mongoose') {
    return 0
  }

  const paymentsSlug = extractSlug(billing(payload).collections?.payments, defaults.paymentsCollection)
  // A stored version keeps the document's fields under `version`
  const targets: [MongoModel | undefined, string][] = [
    [db.collections?.[paymentsSlug], 'refunds'],
    [db.versions?.[paymentsSlug], 'version.refunds'],
  ]

  let removed = 0
  for (const [model, path] of targets) {
    if (!model) {
      continue
    }
    const result = await model.collection.updateMany({ [path]: { $exists: true } }, { $unset: { [path]: '' } })
    removed += result.modifiedCount
  }
  return removed
}

/**
 * A one-off change to stored data that an upgrade of the plugin asks for. The plugin never
 * runs a step by itself: at start it logs one warning per step whose `check` finds work, and
 * the host calls `run`, from a migration file or a script.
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
   * again: a second run finds nothing and returns 0.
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

/** The invoice fields that 0.16.0 could store as "not a number", with their SQL columns. */
const UNREADABLE_FIGURES = [
  { column: 'tax_amount', field: 'taxAmount' },
  { column: 'discount_amount', field: 'discountAmount' },
] as const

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
  const invoicesSlug = extractSlug(billing(payload).collections?.invoices, defaults.invoicesCollection)
  const db = payload.db as unknown as { collections?: Record<string, MongoModel | undefined> } & SqlAdapter
  if (db.name === 'mongoose') {
    return { model: db.collections?.[invoicesSlug] }
  }
  const table = resolveSqlTable(payload, toSnakeCase(invoicesSlug), ['id', ...UNREADABLE_FIGURES.map(({ column }) => column)])
  if (!table || typeof db.execute !== 'function') {
    return {}
  }
  return { sql: { db: db as Required<Pick<SqlAdapter, 'execute'>> & SqlAdapter, table } }
}

/**
 * Upgrade step for invoices whose `taxAmount` or `discountAmount` holds "not a number".
 *
 * 0.16.0 stored that on Postgres and SQLite when a create or update sent text that is no
 * number (`taxAmount: 'abc'` over REST) or a JavaScript `NaN` (a calculation of the host's
 * that went wrong, through the Local API). It counted the figure as 0 in the `amount` it
 * stored, and the API shows the field as empty. The database keeps the value `NaN`, which a
 * sum in SQL turns into `NaN` as well and which the invoice PDF refuses to print.
 *
 * The plugin keeps counting such a figure as 0: the invoice can be read, edited and paid, and
 * the first update of it stores 0 in place of the unreadable value. `run` does the same for
 * all of them at once: it writes 0 into every unreadable `taxAmount` and `discountAmount`.
 * No total changes, because the stored `amount` was calculated with 0 already.
 *
 * - `check` returns how many invoices have such a figure. One query over the invoices.
 * - `run` returns how many invoices it changed; a second run returns 0. Only those two fields
 *   are written, with one statement per field straight to the database: no hook runs,
 *   `updatedAt` stays as it is, and stored versions of invoices (the `versions` option) are
 *   not touched. It runs outside of any transaction of the caller.
 *
 * On MongoDB 0.16.0 refused these requests, so there is normally nothing to do; the step
 * looks all the same. It may run while instances of 0.16.0 are still up. They can store new
 * unreadable figures, so run it again once they are gone.
 */
export const repairUnreadableInvoiceFigures: UpgradeStep = {
  id: 'repair-unreadable-invoice-figures',
  check: async (payload) => {
    const { model, sql } = invoiceStore(payload)
    if (model) {
      return model.collection.countDocuments({ $or: UNREADABLE_FIGURES.map(({ field }) => ({ [field]: Number.NaN })) })
    }
    if (!sql) {
      return 0
    }
    // 'NaN' matches the numeric NaN of Postgres and the text 'NaN' that SQLite keeps in a
    // numeric column for a value it could not store as a number.
    const result = await sql.db.execute({
      drizzle: sql.db.drizzle,
      raw: `SELECT count(*) AS "pending" FROM ${sql.table} WHERE ${UNREADABLE_FIGURES.map(({ column }) => `"${column}" = 'NaN'`).join(' OR ')}`,
    })
    return Number((result.rows?.[0] as { pending?: unknown } | undefined)?.pending ?? 0)
  },
  run: async (payload) => {
    const { model, sql } = invoiceStore(payload)
    const changed = new Set<string>()
    if (model) {
      // Counted before the writes: an invoice with both figures unreadable is one invoice.
      const pending = await repairUnreadableInvoiceFigures.check(payload)
      for (const { field } of UNREADABLE_FIGURES) {
        await model.collection.updateMany({ [field]: Number.NaN }, { $set: { [field]: 0 } })
      }
      return pending
    }
    if (!sql) {
      return 0
    }
    for (const { column } of UNREADABLE_FIGURES) {
      const result = await sql.db.execute({
        drizzle: sql.db.drizzle,
        raw: `UPDATE ${sql.table} SET "${column}" = 0 WHERE "${column}" = 'NaN' RETURNING "id"`,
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

/** The upgrade steps a start checks, with the call the warning tells the host to make. */
const UPGRADE_STEPS: { call: string; step: UpgradeStep }[] = [
  { call: 'repairUnreadableInvoiceFigures.run(payload)', step: repairUnreadableInvoiceFigures },
]

/**
 * Logs one warning for every upgrade step whose `check` finds documents that still need it.
 * Called when Payload starts. It changes nothing. A check that fails (the tables of a new
 * version do not exist before the migration has run) is not a reason to keep the application
 * from starting, and says nothing about whether the step is needed, so it is skipped.
 */
export async function warnAboutPendingUpgradeSteps(payload: Payload): Promise<void> {
  const logger = createContextLogger(payload, 'Upgrade')
  for (const { call, step } of UPGRADE_STEPS) {
    try {
      const pending = await step.check(payload)
      if (pending > 0) {
        logger.warn(
          `Upgrade step "${step.id}" (since ${step.sinceVersion}) is pending for ${pending} document(s). ` +
            `Run ${call} from @xtr-dev/payload-billing once; see UPGRADING.md.`,
        )
      }
    } catch (error) {
      logger.debug(`Could not check upgrade step "${step.id}": ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
