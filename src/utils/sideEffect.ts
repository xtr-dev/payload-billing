import type { PayloadRequest } from 'payload'

/**
 * Runs work a collection hook does next to the document being saved (updating a related
 * document, calling a host callback) and decides what a failure of that work means for the
 * request.
 *
 * The work is given the hook's `req`, so on a database with transactions it is part of the
 * request's transaction. When a Local API call made with that `req` fails, Payload rolls the
 * transaction back and removes it from `req` before the error reaches the hook. From then on
 * the document being saved is gone too: logging the error and carrying on would hand the caller
 * a document that was never stored, and let later writes of the same request run outside any
 * transaction. So when the request's transaction ended while the work ran, the error is thrown
 * again and the request fails as a whole.
 *
 * When the transaction is still open (the work failed without touching the database, such as a
 * host callback that could not send an email), or the adapter runs without transactions (SQLite
 * by default, MongoDB without a replica set), the saved document is intact. A side effect is not
 * worth failing the request for then, so the error goes to `onIgnoredError` to be logged.
 */
export async function runHookSideEffect(
  req: Pick<PayloadRequest, 'transactionID'>,
  effect: () => Promise<void> | void,
  onIgnoredError: (error: unknown) => void,
): Promise<void> {
  // Only a string or number identifies a transaction. On an adapter without transactions
  // Payload leaves a promise that resolved to null here, which is not one.
  const transactionBefore = req.transactionID
  const hadTransaction = typeof transactionBefore === 'string' || typeof transactionBefore === 'number'
  try {
    await effect()
  } catch (error) {
    const transactionRolledBack = hadTransaction && req.transactionID !== transactionBefore
    if (transactionRolledBack) {
      throw error
    }
    onIgnoredError(error)
  }
}
