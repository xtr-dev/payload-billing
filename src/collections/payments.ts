import type {
  CollectionAfterChangeHook,
  CollectionBeforeChangeHook,
  CollectionConfig,
  Field,
  FieldHook,
  Option,
} from 'payload'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { extractSlug } from '../plugin/utils'
import type { Invoice } from '../plugin/types/invoices'
import type { Payment } from '../plugin/types/payments'
import {
  forgetStartedPayment,
  reportStartedPaymentOnError,
  resolvePaymentProvider,
  validateNewPayment,
  watchForUnstoredPayment,
} from './hooks'
import { validateStatus } from './statusField'
import { isValidCurrencyCode } from '../providers/currency'
import { createContextLogger } from '../utils/logger'
import { settleInvoice } from '../utils/invoiceSettlement'
import { refusal } from '../utils/refusal'
import { fillReturnToken, generateReturnToken } from '../utils/returnToken'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'

/**
 * Field hook of the `refunds` join: takes a stored value out of the document being read.
 *
 * A join has nothing stored, but MongoDB keeps what an older schema wrote: up to 0.7.0 `refunds`
 * was a stored list of refund ids, and payment documents from then still hold that array.
 * Payload puts the join's result over it on a read that runs the join. Where no join runs (the
 * document an update or delete returns, a read with `joins: false`, GraphQL, which resolves the
 * join per field) the array reached Payload's relationship population, which expects a join
 * result (`{ docs }`) and threw `Cannot set properties of undefined (setting '0')`, so such a
 * payment could not be updated or deleted any more. A join result is never an array, so an
 * array here can only be that stored list; without it the field is absent, as on any payment.
 *
 * Only the document in memory changes: the stored array stays in the database until
 * `removeStoredPaymentRefunds` is run.
 */
const dropStoredRefundList: FieldHook = ({ field, siblingData, value }) => {
  if (Array.isArray(value) && field.name && siblingData) {
    delete siblingData[field.name]
  }
  return undefined
}

/**
 * Removes repeated values from the options of the `provider` select, keeping the last one.
 *
 * Before the plugin listed custom provider keys itself, a host had to append its key to the
 * field's options in `collections.payments.extend`. Such a config now holds the key twice: once
 * from the plugin and once from the host. A select with a repeated value cannot become a
 * Postgres enum type, so the host's server would fail to start after an upgrade. The host's
 * entry comes last and is the one kept, so a label the host chose stays.
 */
const withUniqueProviderOptions = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  fields: collection.fields.map((field) => {
    if (field.type !== 'select' || field.name !== 'provider') {
      return field
    }
    const valueOf = (option: Option) => (typeof option === 'string' ? option : option.value)
    const values = field.options.map(valueOf)
    return {
      ...field,
      options: field.options.filter((option, index) => values.lastIndexOf(valueOf(option)) === index),
    }
  }),
})

