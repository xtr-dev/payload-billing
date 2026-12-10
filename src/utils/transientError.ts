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
 * How long to wait before each new attempt after a transient transaction error, in
 * milliseconds. The transaction that won the conflict is a single document write and commits
 * within milliseconds; the later, longer waits cover a loaded server. After the last one the
 * error is given to the caller.
 */
export const TRANSIENT_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400]

export const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
