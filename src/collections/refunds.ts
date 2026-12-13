import type { CollectionConfig, PayloadRequest } from 'payload'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { extractSlug } from '../plugin/utils'
import type { Invoice, Payment, Refund } from '../plugin/types/index'
import { randomUUID } from 'node:crypto'
import { updatePaymentRefundStatus, validateRefundRequest } from '../providers/refunds'
import { createContextLogger } from '../utils/logger'
import { isValidCurrencyCode } from '../providers/currency'
import { queueRefundJob } from '../plugin/jobs'
import { refusal } from '../utils/refusal'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'
import { calculateRefundTax } from '../utils/tax'
import { taxBreakdownField } from './taxFields'

/**
 * Calls the host's refund callbacks for a status change. Runs as the last step of the refunds
 * collection's afterChange hook, after the plugin's own writes for the request, so a callback
 * that notifies someone is not reached when one of those writes fails the request. The request's
 * transaction is still open at that point: the callbacks get `req` and can join it.
 */
async function callRefundStatusCallbacks(
  req: PayloadRequest,
  pluginConfig: BillingPluginConfig,
  refund: Refund,
  previousStatus: Refund['status'] | null,
): Promise<void> {
  const logger = createContextLogger(req.payload, 'Refunds Collection')
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const paymentId = typeof refund.payment === 'object' ? refund.payment.id : refund.payment

  const hooks = pluginConfig.hooks
  const callbacks = [
    hooks?.onRefundStatusChange,
    refund.status === 'succeeded' ? hooks?.onRefundSucceeded : undefined,
    refund.status === 'failed' ? hooks?.onRefundFailed : undefined,
  ].filter((callback) => !!callback)
  if (callbacks.length === 0) {return}

  let payment: Payment | null = null
  await runHookSideEffect(
    req,
    async () => {
      // A refund can outlive its payment on a database without foreign keys; the callbacks
      // then get `payment: null`.
      payment = await findSideEffectTarget<Payment>(req, paymentsSlug, paymentId)
    },
    (error) => logger.error(`Failed to load payment ${paymentId} for refund hooks: ${error}`),
  )
  for (const callback of callbacks) {
    await runHookSideEffect(
      req,
      async () => {
        await callback({ payload: req.payload, payment, previousStatus, refund, req })
      },
      // A failing email must not undo a refund
      (error) => logger.error(`Refund hook failed for refund ${refund.id}: ${error}`),
    )
  }
}

