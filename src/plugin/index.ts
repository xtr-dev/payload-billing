import { createInvoicesCollection, createPaymentsCollection, createRefundsCollection, createSequencesCollection } from '../collections/index'
import type { BillingPluginConfig } from './config'
import type { CollectionConfig, Config, Payload } from 'payload'
import { warnIfNoTransactions } from '@xtr-dev/payload-tx'
import { createSingleton } from './singleton'
import { defaults } from './config'
import { extractSlug } from './utils'
import { createPaymentExpiryTasks, createRefundTasks } from './jobs'
import type { PaymentProvider } from '../providers/types'
import { resolveInvoiceNumbering } from '../utils/invoiceNumber'
import { createContextLogger } from '../utils/logger'
import { warnAboutPendingUpgradeSteps } from '../upgrade'
import { warnIfSqliteDoesNotWait } from '../utils/sequence'

const singleton = createSingleton(Symbol.for('@xtr-dev/payload-billing'))

type BillingPlugin = {
  config: BillingPluginConfig
  providerConfig: {
    [key: string]: PaymentProvider
  }
}

export const useBillingPlugin = (payload: Payload) => singleton.get(payload) as BillingPlugin | undefined

const disableCollectionBehavior = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  access: {
    admin: () => false,
    create: () => false,
    delete: () => false,
    read: () => false,
    readVersions: () => false,
    unlock: () => false,
    update: () => false,
  },
  admin: {
    ...collection.admin,
    hidden: true,
  },
  endpoints: false,
  hooks: {},
})

export const billingPlugin = (pluginConfig: BillingPluginConfig = {}) => (config: Config): Config => {
  const billingCollections = [
    createPaymentsCollection(pluginConfig),
    createInvoicesCollection(pluginConfig),
    createRefundsCollection(pluginConfig),
    // Registered whatever `invoiceNumbers` says, so that changing that option never changes the
    // database schema.
    createSequencesCollection(pluginConfig),
  ]

  config.collections = [
    ...(config.collections || []),
    ...billingCollections.map(collection => pluginConfig.disabled
      ? disableCollectionBehavior(collection)
      : collection),
  ]

  // Registered even when disabled, like the collections, so the jobs schema stays put
  const tasks = [...createRefundTasks(pluginConfig), ...createPaymentExpiryTasks(pluginConfig)]
  if (tasks.length > 0) {
    config.jobs = {
      ...config.jobs,
      tasks: [...(config.jobs?.tasks || []), ...tasks],
    }
  }

  if (pluginConfig.disabled) {
    return config
  }

  (pluginConfig.providers || [])
    .filter(provider => provider?.onConfig)
    .forEach(provider => provider?.onConfig!(config, pluginConfig))

  const incomingOnInit = config.onInit
  config.onInit = async (payload) => {
    if (incomingOnInit) {
      await incomingOnInit(payload)
    }
    singleton.set(payload, {
      config: pluginConfig,
      providerConfig: (pluginConfig.providers || []).filter(Boolean).reduce(
        (record, provider) => {
          record[provider!.key] = provider as PaymentProvider
          return record
        },
        {} as Record<string, PaymentProvider>
      )
    } satisfies BillingPlugin)
    // The plugin keeps payments, refunds and invoices in step by writing several documents in
    // one request, which is only all-or-nothing on a database with transactions. Payload's
    // adapters run without them silently (SQLite by default, MongoDB without a replica set), so
    // the host is told once at startup. A check that fails says nothing about the database and
    // must not keep the application from starting.
    try {
      await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-billing' })
    } catch (error) {
      createContextLogger(payload, 'Init').debug(
        `Could not check whether the database has transactions: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    // Invoice numbers from a counter rely on every answered write being in the database.
    // Like the check above, this one must not keep the application from starting.
    try {
      if (resolveInvoiceNumbering(pluginConfig.invoiceNumbers)) {
        warnIfSqliteDoesNotWait(payload)
      }
    } catch (error) {
      createContextLogger(payload, 'Init').debug(
        `Could not check the SQLite adapter's busyTimeout: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    // Drafts in versions of invoices are not supported; said once at start, see the text.
    const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
    const invoiceVersions = payload.collections?.[invoicesSlug as keyof typeof payload.collections]?.config?.versions
    if (invoiceVersions && typeof invoiceVersions === 'object' && invoiceVersions.drafts) {
      payload.logger.warn(
        `[@xtr-dev/payload-billing] The "${invoicesSlug}" collection has versions.drafts enabled. That is not supported: ` +
          'an invoice has its own draft status, a draft version can hold another number, date and status than the ' +
          'invoice itself, and updates then write back every field they read (a payment that arrives while an ' +
          'invoice is being saved can be undone). Use versions without drafts, or none.',
      )
    }
    // One-off data changes this version asks for after an upgrade are only announced here;
    // the host runs them (see `UpgradeStep`).
    await warnAboutPendingUpgradeSteps(payload)
    await Promise.all((pluginConfig.providers || [])
      .filter(provider => provider?.onInit)
      .map(provider => provider?.onInit!(payload)))
  }

  return config
}