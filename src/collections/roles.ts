import type { CollectionConfig, CollectionSlug, Payload } from 'payload'

/** What a collection of the plugin holds. */
export type BillingCollectionRole = 'invoices' | 'payments' | 'refunds' | 'sequences' | 'upgradeSteps'

/** The key in a collection's `custom` object under which the plugin notes the role. */
const ROLE_KEY = '@xtr-dev/payload-billing/role'

/**
 * Notes on a collection config which of the plugin's collections it is. The note is put on
 * after the host's `extend` function has run, so it is there whatever that function returns.
 * Payload keeps `custom` on the server; it is not part of the config sent to the admin panel.
 */
export const withRole = (collection: CollectionConfig, role: BillingCollectionRole): CollectionConfig => ({
  ...collection,
  custom: { ...collection.custom, [ROLE_KEY]: role },
})

/**
 * The slug of one of the plugin's collections, read from the Payload config.
 *
 * The plugin's functions normally take the slugs from the plugin's own options, which the
 * plugin registers when Payload runs `onInit`. `payload migrate` starts Payload without
 * `onInit`, so code that has to work inside a migration file (the upgrade steps) cannot rely
 * on that and asks the config instead. Throws when the config has no such collection, which
 * means `billingPlugin` is not among its plugins.
 */
export const collectionSlugByRole = (payload: Payload, role: BillingCollectionRole): CollectionSlug => {
  const collection = payload.config.collections.find((candidate) => candidate.custom?.[ROLE_KEY] === role)
  if (!collection) {
    throw new Error(`The Payload config has no billing ${role} collection. Make sure billingPlugin is among its plugins.`)
  }
  return collection.slug
}
