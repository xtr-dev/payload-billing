import { refusal } from './refusal'
import { MAX_AMOUNT } from './tax'

/**
 * Whether `value` is a figure the plugin stores for money or a quantity: a whole number from
 * `min` up to {@link MAX_AMOUNT}. A fraction, `NaN`, a string or an object is not, and neither
 * is a number so large that JavaScript no longer holds it exactly.
 */
const isWholeAmount = (value: unknown, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min

/**
 * `value` when it passes {@link isWholeAmount}, and otherwise a refusal (HTTP 400) that names
 * the field. `path` is the field's dot path (`discountAmount`, `items.0.quantity`); it is used
 * in the message too, so the sentence says which figure is meant when read without the field.
 *
 * The collection hooks call this before any arithmetic and before anything is written. Payload's
 * own number validation cannot do it: it accepts fractions and `NaN` (a string such as `'abc'`
 * in a number field reaches the hooks as `NaN`), and it runs after the hooks have calculated.
 */
export const requireWholeAmount = (value: unknown, path: string, min = 0): number => {
  if (!isWholeAmount(value, min)) {
    throw refusal(`${path} must be a whole number from ${min} to ${MAX_AMOUNT}`, { path })
  }
  return value
}
