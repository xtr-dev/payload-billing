import type { CollectionSlug, Config, Payload, SanitizedConfig } from 'payload'

/** The key under `config.custom` where billing records its collections. */
const CUSTOM_KEY = '@xtr-dev/payload-billing'

/** The slugs billing registered its collections under, and whether it is disabled. */
export interface BillingCollections {
  /** `true` when `billingPlugin({ disabled: true })` registered the collections without their behaviour. */
  disabled: boolean
  invoices: CollectionSlug
  payments: CollectionSlug
  refunds: CollectionSlug
}

/** Stores what {@link getBillingCollections} reads. Called by `billingPlugin`. */
export const recordBillingCollections = (config: Config, collections: BillingCollections): void => {
  config.custom = { ...config.custom, [CUSTOM_KEY]: collections }
}

/**
 * The collection slugs billing registered, for code that works with billing's collections
 * without knowing how the host named them. Pass the config, in a plugin that comes after
 * `billingPlugin` in `plugins`, or the running `payload`. Returns `null` when billing is not
 * in the config, or not yet: a plugin listed before `billingPlugin` sees `null`.
 */
export const getBillingCollections = (source: Config | Payload | SanitizedConfig): BillingCollections | null => {
  const config = 'config' in source && 'db' in source ? source.config : source
  const recorded: unknown = (config as Config).custom?.[CUSTOM_KEY]
  return typeof recorded === 'object' && recorded !== null ? { ...(recorded as BillingCollections) } : null
}
