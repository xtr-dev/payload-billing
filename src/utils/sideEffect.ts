import type { CollectionSlug, PayloadRequest } from 'payload'

import { getTransactionID } from '@xtr-dev/payload-tx'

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
 * host callback that could not send an email), or the request never was in one (SQLite by
 * default, MongoDB without a replica set), the saved document is intact. A side effect is not
 * worth failing the request for then, so the error goes to `onIgnoredError` to be logged.
 *
 * Whether the request is in a transaction is asked of the database adapter, before and after
 * the work. `req.transactionID` alone does not tell: without a transaction Payload leaves
 * placeholders there (a promise of null, an empty object once the request has populated a
 * relationship), and after a failure outside the Local API it can still hold the id of a
 * transaction the database has already ended.
 */
export async function runHookSideEffect(
  req: Pick<PayloadRequest, 'payload' | 'transactionID'>,
  effect: () => Promise<void> | void,
  onIgnoredError: (error: unknown) => void,
): Promise<void> {
  const transactionBefore = await getTransactionID(req.payload, req)
  try {
    await effect()
  } catch (error) {
    const transactionEnded =
      transactionBefore !== undefined && (await getTransactionID(req.payload, req)) !== transactionBefore
    if (transactionEnded) {
      throw error
    }
    onIgnoredError(error)
  }
}

/**
 * Loads the document a hook's side effect is about to change, or returns null when it does not
 * exist (deleted since the relationship was stored, on a database that keeps the dangling id,
 * or never there).
 *
 * A side effect asks this first instead of letting its update find out: an update of a missing
 * document throws NotFound, and Payload ends the request's transaction before that error can be
 * caught, which takes the document being saved down with it (see {@link runHookSideEffect}). A
 * read that finds nothing leaves the transaction open. With nothing to keep in step, the side
 * effect is skipped with a warning and the triggering write goes through; a payment that a
 * provider reports as paid must not be refused because its invoice was deleted.
 *
 * Any other failure (the read itself failing, the update being rejected) is not handled here
 * and follows the rule of `runHookSideEffect`.
 */
export async function findSideEffectTarget<T>(
  req: PayloadRequest,
  collection: CollectionSlug,
  id: number | string,
): Promise<null | T> {
  const doc = await req.payload.findByID({
    id,
    collection,
    depth: 0,
    // Returns null for a missing document instead of throwing
    disableErrors: true,
    req,
  })
  return (doc ?? null) as null | T
}
