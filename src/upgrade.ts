import type { Payload } from 'payload'
import { defaults } from './plugin/config'
import { extractSlug } from './plugin/utils'
import { billing } from './refunds'

/** The part of a Mongoose model this file uses: the MongoDB driver's collection behind it. */
type MongoModel = {
  collection: {
    updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ modifiedCount: number }>
  }
}

/**
 * One-time cleanup after upgrading from 0.7.0 or older on MongoDB: removes the list of refund
 * ids those versions stored in `refunds` on every payment. The field is a join now, computed
 * from the refunds collection, and the stored list is never read or written again; MongoDB
 * keeps it only because it has no schema migration that would drop it. No refund is touched:
 * each refund document carries its own `payment`.
 *
 * Returns the number of documents the list was removed from: payments, plus the stored
 * versions of payments when the payments collection was extended with `versions`. Run it again
 * and it returns 0. On any other database it does nothing and returns 0, because there the
 * list lived in a table that the upgrade's schema migration drops.
 *
 * Only that one field is unset. The write goes to the MongoDB driver directly, so no hook
 * runs, `updatedAt` and `version` stay as they are, and no other field is rewritten. It runs
 * outside of any transaction of the caller, as one `updateMany` per collection.
 *
 * Instances still running 0.7.0 keep writing the list, so call this once they are gone.
 */
export async function removeStoredPaymentRefunds(payload: Payload): Promise<number> {
  const db = payload.db as unknown as {
    collections?: Record<string, MongoModel | undefined>
    name?: string
    versions?: Record<string, MongoModel | undefined>
  }
  if (db.name !== 'mongoose') {
    return 0
  }

  const paymentsSlug = extractSlug(billing(payload).collections?.payments, defaults.paymentsCollection)
  // A stored version keeps the document's fields under `version`
  const targets: [MongoModel | undefined, string][] = [
    [db.collections?.[paymentsSlug], 'refunds'],
    [db.versions?.[paymentsSlug], 'version.refunds'],
  ]

  let removed = 0
  for (const [model, path] of targets) {
    if (!model) {
      continue
    }
    const result = await model.collection.updateMany({ [path]: { $exists: true } }, { $unset: { [path]: '' } })
    removed += result.modifiedCount
  }
  return removed
}
