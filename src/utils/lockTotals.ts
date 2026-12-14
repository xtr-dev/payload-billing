/**
 * Locking the figures of an invoice once it is issued or paid (`invoices.lockTotals`).
 *
 * An issued invoice is a document someone else has: the customer received it, and the
 * bookkeeping refers to it by its number and total. Accounting rules in most countries expect
 * a mistake on it to be corrected by a credit note or a new invoice, not by changing the
 * original. With the option on, the plugin refuses such a change from callers of the API.
 */

/** From which state on an invoice is locked; `false` for never. */
export type LockTotals = 'issued' | 'paid' | false

/**
 * Reads the `invoices.lockTotals` option. Throws on a value that is none of the three, so that
 * a typing error stops Payload at startup instead of leaving invoices unlocked without notice.
 */
export const resolveLockTotals = (option: unknown): LockTotals => {
  if (option === undefined || option === false) {
    return false
  }
  if (option === 'issued' || option === 'paid') {
    return option
  }
  throw new Error(`invoices.lockTotals: expected 'issued', 'paid' or false, got ${JSON.stringify(option)}`)
}

/**
 * Whether an invoice with this stored status is locked. `'issued'` locks every status but
 * `draft`. `'paid'` locks `paid` only: an invoice that is `open`, `void` or `uncollectible`
 * was never paid, or no longer counts as paid.
 */
export const isLockedStatus = (status: unknown, lock: LockTotals): boolean => {
  if (!lock || typeof status !== 'string') {
    return false
  }
  return lock === 'issued' ? status !== 'draft' : status === 'paid'
}

/**
 * The fields a locked invoice keeps: its lines and everything the totals are calculated from,
 * the totals themselves, who it is addressed to, and its number.
 */
const LOCKED_FIELDS = [
  'number',
  'currency',
  'items',
  'pricesIncludeTax',
  'discountAmount',
  'taxAmount',
  'taxOverridden',
  'taxBreakdown',
  'subtotal',
  'amount',
  'customer',
  'customerInfo',
  'billingAddress',
] as const

/**
 * A value in a form in which "the same content" compares equal:
 *
 * - an empty field is `null`, whether it was stored as `null`, left out, or sent as `''`
 *   (the admin panel sends empty text fields that way);
 * - a figure that 0.16.0 stored as "not a number" is 0, which is what the plugin calculates
 *   with and writes back on the next save;
 * - the `id` of an array row is left out: a caller that sends the same lines without their
 *   ids has not changed them, although Payload gives the rows new ids;
 * - a relationship is the id of the related document as text, whether it was read as an id
 *   or as the document.
 */
const comparable = (value: unknown, isRelation = false): unknown => {
  if (value === undefined || value === null || value === '') {
    return null
  }
  if (typeof value === 'number') {
    return Number.isNaN(value) ? 0 : value
  }
  if (isRelation) {
    const id = typeof value === 'object' ? (value as { id?: unknown }).id : value
    return id === undefined || id === null ? null : String(id as number | string)
  }
  if (Array.isArray(value)) {
    // A list without entries and no list are the same content.
    return value.length > 0 ? value.map((entry) => comparable(entry)) : null
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      const entry = comparable((value as Record<string, unknown>)[key])
      if (key !== 'id' && entry !== null) {
        result[key] = entry
      }
    }
    return Object.keys(result).length > 0 ? result : null
  }
  return value
}

/**
 * The money figures among the locked fields. An empty one counts as 0: 0.16.0 stored `null`
 * for a `taxAmount` or `discountAmount` it was sent as `null`, the plugin calculates with 0 for
 * it and writes 0 on the next save. Without this, every save of such an invoice (a note, a
 * status) would look like a change of the figure and be refused.
 */
const FIGURES = new Set(['amount', 'discountAmount', 'subtotal', 'taxAmount'])

/** Whether a locked field has the same content in the stored invoice and in the update. */
const sameContent = (field: string, stored: unknown, next: unknown): boolean => {
  const normal = (value: unknown) => {
    const result = comparable(value, field === 'customer')
    if (result === null && FIGURES.has(field)) {
      return 0
    }
    // An unticked checkbox is stored as `false` or not at all.
    return (field === 'pricesIncludeTax' || field === 'taxOverridden') && result === null ? false : result
  }
  return JSON.stringify(normal(stored)) === JSON.stringify(normal(next))
}

/**
 * Returns the first locked field whose content differs between the stored invoice and the
 * invoice as an update would store it, or `null` when the update leaves all of them alone.
 * `next` is the whole document after the plugin's own calculations, so a field the request
 * did not send carries its stored value and compares equal.
 */
export const changedLockedField = (stored: Record<string, unknown>, next: Record<string, unknown>): null | string => {
  for (const field of LOCKED_FIELDS) {
    if (!sameContent(field, stored[field], next[field])) {
      return field
    }
  }
  return null
}
