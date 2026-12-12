import { RETURN_TOKEN_PLACEHOLDER } from './returnToken'

/**
 * Returns a copy of `providerData` without the secrets a provider's response carries. The input
 * is not changed.
 *
 * `providerData` is a JSON field, and everyone who can read a payment can read it. A host that
 * hides the `returnToken` field with field access or a field rule would still hand out whatever
 * the JSON repeats, because neither can look inside JSON. Two things are taken out:
 *
 * - The payment's return token, in every string at any depth, is replaced by the
 *   `{returnToken}` placeholder. A response repeats what the provider was sent: Mollie's payment
 *   object has the `redirectUrl` it was created with, and a Stripe PaymentIntent that waits for
 *   a redirect has the `return_url` of the confirmation.
 * - For a payment whose `provider` is `stripe`, every `client_secret` is removed and every
 *   `next_action` is reduced to its `type`. A PaymentIntent's client secret lets whoever holds
 *   it, together with the account's publishable key, read and confirm that PaymentIntent in a
 *   browser. `next_action` holds the URLs for a redirect or a 3D Secure challenge, which carry
 *   credentials for that one step.
 *
 * The payments collection runs this on every create and update, so a provider of your own gets
 * it without calling it. Call it yourself for provider data you keep elsewhere, such as a log
 * line or a document in another collection, and to clean payments stored by an earlier version.
 *
 * Keys are never renamed, and values that are not strings, objects or arrays are kept as they
 * are.
 */
export function redactProviderData<T>(
  providerData: T,
  payment: { provider?: null | string; returnToken?: null | string },
): T {
  const token = payment.returnToken
  const isStripe = payment.provider === 'stripe'
  if (!token && !isStripe) {
    return providerData
  }
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return token && value.includes(token) ? value.split(token).join(RETURN_TOKEN_PLACEHOLDER) : value
    }
    if (Array.isArray(value)) {
      return value.map(redact)
    }
    // Objects are copied as plain objects, including the class instances an SDK may return,
    // since the result is stored as JSON anyway. One that serialises itself (a Date, a database
    // id) is kept as it is.
    if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON !== 'function') {
      const entries: [string, unknown][] = []
      for (const [key, entry] of Object.entries(value)) {
        if (isStripe && key === 'client_secret') {
          continue
        }
        if (isStripe && key === 'next_action' && entry !== null && typeof entry === 'object') {
          entries.push([key, { type: (entry as { type?: unknown }).type }])
          continue
        }
        entries.push([key, redact(entry)])
      }
      return Object.fromEntries(entries)
    }
    return value
  }
  return redact(providerData) as T
}
