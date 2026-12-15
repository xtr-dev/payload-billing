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
 * The code points that count as white space around an invoice number: exactly the ones that
 * JavaScript's `String.prototype.trim()` removes (the white space and the line terminators of
 * ECMAScript). The plugin trims a number with these when it stores one, so a number from before
 * that (0.16.0 stored a number as it was sent) is "the same number with padding" when it
 * differs from another by these characters only.
 *
 * Next to what a keyboard types (space, tab, the line endings) the list holds what arrives by
 * paste or import: the no-break space of a web page or a spreadsheet, the byte order mark in
 * front of the first field of a CSV file, the typographic spaces of U+2000 to U+200A, the
 * ideographic space, the line and paragraph separators.
 *
 * This one list is where the JavaScript expression, the SQL conditions and the MongoDB filter
 * below come from, so the three cannot disagree about a character. A character that is not
 * here (the zero width space U+200B, the next-line control U+0085) is part of the number.
 */
const PADDING_CODE_POINTS = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]

/** A code point as four hexadecimal digits; every code point of the list fits in four. */
const hex = (codePoint: number): string => codePoint.toString(16).padStart(4, '0')

/**
 * The list as the inside of a regular expression's character class, every character written
 * as `\uXXXX`. JavaScript and Postgres both read that escape, and the text itself is plain
 * ASCII, so it passes through any connection encoding unchanged.
 */
const PADDING_CLASS = PADDING_CODE_POINTS.map((codePoint) => `\\u${hex(codePoint)}`).join('')

const PADDING_AROUND = new RegExp(`^[${PADDING_CLASS}]+|[${PADDING_CLASS}]+$`, 'g')

/** `number` without the white space of {@link PADDING_CODE_POINTS} around it. */
export const withoutPadding = (number: string): string => number.replace(PADDING_AROUND, '')

/**
 * The SQL condition for a number with such white space at either end.
 *
 * - Postgres: a regular expression with the same character class. The pattern is written as
 *   an escape string (`E'…'`, backslashes doubled), which Postgres reads the same whether or
 *   not `standard_conforming_strings` is on.
 * - SQLite has no regular expressions without an extension. Its `trim(X, Y)` removes every
 *   character of Y from both ends of X, and `char()` makes a character from its code point.
 */
const sqlNumberIsPadded = (adapterName: string | undefined): string =>
  adapterName === 'postgres'
    ? `"number" ~ E'^[${PADDING_CLASS.replace(/\\/g, '\\\\')}]|[${PADDING_CLASS.replace(/\\/g, '\\\\')}]$'`
    : `"number" <> trim("number", char(${PADDING_CODE_POINTS.join(', ')}))`

/**
 * The MongoDB filter for the same. MongoDB's regular expressions do not read `\uXXXX`, so the
 * class holds the characters themselves; the pattern travels as UTF-8 text and is matched by
 * character.
 */
const PADDING_CHARACTERS = String.fromCodePoint(...PADDING_CODE_POINTS)
const MONGO_PADDED_NUMBER = { number: { $regex: `^[${PADDING_CHARACTERS}]|[${PADDING_CHARACTERS}]$` } }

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
  const result = await db.execute({
    drizzle: session ?? db.drizzle,
    raw: `SELECT "id", "number" FROM ${table} WHERE ${sqlNumberIsPadded(db.name)} ORDER BY "id"`,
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