export function createPaymentsCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  // Get slugs for relationships - these need to be determined before building fields
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)

  // The built-in providers are always options, also when they are not configured: on Postgres
  // the options are an enum type, and an option that came and went with the config would be a
  // schema change each time. A provider the host registered under a key of its own is added,
  // because a select only stores a value that is one of its options: without this a payment for
  // such a provider failed validation.
  const providerOptions: Option[] = [
    { label: 'Stripe', value: 'stripe' },
    { label: 'Mollie', value: 'mollie' },
    { label: 'Test', value: 'test' },
  ]
  for (const provider of pluginConfig.providers ?? []) {
    if (provider && !providerOptions.some((option) => typeof option === 'object' && option.value === provider.key)) {
      providerOptions.push({ label: provider.label ?? provider.key, value: provider.key })
    }
  }

  const fields: Field[] = [
    {
      name: 'provider',
      type: 'select',
      admin: {
        position: 'sidebar',
      },
      options: providerOptions,
      required: true,
    },
    {
      name: 'providerId',
      type: 'text',
      admin: {
        description: 'The payment ID from the payment provider',
      },
      label: 'Provider Payment ID',
      unique: true,
      index: true, // Ensure this field is indexed for webhook lookups
    },
    {
      name: 'status',
      type: 'select',
      admin: {
        position: 'sidebar',
      },
      options: [
        { label: 'Pending', value: 'pending' },
        { label: 'Processing', value: 'processing' },
        { label: 'Succeeded', value: 'succeeded' },
        { label: 'Failed', value: 'failed' },
        { label: 'Canceled', value: 'canceled' },
        { label: 'Refunded', value: 'refunded' },
        { label: 'Partially Refunded', value: 'partially_refunded' },
      ],
      defaultValue: 'pending',
      // Not `required: true`, so that the host's generated types do not demand `status` on
      // create; the validator still refuses a document without one (see validateStatus).
      validate: validateStatus,
    },
    {
      name: 'amount',
      type: 'number',
      admin: {
        description: 'Amount in cents (e.g., 2000 = $20.00)',
      },
      min: 1,
      required: true,
    },
    {
      name: 'currency',
      type: 'text',
      admin: {
        description: 'ISO 4217 currency code (e.g., USD, EUR)',
      },
      maxLength: 3,
      required: true,
    },
    {
      name: 'description',
      type: 'text',
      admin: {
        description: 'Payment description',
      },
    },
    {
      name: 'checkoutUrl',
      type: 'text',
      admin: {
        description: 'Checkout URL where user can complete payment (if applicable)',
        readOnly: true,
      },
    },
    {
      name: 'redirectUrl',
      type: 'text',
      admin: {
        description:
          'URL to redirect user after payment completion. {returnToken} is replaced with this payment\'s return token.',
      },
    },
    {
      name: 'returnToken',
      type: 'text',
      admin: {
        description:
          'Random token set by the plugin on create. Put {returnToken} in the redirect URL to get it back on your return page, then find the payment by it.',
        position: 'sidebar',
        readOnly: true,
      },
      index: true,
      // Sparse on MongoDB, and SQL allows many NULLs, so payments created before this field
      // existed (no token) do not collide.
      unique: true,
    },
    {
      name: 'invoice',
      type: 'relationship',
      admin: {
        position: 'sidebar',
      },
      relationTo: invoicesSlug,
    },
    {
      name: 'metadata',
      type: 'json',
      admin: {
        description: 'Additional metadata for the payment',
      },
    },
    {
      name: 'providerData',
      type: 'json',
      admin: {
        description: 'Raw data from the payment provider',
        readOnly: true,
      },
    },
    {
      // Not stored on the payment: Payload computes it on read from the refunds whose
      // `payment` field points here. A list kept on the payment had to be rewritten by a hook
      // on every refund, and two refunds saved at the same moment could each write back the
      // list they had read, losing the other's entry.
      name: 'refunds',
      type: 'join',
      admin: {
        defaultColumns: ['amount', 'currency', 'status', 'createdAt'],
        description: 'Refunds of this payment, oldest first',
      },
      collection: refundsSlug,
      defaultSort: 'createdAt',
      hooks: {
        afterRead: [dropStoredRefundList],
      },
      on: 'payment',
    },
    {
      name: 'version',
      type: 'number',
      defaultValue: 1,
      admin: {
        hidden: true, // Hide from admin UI to prevent manual tampering
      },
      index: true, // Index for optimistic locking performance
    },
  ]

  // The top-level fields the plugin defines, to tell them from fields a host adds with `extend`.
  const pluginFieldNames = new Set(fields.flatMap((field) => ('name' in field ? [field.name] : [])))

  const beforeChange: CollectionBeforeChangeHook<Payment> = async ({ collection, context, data, operation, req, originalDoc }) => {
    if (operation === 'create') {
      // Validate amount format
      if (data.amount && !Number.isInteger(data.amount)) {
        throw refusal('Amount must be an integer (in cents)', { path: 'amount' })
      }

      // Normalize and validate the ISO 4217 currency code
      if (data.currency) {
        data.currency = data.currency.toUpperCase()
        if (!isValidCurrencyCode(data.currency)) {
          throw refusal('Currency must be a valid ISO 4217 code', { path: 'currency' })
        }
      }

      // The provider needs the return URL before the document has an id, so a random token
      // (stored on the payment) stands in for it in the URL. Always generated here, never
      // taken from the caller: a caller-chosen value could be guessable or reuse another
      // payment's token, and a return page trusts the token to identify one payment.
      data.returnToken = generateReturnToken()
      if (data.redirectUrl) {
        data.redirectUrl = fillReturnToken(data.redirectUrl, data)
      }

      const provider = resolvePaymentProvider(req.payload, data)

      // Everything that can refuse the document has to happen before the provider is called:
      // once it is called, a payment exists there that the customer can pay.
      await validateNewPayment({
        collection,
        context,
        data,
        ownHook: beforeChange as CollectionBeforeChangeHook,
        pluginFieldNames,
        req,
      })

      // Sync or async, and the provider fills in `data` itself (provider id, checkout URL).
      await provider.initPayment(req.payload, data)
      await watchForUnstoredPayment(req, data)
    }

    // The token is fixed once issued; an update cannot set, change or clear it. A payment
    // stored before the field existed has none, and for it the field is taken out of the
    // update instead of being written as null: MongoDB's unique index on the field is
    // sparse, which leaves out documents without the field but indexes an explicit null,
    // so the second such payment saved with a null would be refused as a duplicate.
    if (operation === 'update' && 'returnToken' in data) {
      if (originalDoc?.returnToken) {
        data.returnToken = originalDoc.returnToken
      } else {
        delete data.returnToken
      }
    }

    // Auto-increment version for manual updates (not webhook updates)
    // Webhook updates handle their own versioning in updatePaymentStatus
    if (operation === 'update' && !data.version) {
      // If version is not being explicitly set (i.e., manual admin update),
      // increment it automatically
      const currentVersion = (originalDoc as Payment)?.version || 1
      data.version = currentVersion + 1
    }
  }

  const baseConfig: CollectionConfig = {
    slug: paymentsSlug,
    access: resolveAccess(pluginConfig.collections?.payments),
    admin: {
      defaultColumns: ['id', 'provider', 'status', 'amount', 'currency', 'createdAt'],
      group: 'Billing',
      useAsTitle: 'id',
    },
    fields,
    defaultPopulate: {
      id: true,
      provider: true,
      status: true,
      amount: true,
      currency: true,
      description: true,
      checkoutUrl: true,
      providerId: true,
      metadata: true,
      providerData: true,
    },
    hooks: {
      afterChange: [
        async ({ context, doc, operation, req, previousDoc }) => {
          const logger = createContextLogger(req.payload, 'Payments Collection')

          if (operation === 'create') {
            // The document is inserted, so the provider payment started for it is no longer
            // without one (see watchForUnstoredPayment).
            forgetStartedPayment(context)
          }

          const paymentSucceeded = doc.status === 'succeeded'
          const statusChanged = operation === 'update' && previousDoc && previousDoc.status !== doc.status

          if (paymentSucceeded && (operation === 'create' || statusChanged)) {
            // A payment that succeeds settles its linked invoice, provided it covers it.
            // `req` keeps the invoice update in this request's transaction, so the invoice
            // changes exactly when the payment's new status is committed.
            if (doc.invoice) {
              const invoiceId = typeof doc.invoice === 'object' ? doc.invoice.id : doc.invoice
              await runHookSideEffect(req, async () => {
                // The payment is paid whether or not its invoice still exists: a deleted invoice
                // leaves nothing to mark, and must not make the status update fail.
                const invoice = await findSideEffectTarget<Invoice>(req, invoicesSlug, invoiceId)
                if (!invoice) {
                  logger.warn(`Payment ${doc.id} succeeded, but its invoice ${invoiceId} does not exist; no invoice was marked paid`)
                  return
                }

                // The payment keeps its `succeeded` status either way: that is what the provider
                // collected. What it means for the invoice (paid, only recorded on an invoice
                // that was closed, or nothing) is decided in one place for every route.
                const settlement = settleInvoice(doc, invoice)
                if (settlement.warning) {
                  logger.warn(settlement.warning)
                }
                if (!settlement.data) {
                  return
                }

                await req.payload.update({
                  collection: invoicesSlug,
                  id: invoiceId,
                  // The id type differs per database (number or string), which the generated
                  // collection types of a host cannot express for a relationship written by id
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  data: settlement.data as any,
                  req,
                })

                logger.info(
                  settlement.data.status === 'paid'
                    ? `Payment ${doc.id} succeeded, invoice ${invoiceId} marked as paid`
                    : `Payment ${doc.id} succeeded, recorded on invoice ${invoiceId}`,
                )
              }, (error) => logger.error(`Failed to update invoice status: ${error}`))
            }
          }
        },
      ] satisfies CollectionAfterChangeHook<Payment>[],
      afterError: [
        // Payload calls this for a REST or GraphQL request on the collection that failed. On a
        // database without transactions it is the only place where a create that failed after
        // the provider call can still be noticed (see watchForUnstoredPayment).
        ({ context, req }) => {
          reportStartedPaymentOnError(req.payload, context)
        },
      ],
      beforeChange: [beforeChange] satisfies CollectionBeforeChangeHook<Payment>[],
    },
    timestamps: true,
  }

  // Apply collection extension function if provided
  const collectionConfig = pluginConfig.collections?.payments
  if (typeof collectionConfig === 'object' && collectionConfig.extend) {
    return withUniqueProviderOptions(collectionConfig.extend(baseConfig))
  }

  return baseConfig
}
