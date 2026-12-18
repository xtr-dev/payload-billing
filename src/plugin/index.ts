import { isAdminCollectionUser, refuseApiWrites } from '../collections/access'
import {
  createInvoicesCollection,
  createPaymentsCollection,
  createRefundsCollection,
  createSequencesCollection,
  createUpgradeStepsCollection,
} from '../collections/index'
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
import { UPGRADE_STEPS_ENDPOINT_PATH, UPGRADE_STEPS_VIEW_PATH, upgradeSteps } from '../upgrade'
import type { UpgradeStepsAccess } from '../upgradeSteps/endpoints'
import { createUpgradeStepsEndpoints } from '../upgradeSteps/endpoints'
import { warnIfSqliteDoesNotWait } from '../utils/sequence'
import { recordBillingCollections } from './billingCollections'

const singleton = createSingleton(Symbol.for('@xtr-dev/payload-billing'))

type BillingPlugin = {
  config: BillingPluginConfig
  providerConfig: {
    [key: string]: PaymentProvider
  }
}

export const useBillingPlugin = (payload: Payload) => singleton.get(payload) as BillingPlugin | undefined

/**
 * The default of `upgradeSteps.access`: nobody. A run of an upgrade step changes stored
 * billing data, and the plugin cannot tell a host's staff from customers who signed up in the
 * same collection, so it lets no user run one until the host names who may.
 */
const nobodyRunsUpgradeSteps: UpgradeStepsAccess = () => false

/**
 * Who may see and run upgrade steps on this Payload instance: the host's function, or the
 * default. Read from the plugin as it registered itself at start, so that the admin view,
 * which Payload loads on its own, asks the same function as the endpoints.
 */
export const upgradeStepsAccess = (payload: Payload): { access: UpgradeStepsAccess; setByHost: boolean } => {
  const access = (singleton.get(payload) as BillingPlugin | undefined)?.config.upgradeSteps?.access
  return { access: access ?? nobodyRunsUpgradeSteps, setByHost: access !== undefined }
}

/** The entry point the admin view's components are exported from, as the import map names it. */
const ADMIN_COMPONENTS = '@xtr-dev/payload-billing/rsc'

/**
 * Adds the page that lists the upgrade steps, and the dashboard notice that points to it, to
 * the admin panel. Payload finds the components through the host's import map.
 */
const addUpgradeStepsView = (config: Config): void => {
  const components = config.admin?.components
  config.admin = {
    ...config.admin,
    components: {
      ...components,
      beforeDashboard: [...(components?.beforeDashboard ?? []), `${ADMIN_COMPONENTS}#UpgradeStepsBanner`],
      views: {
        ...components?.views,
        billingUpgradeSteps: { Component: `${ADMIN_COMPONENTS}#UpgradeStepsView`, path: UPGRADE_STEPS_VIEW_PATH },
      },
    },
  }
}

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

/**
 * Says once at start that payments, invoices and refunds cannot be written through the API,
 * when that is so for every write on all three: `create`, `update` and `delete` still have the
 * plugin's default on each of them.
 *
 * Refusing those writes is the default and is not a fault, so this is an `info` line and not a
 * warning. It is there for the person who finds the three collections read-only in the admin
 * panel, or gets a 403 from REST, and looks in the log for the reason. A host that named who
 * may make even one of the nine writes has found the option, and gets no line.
 *
 * The line also says where `read` still has its default, which lets every user of the admin
 * collection read: a host that set `read` is not told that it set nothing.
 *
 * The collections are read as Payload holds them, after `extend`, so access set there counts.
 * A default is recognised by the function being the plugin's own. Another plugin that wraps
 * the access functions of these collections therefore silences the line, also when its wrapper
 * still refuses every write.
 */
const sayThatApiWritesAreOff = (payload: Payload, pluginConfig: BillingPluginConfig): void => {
  const slugs = [
    extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection),
    extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection),
    extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection),
  ]
  const accessOf = (slug: string) => payload.collections?.[slug as keyof typeof payload.collections]?.config?.access
  const allOff = slugs.every((slug) => {
    const access = accessOf(slug)
    return !!access && access.create === refuseApiWrites && access.update === refuseApiWrites && access.delete === refuseApiWrites
  })
  if (!allOff) {
    return
  }
  const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(', ')
  const defaultRead = slugs.filter((slug) => accessOf(slug)?.read === isAdminCollectionUser)
  const adminUsers = payload.config?.admin?.user
  const whoReads = adminUsers ? `every user of the "${adminUsers}" collection` : 'every user of the admin collection'
  const read =
    defaultRead.length === slugs.length
      ? `read has its default as well, which allows ${whoReads}.`
      : defaultRead.length === 0
        ? 'read is set by your config.'
        : `read has its default on ${quoted(defaultRead)}, which allows ${whoReads}, and is set by your config on the rest.`
  createContextLogger(payload, 'Init').info(
    `The ${quoted(slugs)} collections refuse create, update and delete through REST, GraphQL and the admin panel: ` +
      `these operations have the plugin's default, which allows nobody. ${read} ` +
      'Say who may with collections.<name>.access of the plugin. ' +
      "Provider webhooks, the plugin's own functions and your Local API code are not affected. " +
      'See "Set `access`: who may read and write" in the README.',
  )
}

export const billingPlugin = (pluginConfig: BillingPluginConfig = {}) => (config: Config): Config => {
  const billingCollections = [
    createPaymentsCollection(pluginConfig),
    createInvoicesCollection(pluginConfig),
    createRefundsCollection(pluginConfig),
    // Registered whatever `invoiceNumbers` says, so that changing that option never changes the
    // database schema.
    createSequencesCollection(pluginConfig),
    // Registered in every configuration as well: the record of the upgrade steps.
    createUpgradeStepsCollection(pluginConfig),
  ]

  recordBillingCollections(config, {
    disabled: pluginConfig.disabled === true,
    invoices: extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection),
    payments: extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection),
    refunds: extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection),
  })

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

  // The endpoints are there in every configuration and refuse everybody until the host says
  // who may use them. The view is only added for a host that did, or that asks for it.
  config.endpoints = [
    ...(config.endpoints || []),
    ...createUpgradeStepsEndpoints({
      access: pluginConfig.upgradeSteps?.access ?? nobodyRunsUpgradeSteps,
      path: UPGRADE_STEPS_ENDPOINT_PATH,
      upgradeSteps,
    }),
  ]
  if (pluginConfig.upgradeSteps?.adminView ?? pluginConfig.upgradeSteps?.access !== undefined) {
    addUpgradeStepsView(config)
  }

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
    try {
      sayThatApiWritesAreOff(payload, pluginConfig)
    } catch (error) {
      createContextLogger(payload, 'Init').debug(
        `Could not check the access of the billing collections: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    // One-off data changes this version asks for after an upgrade are only announced here;
    // the host runs them (see `src/upgradeSteps`). A new installation notes the steps that it
    // can never need. None of this can fail the start.
    await upgradeSteps.noteFreshInstall(payload)
    // Where the host turned automatic running on, the steps it takes charge of are reported
    // by that run and left out of the lines about pending steps.
    const runByItself = pluginConfig.upgradeSteps?.autoRun ? await upgradeSteps.autoRun(payload) : undefined
    await upgradeSteps.warnAboutPending(payload, { except: runByItself })
    await Promise.all((pluginConfig.providers || [])
      .filter(provider => provider?.onInit)
      .map(provider => provider?.onInit!(payload)))
  }

  return config
}