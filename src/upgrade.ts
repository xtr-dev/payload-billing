import type { Payload } from 'payload'
import { resolveSqlTable, toSnakeCase } from '@xtr-dev/payload-tx'
import { collectionSlugByRole } from './collections/roles'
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
 *
 * Works in a migration file as well as in a script: it needs the database connection and the
 * Payload config, not the plugin's `onInit`, which `payload migrate` does not run.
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

  // Asked of the config, not of the running plugin: inside a migration file the plugin has
  // not been started (see `collectionSlugByRole`).
  const paymentsSlug = collectionSlugByRole(payload, 'payments')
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
export const repairUnreadableInvoiceFigures: UpgradeStep = {
  id: 'repair-unreadable-invoice-figures',
  check: async (payload) => {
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
  },
  run: async (payload) => {
    const { model, sql } = invoiceStore(payload)
    const changed = new Set<string>()
    if (model) {
      // Counted before the writes: an invoice with both figures in need is one invoice.
      const pending = await repairUnreadableInvoiceFigures.check(payload)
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
