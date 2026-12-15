import { APIError } from 'payload'

interface RefusalOptions {
  /**
   * The field the caller has to change, as a dot path (`amount`, `customerInfo.email`). The
   * admin panel marks that field with the message. Leave it out when no single field is at fault.
   */
  path?: string
  /** HTTP status of the answer. 400 unless the request is well-formed but not allowed (403). */
  status?: number
}

/**
 * The error for a request the plugin turns down on purpose: an amount that is not in cents, a
 * refund of a payment that was never paid, a discount larger than the invoice.
 *
 * A plain `Error` thrown from a collection hook reaches REST, GraphQL and the admin panel as
 * HTTP 500 with Payload's "Something went wrong.", because Payload cannot know that the message
 * is safe to show. The person who sent the request then has to ask for the server log to learn
 * that the amount was too high. An `APIError` with a 4xx status is passed on with its message.
 *
 * `APIError` and not `ValidationError`, also when one field is at fault: a `ValidationError`
 * builds its own message ("The following field is invalid: amount") and moves the reason into
 * its data, so code that reads `error.message` (a host's `catch`, a test's `toThrow`) would
 * stop seeing the sentence these refusals have always had. The field is named in `data.errors`
 * instead, in the shape Payload uses for validation errors, which is what the admin panel reads
 * to show a message at a field.
 *
 * Keep a colon out of a message when you can. The admin panel shows the message of a failed
 * save in a toast, and Payload reads that text as its own "The following fields are invalid:
 * a, b": what follows the first colon is cut at every comma and shown as a list under the
 * words in front of it, with the number of pieces ("… through the API (2):"). A sentence with
 * a colon and a comma comes out as a heading and fragments.
 *
 * Not for failures the caller cannot fix (a provider that is not configured correctly, a host
 * callback that throws): those stay plain errors, are logged, and answer 500.
 */
export function refusal(message: string, { path, status = 400 }: RefusalOptions = {}): APIError {
  return new APIError(message, status, path ? { errors: [{ message, path }] } : null)
}
