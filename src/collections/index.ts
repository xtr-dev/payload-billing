import type { CollectionConfig } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'

import { defaults } from '../plugin/config'
import { createUpgradeStepsCollection as upgradeSteps } from '../upgradeSteps/index'

import { createInvoicesCollection as invoices } from './invoices'
import { createPaymentsCollection as payments } from './payments'
import { createRefundsCollection as refunds } from './refunds'
import { withRole } from './roles'
import { createSequencesCollection as sequences } from './sequences'

// Each collection is handed to Payload with a note of what it is, so that it can be found in
// the config again without the plugin's options (see `collectionSlugByRole`).
export const createInvoicesCollection = (pluginConfig: BillingPluginConfig): CollectionConfig =>
  withRole(invoices(pluginConfig), 'invoices')
export const createPaymentsCollection = (pluginConfig: BillingPluginConfig): CollectionConfig =>
  withRole(payments(pluginConfig), 'payments')
export const createRefundsCollection = (pluginConfig: BillingPluginConfig): CollectionConfig =>
  withRole(refunds(pluginConfig), 'refunds')
export const createSequencesCollection = (pluginConfig: BillingPluginConfig): CollectionConfig =>
  withRole(sequences(pluginConfig), 'sequences')
/**
 * The collection that records the runs of the upgrade steps, see `src/upgradeSteps`. Hidden
 * and closed to the API; only the plugin writes it.
 */
export const createUpgradeStepsCollection = (pluginConfig: BillingPluginConfig): CollectionConfig =>
  withRole(upgradeSteps({ group: 'Billing', slug: pluginConfig.collections?.upgradeSteps ?? defaults.upgradeStepsCollection }), 'upgradeSteps')
