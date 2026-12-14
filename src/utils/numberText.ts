import type { CollectionBeforeOperationHook } from 'payload'

import { refusal } from './refusal'

/**
 * The only text that is taken for a number: digits, optionally with a minus sign in front and
 * a decimal part (`"12"`, `"-3"`, `"9.975"`, `"0012"`). No spaces, no thousands separator, no
 * decimal comma, no exponent, no `0x`, no plus sign.
 */
const PLAIN_DECIMAL = /^-?\d+(?:\.\d+)?$/

/**
 * Refuses (HTTP 400, naming the field) text in a number field that is not a plain decimal
 * number, before Payload reads it.
 *
 * Payload turns text in a number field into a number with `parseFloat`, which reads as far as
 * it understands and drops the rest: `"1,000"` becomes 1, `"12,5"` and `"12abc"` become 12,
 * `"0x10"` becomes 0. The collection hooks run after that and only see the number, so an
 * amount typed with a thousands separator would be stored as a hundredth or a thousandth of
 * what was meant, with a success status. This check therefore has to look at the data as the
 * caller sent it, which only a `beforeOperation` hook gets.
 *
 * `data` is the raw input of a create or update and can be anything. `paths` are the number
 * fields to look at, as dot paths in which `*` stands for every row of an array
 * (`items.*.unitAmount`). Only text is judged here: an empty string stays what it is for
 * Payload, an empty field, and values of other types are left to the checks of the hooks.
 * Text that passes is the number `parseFloat` and `Number` both read from it, and still has to
 * meet the rules for that number (whole cents, a rate of at most four decimals).
 */
export const refuseNumberText = (data: unknown, paths: readonly string[]): void => {
  const visit = (value: unknown, segments: string[], trail: string[]): void => {
    if (segments.length === 0) {
      if (typeof value === 'string' && value !== '' && !PLAIN_DECIMAL.test(value)) {
        const path = trail.join('.')
        // The text is the caller's own input; it is cut short so that a long value does not
        // fill the answer and the log.
        const shown = JSON.stringify(value.length > 20 ? `${value.slice(0, 20)}…` : value)
        throw refusal(
          `${path} must be a number. The text ${shown} is not taken for one: only digits, with an optional minus sign in front and an optional decimal part, such as "12" or "9.975"`,
          { path },
        )
      }
      return
    }
    const [head, ...rest] = segments
    if (head === '*') {
      if (Array.isArray(value)) {
        value.forEach((row, index) => visit(row, rest, [...trail, String(index)]))
      }
      return
    }
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      visit((value as Record<string, unknown>)[head], rest, [...trail, head])
    }
  }
  for (const path of paths) {
    visit(data, path.split('.'), [])
  }
}

/**
 * A collection `beforeOperation` hook that runs {@link refuseNumberText} on the data of every
 * create and update: by id, in bulk, through REST, GraphQL and the Local API alike.
 */
export const refuseNumberTextHook =
  (paths: readonly string[]): CollectionBeforeOperationHook =>
  ({ args, operation }) => {
    if (operation === 'create' || operation === 'update') {
      refuseNumberText((args as { data?: unknown }).data, paths)
    }
    return args
  }
