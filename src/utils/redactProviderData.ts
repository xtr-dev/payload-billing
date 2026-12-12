import { RETURN_TOKEN_PLACEHOLDER } from './returnToken'

/**
 * Returns a copy of `providerData` in which every occurrence of the payment's return token is
 * replaced by the `{returnToken}` placeholder. The input is not changed.
 *
 * A provider's response repeats what it was sent: Mollie's payment object has the `redirectUrl`
 * it was created with, and a Stripe PaymentIntent that waits for a redirect has the `return_url`
 * of the confirmation in `next_action`. When that URL was built from `{returnToken}`, storing the
 * response stores the token a second time, inside a JSON field. A host that hides the
 * `returnToken` field with field access or a field rule would still hand the token out with
 * `providerData`, because neither can look inside JSON.
 *
 * The payments collection runs this on every create and update, so a provider of your own gets
 * it without calling it. Call it yourself for provider data you keep elsewhere, such as a log
 * line or a document in another collection.
 *
 * Strings are searched at any depth, in objects and arrays. Keys are left alone. A payment
 * without a token (one stored before the field existed) gets its data back unchanged.
 */
export function redactProviderData<T>(providerData: T, payment: { returnToken?: null | string }): T {
  const token = payment.returnToken
  if (!token) {
    return providerData
  }
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.includes(token) ? value.split(token).join(RETURN_TOKEN_PLACEHOLDER) : value
    }
    if (Array.isArray(value)) {
      return value.map(redact)
    }
    // Objects are copied as plain objects, including the class instances an SDK may return,
    // since the result is stored as JSON anyway. One that serialises itself (a Date, a database
    // id) is kept as it is.
    if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON !== 'function') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]))
    }
    return value
  }
  return redact(providerData) as T
}
