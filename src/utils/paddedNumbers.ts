import type { Payload, PayloadRequest } from 'payload'
import { getTransactionSession, resolveSqlTable, toSnakeCase } from '@xtr-dev/payload-tx'

/** The part of a Mongoose model this file uses: the MongoDB driver's collection behind it. */
type MongoModel = {
  collection: {
    find: (filter: Record<string, unknown>, options?: Record<string, unknown>) => { toArray: () => Promise<Record<string, unknown>[]> }
  }
}

/** The parts of Payload's database adapters this file uses. */
type Adapter = {
  collections?: Record<string, MongoModel | undefined>
  drizzle?: unknown
  execute?: (args: { drizzle?: unknown; raw: string }) => Promise<{ rows?: unknown[] }>
  name?: string
}

/**
 * The white space that counts as padding around an invoice number: a space, a tab, a line feed
 * and a carriage return. That is what typing, pasting and a CSV import leave behind, and what
 * all three databases can be asked for in the same way.
 */
const NUMBER_PADDING = ' \t\n\r'

/** `number` without the white space of {@link NUMBER_PADDING} around it. */
export const withoutPadding = (number: string): string => number.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, '')

/** The SQL expression for the same, on Postgres and on SQLite. */
const SQL_NUMBER_WITHOUT_PADDING = `trim("number", ' ' || char(9) || char(10) || char(13))`

/** The MongoDB filter for a number with such white space around it. */
const MONGO_PADDED_NUMBER = { number: { $regex: `^[${NUMBER_PADDING}]|[${NUMBER_PADDING}]$` } }

/**
 * The invoices whose stored number has white space around it: their id and that number.
 * Versions up to 0.16.0 stored a number exactly as it was sent; this version trims a number
 * when it writes one, so these are invoices from before the upgrade.
 *
 * One query over all invoices, sent to the database directly, which includes invoices in the
 * trash. Empty on a database it cannot ask (another adapter, or before the invoices table
 * exists).
 *
 * With `req` it reads on the connection of that request's transaction, when it has one. A
 * request that asks from inside its transaction must not take a second connection for this:
 * with as many requests waiting for the series as the pool has connections, each holding one
 * for its transaction, the request whose turn it is would wait for a free connection that
 * only its own progress could release. Without `req` it reads what is committed.
 */
export const paddedInvoiceNumbers = async (
  payload: Payload,
  invoicesSlug: string,
  req?: Partial<PayloadRequest>,
): Promise<{ id: unknown; number: string }[]> => {
  const db = payload.db as unknown as Adapter
  const session = req ? await getTransactionSession(payload, req) : undefined
  if (db.name === 'mongoose') {
    const found = await db.collections?.[invoicesSlug]?.collection
      .find(MONGO_PADDED_NUMBER, { projection: { number: 1 }, ...(session ? { session } : {}) })
      .toArray()
    return (found ?? []).map((invoice) => ({ id: invoice._id, number: String(invoice.number) }))
  }
  const table = resolveSqlTable(payload, toSnakeCase(invoicesSlug), ['id', 'number'])
  if (!table || typeof db.execute !== 'function') {
    return []
  }
  const statement = `SELECT "id", "number" FROM ${table} WHERE "number" <> ${SQL_NUMBER_WITHOUT_PADDING} ORDER BY "id"`
  const result = await db.execute({
    drizzle: session ?? db.drizzle,
    // Postgres has the function `char` under the name `chr`.
    raw: db.name === 'postgres' ? statement.replace(/char\(/g, 'chr(') : statement,
  })
  return (result.rows ?? []).map((row) => ({ id: (row as { id: unknown }).id, number: String((row as { number: unknown }).number) }))
}

/**
 * How long a reading of the padded numbers is used before the invoices are asked again.
 *
 * The numbers with padding are found by a query that has to look at every invoice, because no
 * index knows a number without its white space. Asking for every new number would make each
 * create as slow as the invoices collection is large. The set can only grow through a program
 * that still stores numbers as they are sent: an instance of 0.16.0 that runs next to this
 * version during a deploy, or another writer to the database. A number such a program stores
 * with padding is seen at the latest this long afterwards.
 *
 * An object, so that the tests can read the invoices anew for every number.
 *
 * @internal Exported for the tests in dev/; not part of the package's API.
 */
export const paddedNumberReading = { maxAgeMs: 30_000 }

const readings = new WeakMap<Payload, Map<string, { at: number; numbers: Promise<Map<string, string[]>> }>>()

/**
 * The invoice numbers that are in use with white space around them, each without that white
 * space, with the ids of the invoices that hold it (as text).
 *
 * The unique index on `number` and a lookup by `number` both treat `"INV-2026-0007 "` and
 * `"INV-2026-0007"` as two numbers. On paper they are one, so whoever hands out a number asks
 * here as well. See {@link paddedNumberReading} for how fresh the answer is; `fresh` reads
 * the invoices now. `req` is the request that asks, see {@link paddedInvoiceNumbers}.
 */
export const paddedNumbersInUse = (
  payload: Payload,
  invoicesSlug: string,
  { fresh = false, req }: { fresh?: boolean; req?: Partial<PayloadRequest> } = {},
): Promise<Map<string, string[]>> => {
  const perCollection = readings.get(payload) ?? new Map<string, { at: number; numbers: Promise<Map<string, string[]>> }>()
  readings.set(payload, perCollection)
  const reading = perCollection.get(invoicesSlug)
  if (reading && !fresh && Date.now() - reading.at < paddedNumberReading.maxAgeMs) {
    // A reading can have been started on the connection of another request's transaction,
    // and fail with that transaction. This caller then reads for itself.
    return reading.numbers.catch(() => paddedNumbersInUse(payload, invoicesSlug, { fresh: true, req }))
  }
  const numbers = paddedInvoiceNumbers(payload, invoicesSlug, req).then((padded) => {
    const byNumber = new Map<string, string[]>()
    for (const { id, number } of padded) {
      const trimmed = withoutPadding(number)
      byNumber.set(trimmed, [...(byNumber.get(trimmed) ?? []), String(id)])
    }
    return byNumber
  })
  const entry = { at: Date.now(), numbers }
  perCollection.set(invoicesSlug, entry)
  // A reading that failed is not kept: the next caller asks again.
  numbers.catch(() => {
    if (perCollection.get(invoicesSlug) === entry) {
      perCollection.delete(invoicesSlug)
    }
  })
  return numbers
}
