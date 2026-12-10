import type { CollectionConfig, PayloadRequest } from 'payload'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { extractSlug } from '../plugin/utils'
import type { Payment, Refund } from '../plugin/types/index'
import { randomUUID } from 'node:crypto'
import { updatePaymentRefundStatus, validateRefundRequest } from '../providers/refunds'
import { createContextLogger } from '../utils/logger'
import { isValidCurrencyCode } from '../providers/currency'
import { queueRefundJob } from '../plugin/jobs'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'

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

            // Add the refund to the payment's list of refunds. Creating the refund locks the
            // payment row until this request's transaction ends (the refund points at it), so
            // the payment can only be updated from inside that transaction, hence `req`.
            await runHookSideEffect(
              req,
              async () => {
                // depth 0 keeps the list as ids, which is the form the update takes
                const payment = await findSideEffectTarget<Payment>(req, paymentsSlug, paymentId)
                if (!payment) {
                  // Only a refund recorded with a provider refund id gets here without its
                  // payment (a reservation is checked against the payment before it is stored).
                  // The record of money that went back is kept.
                  logger.warn(`Refund ${doc.id} points at payment ${paymentId}, which does not exist; no payment was updated`)
                  return
                }

                const refundIds = Array.isArray(payment.refunds) ? payment.refunds : []
                await req.payload.update({
                  id: paymentId,
                  collection: paymentsSlug,
                  data: {
                    refunds: [...refundIds, doc.id],
                  },
                  req,
                })
              },
              (error) => logger.error(`Failed to update payment refunds: ${error}`),
            )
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
              throw new Error('Amount must be an integer (in cents)')
            }

            // Normalize and validate the ISO 4217 currency code
            if (data.currency) {
              data.currency = data.currency.toUpperCase()
              if (!isValidCurrencyCode(data.currency)) {
                throw new Error('Currency must be a valid ISO 4217 code')
              }
            }

            // No provider refund yet: this document is a reservation. Reject what clearly cannot
            // be refunded now; the provider is called later by processRefund (refundPayment does
            // both, and with refundJobs on afterChange queues a job for it), because the race-safe
            // re-check must run after this reservation has committed.
            if (!data.providerId) {
              const payment = (await req.payload.findByID({
                collection: paymentsSlug,
                depth: 0,
                id: typeof data.payment === 'object' ? data.payment.id : data.payment,
                req,
              })) as Payment
              const { amount, currency } = await validateRefundRequest(req.payload, pluginConfig, payment, data, req)
              data.amount = amount
              data.currency = currency
              data.idempotencyKey = data.idempotencyKey || randomUUID()
              data.status = data.status || 'pending'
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
