/**
 * True when a database error says "this transaction was aborted through no fault of its own;
 * run it again". MongoDB reports that with the `TransientTransactionError` label, most often
 * for a write conflict: two transactions wrote the same document or the same unique index key,
 * and the server aborted one of them instead of making it wait for the other. That includes two
 * inserts of one unique value while the first is not committed yet, where a database with row
 * locks would wait and then report a duplicate.
 *
 * Nothing of an aborted transaction is stored, so repeating the operation is safe. The SQL
 * adapters never produce this label.
 */
export function isTransientTransactionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const { errorLabels, hasErrorLabel } = error as {
    errorLabels?: unknown
    hasErrorLabel?: unknown
  }
  if (typeof hasErrorLabel === 'function') {
    return Boolean(hasErrorLabel.call(error, 'TransientTransactionError'))
  }
  return Array.isArray(errorLabels) && errorLabels.includes('TransientTransactionError')
}

/**
 * Postgres' error codes for a transaction it ended so that another one could go through:
 * `serialization_failure` (at `repeatable read` or `serializable`, a row this transaction
 * wanted to write, or data it had read, was changed by a transaction that committed after
 * this one started) and `deadlock_detected`.
 */
const POSTGRES_ENDED_TRANSACTION = ['40001', '40P01']

/**
 * True when Postgres ended the transaction of a statement for one of the reasons above.
 * Nothing of that transaction is stored, and the same work in a new transaction can succeed:
 * the new one sees what the other transaction committed. Drizzle wraps the driver's error
 * ("Failed query: ..."), so the code is looked for along the chain of causes.
 */
export function isSerializationFailure(error: unknown): boolean {
  for (let current = error, depth = 0; typeof current === 'object' && current !== null && depth < 5; depth += 1) {
    const { cause, code } = current as { cause?: unknown; code?: unknown }
    if (typeof code === 'string') {
      return POSTGRES_ENDED_TRANSACTION.includes(code)
    }
    current = cause
  }
  return false
}

/**
 * True when the database ended a transaction through no fault of the request, on MongoDB
 * (see {@link isTransientTransactionError}) or on Postgres (see {@link isSerializationFailure}),
 * so that running the same work again is safe and can succeed.
 */
export const isRetryableTransactionError = (error: unknown): boolean =>
  isTransientTransactionError(error) || isSerializationFailure(error)

/**
 * The answer to a REST request on a refund that the database ended because another request
 * wrote the same payment or refund at the same moment. Payload would answer it with a 500 and
 * "Something went wrong"; nothing of the request was stored, so sending it again is safe, and
 * a 503 says so. `undefined` for every other error, which leaves Payload's own answer as it is.
 */
export const refundConflictAnswer = (error: unknown): { response: { errors: { message: string }[] }; status: number } | undefined => {
  // An error the plugin raised on purpose already carries its own status and message.
  if (!isRetryableTransactionError(error) || typeof (error as { status?: unknown }).status === 'number') {
    return undefined
  }
  return {
    response: { errors: [{ message: 'Another request changed this payment or one of its refunds at the same moment. Try again.' }] },
    status: 503,
  }
}

/**
 * How long to wait before each new attempt after a transient transaction error, in
 * milliseconds. The transaction that won the conflict is a single document write and commits
 * within milliseconds; the later, longer waits cover a loaded server and a database that ends
 * more than one of the transactions that met. After the last one the error is given to the
 * caller.
 *
 * Ten attempts follow from a measurement on Postgres at `serializable`, where the database
 * also ends transactions that only read what another one wrote: with four server processes
 * refunding one payment at the same instant, six attempts (up to the first 400) left 1 to 3
 * calls of 160 with the database's error, in four runs of five; with ten, none of 480.
 */
export const TRANSIENT_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400, 400, 400, 400, 400]

export const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

/**
 * Waits before a new attempt after a transaction the database ended, for about `delay`
 * milliseconds: between half of it and one and a half times it, chosen at random, so that
 * requests which collided once do not all come back at the same moment.
 */
export const waitBeforeRetry = (delay: number) => wait(delay * (0.5 + Math.random()))

/**
 * The property the plugin sets on a refusal that means the same as a transient transaction
 * error: another request wrote the document first, nothing of this request is stored, and the
 * same request sent again will be judged by what is stored then.
 */
export const LOST_TO_ANOTHER_REQUEST = 'billingLostToAnotherRequest'

const lostToAnotherRequest = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as Record<string, unknown>)[LOST_TO_ANOTHER_REQUEST] === true

/**
 * Runs `run` again, after the waits of {@link TRANSIENT_RETRY_DELAYS_MS}, for as long as it
 * fails because the database ended its transaction for another one (see
 * {@link isRetryableTransactionError}), or with a refusal of the plugin's that means the same
 * (see {@link LOST_TO_ANOTHER_REQUEST}). Only for work that begins and ends its own
 * transaction inside `run` and reads what it needs there: each attempt then starts from what
 * the request that won the conflict has stored.
 */
export async function retryTransient<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      const delay = TRANSIENT_RETRY_DELAYS_MS[attempt]
      if (!(isRetryableTransactionError(error) || lostToAnotherRequest(error)) || delay === undefined) {
        throw error
      }
      await waitBeforeRetry(delay)
    }
  }
}

/**
 * The answer to a REST request on an invoice (or on `what`) that MongoDB ended because
 * another request wrote the same document at the same moment (see
 * `isTransientTransactionError`). Payload would answer it with a 500 and "Something went
 * wrong", which tells the caller nothing; nothing of the request was stored, so sending it
 * again is safe, and a 503 says so. `undefined` for every other error, which leaves Payload's
 * own answer as it is.
 */
export const writeConflictAnswer = (
  error: unknown,
  what = 'invoice',
): { response: { errors: { message: string }[] }; status: number } | undefined => {
  // An error the plugin raised on purpose already carries its own status and message.
  if (!isTransientTransactionError(error) || typeof (error as { status?: unknown }).status === 'number') {
    return undefined
  }
  return {
    response: { errors: [{ message: `Another request changed this ${what} at the same moment. Try again.` }] },
    status: 503,
  }
}