export function createRefundsCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  // Get slugs for relationships - these need to be determined before building fields
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)

  /**
   * The tax split of a refund of `amount` cents, in the proportions of the invoice that the
   * payment paid, or `null` when there is no such invoice (a payment without one, or one that
   * was deleted). The reads join the request's transaction. A payment or invoice that cannot
   * be read leaves the refund without a split; the refund itself is not refused for it.
   */
  const refundTaxFromInvoice = async (req: PayloadRequest, paymentId: number | string, amount: number) => {
    const payment = (await req.payload.findByID({
      collection: paymentsSlug,
      depth: 0,
      disableErrors: true,
      id: paymentId,
      req,
    })) as null | Payment
    const linked = payment?.invoice
    // Depth 0 returns the id; a populated invoice is handled all the same.
    const invoiceId = typeof linked === 'object' && linked !== null ? linked.id : linked
    if (invoiceId === undefined || invoiceId === null) {
      return null
    }
    const invoice = (await req.payload.findByID({
      collection: invoicesSlug,
      depth: 0,
      disableErrors: true,
      id: invoiceId,
      req,
    })) as Invoice | null
    return invoice ? calculateRefundTax(amount, invoice) : null
  }
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)

  const baseConfig: CollectionConfig = {
    slug: refundsSlug,
    access: resolveAccess(pluginConfig.collections?.refunds),
    admin: {
      defaultColumns: ['id', 'payment', 'amount', 'currency', 'status', 'createdAt'],
      group: 'Billing',
      useAsTitle: 'id',
    },
    fields: [
      {
        name: 'providerId',
        type: 'text',
        admin: {
          description:
            'The refund ID from the payment provider. Filled in when the provider accepts the refund; supply it to record a refund made elsewhere.',
          readOnly: false,
        },
        index: true,
        label: 'Provider Refund ID',
        unique: true,
      },
      {
        name: 'manual',
        type: 'checkbox',
        admin: {
          description:
            'Keep this refund as a record only: it is never sent to the payment provider or polled. Use it for refunds handled by hand, or to hold one back; untick it to let the refund sweep send it.',
          position: 'sidebar',
        },
        defaultValue: false,
        label: 'Manual (never send to the provider)',
      },
      {
        name: 'idempotencyKey',
        type: 'text',
        admin: {
          description: 'Sent to the provider so retrying this refund can never pay out twice',
          readOnly: true,
        },
        index: true,
        unique: true,
      },
      {
        name: 'failureReason',
        type: 'text',
        admin: {
          description: 'Why the provider failed or canceled the refund',
          readOnly: true,
        },
      },
      {
        name: 'payment',
        type: 'relationship',
        admin: {
          position: 'sidebar',
        },
        // The payment's `refunds` join and the refundable-amount checks look refunds up by
        // payment. The SQL adapters index a relationship column anyway; MongoDB only does when asked.
        index: true,
        relationTo: paymentsSlug,
        required: true,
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
        ],
        defaultValue: 'pending',
        required: true,
      },
      {
        name: 'amount',
        type: 'number',
        admin: {
          description: 'Refund amount in cents',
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
        name: 'taxAmount',
        type: 'number',
        admin: {
          description: 'How much of the refunded amount is tax, in cents. Follows the proportions of the refunded invoice unless filled in',
        },
      },
      taxBreakdownField('The refunded amount per tax category or rate: net and tax. Follows the proportions of the refunded invoice unless supplied'),
      {
        name: 'reason',
        type: 'select',
        admin: {
          description: 'Reason for the refund',
        },
        options: [
          { label: 'Duplicate', value: 'duplicate' },
          { label: 'Fraudulent', value: 'fraudulent' },
          { label: 'Requested by Customer', value: 'requested_by_customer' },
          { label: 'Other', value: 'other' },
        ],
      },
      {
        name: 'description',
        type: 'textarea',
        admin: {
          description: 'Additional details about the refund',
        },
      },
      {
        name: 'metadata',
        type: 'json',
        admin: {
          description: 'Additional refund metadata',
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
    ],
    hooks: {
      afterChange: [
        async ({ doc, operation, previousDoc, req }) => {
          const logger = createContextLogger(req.payload, 'Refunds Collection')
          const paymentId = typeof doc.payment === 'object' ? doc.payment.id : doc.payment
          const previousStatus: Refund['status'] | null = operation === 'create' ? null : (previousDoc?.status ?? null)
          const statusChanged = previousStatus !== doc.status

          // Refunded / partially_refunded on the payment follows from the succeeded refunds.
          // `req` puts the reads and the payment update in this request's transaction: only
          // there is the refund being saved visible, and the payment row is locked by it.
          if (statusChanged && (doc.status === 'succeeded' || previousStatus === 'succeeded')) {
            await runHookSideEffect(
              req,
              () => updatePaymentRefundStatus(req.payload, pluginConfig, paymentId, req),
              (error) => logger.error(`Failed to update payment ${paymentId} refund status: ${error}`),
            )
          }
          // A new reservation, or one released by clearing `manual`, goes to the refund job
          if (operation === 'create' || (previousDoc?.manual && !doc.manual)) {
            await queueRefundJob(req, pluginConfig, doc as Refund)
          }
          if (operation === 'create') {
            logger.info(`Refund created: ${doc.id} for payment: ${paymentId}`)
          }
          if (statusChanged) {
            await callRefundStatusCallbacks(req, pluginConfig, doc as Refund, previousStatus)
          }
        },
      ],
      beforeChange: [
        async ({ data, operation, req }) => {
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

            // No provider refund yet: this document is a reservation. Reject what clearly cannot
            // be refunded now, including a refund the plugin would have to send through a
            // provider that cannot issue refunds (`data.manual` exempts a record kept by hand);
            // the provider is called later by processRefund (refundPayment does both, and with
            // refundJobs on afterChange queues a job for it), because the race-safe re-check
            // must run after this reservation has committed.
            //
            // A refund sent without a payment is left to the `payment` field's own `required`
            // validation, which runs after this hook and answers with a field error. Looking
            // up a payment id that is not there would fail first, with an error that names
            // no field.
            const paymentId = typeof data.payment === 'object' && data.payment !== null ? data.payment.id : data.payment
            if (!data.providerId && paymentId !== undefined && paymentId !== null) {
              const payment = (await req.payload.findByID({
                collection: paymentsSlug,
                depth: 0,
                id: paymentId,
                req,
              })) as Payment
              const { amount, currency } = await validateRefundRequest(req.payload, pluginConfig, payment, data, req)
              data.amount = amount
              data.currency = currency
              data.idempotencyKey = data.idempotencyKey || randomUUID()
              data.status = data.status || 'pending'
            }

            // The refund's tax split: how much of the refunded amount is tax, per rate. A
            // split the caller passed is kept. Otherwise it follows the proportions of the
            // invoice the payment paid; a payment without an invoice has nothing to follow,
            // and the fields stay empty. It is settled here, once: the amount of a refund
            // does not change after it is created.
            if (
              (data.taxAmount === undefined || data.taxAmount === null) &&
              !data.taxBreakdown?.length &&
              typeof data.amount === 'number' &&
              paymentId !== undefined &&
              paymentId !== null
            ) {
              const split = await refundTaxFromInvoice(req, paymentId, data.amount)
              if (split) {
                data.taxAmount = split.taxAmount
                data.taxBreakdown = split.taxBreakdown
              }
            }
          }
        },
      ],
    },
    timestamps: true,
  }

  // Apply collection extension function if provided
  const collectionConfig = pluginConfig.collections?.refunds
  if (typeof collectionConfig === 'object' && collectionConfig.extend) {
    return collectionConfig.extend(baseConfig)
  }

  return baseConfig
}
