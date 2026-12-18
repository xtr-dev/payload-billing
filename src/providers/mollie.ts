import type { Payment } from '../plugin/types/payments'
import type { PaymentProvider, ProviderRefund } from '../plugin/types/index'
import type { Refund } from '../plugin/types/refunds'
import type { Payload } from 'payload'
import type { BillingPluginConfig } from '../plugin/config'
import { createSingleton } from '../plugin/singleton'
import type { createMollieClient, MollieClient } from '@mollie/api-client'
import type { PaymentStatusOutcome } from './utils'
import {
  webhookResponses,
  findPaymentByProviderId,
  applyPaymentStatus,
  paymentWriteConflict,
  updateInvoiceOnPaymentSuccess,
  handleWebhookError,
  validateProductionUrl
} from './utils'
import { formatAmountForProvider, isValidAmount, isValidCurrencyCode, parseAmountFromProvider } from './currency'
import { loadProviderSdk } from './sdk'
import { syncPaymentRefunds } from './refunds'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { fillReturnToken } from '../utils/returnToken'
import { getServerUrlFromEnv } from './serverUrl'
import { defaults } from '../plugin/config'
import { extractSlug } from '../plugin/utils'

const symbol = Symbol.for('@xtr-dev/payload-billing/mollie')
export type MollieProviderConfig = Parameters<typeof createMollieClient>[0]

/**
 * The `Payment.status` for a Mollie payment status. A status that is not listed (one Mollie
 * adds later) maps to `processing`.
 */
function mapMollieStatusToPaymentStatus(mollieStatus: string): Payment['status'] {
  const mollieStatusMap: Record<string, Payment['status']> = {
    'paid': 'succeeded',
    'failed': 'failed',
    'canceled': 'canceled',
    'expired': 'canceled',
    'pending': 'pending',
    'open': 'pending',
    'authorized': 'pending',
  }

  return mollieStatusMap[mollieStatus] || 'processing'
}

/**
 * Mollie refund status -> our refund status. Mollie's queued/pending/processing all mean
 * "accepted, money not back yet"; `refunded` is the only success.
 */
function mapMollieRefundStatus(mollieStatus: string): Refund['status'] {
  switch (mollieStatus) {
    case 'refunded':
      return 'succeeded'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'canceled'
    default:
      return 'processing'
  }
}

/**
 * A copy of a Mollie payment or refund's own properties, for storing in `providerData`.
 *
 * `@mollie/api-client` types its resources strictly, while `providerData` is stored as is,
 * so the copy is returned as `any`.
 */
function toPlainData(resource: object): any {
  return { ...resource }
}

function toProviderRefund(refund: any): ProviderRefund {
  const raw = toPlainData(refund)
  const status = mapMollieRefundStatus(refund.status)
  return {
    amount: parseAmountFromProvider(refund.amount.value, refund.amount.currency),
    currency: refund.amount.currency.toUpperCase(),
    failureReason: status === 'failed' || status === 'canceled' ? `Mollie refund ${refund.status}` : null,
    idempotencyKey: refund.metadata?.idempotencyKey ?? null,
    providerData: { provider: 'mollie', raw, timestamp: new Date().toISOString() },
    providerId: refund.id,
    status,
  }
}

/**
 * Pull one payment's current state from Mollie and apply it: the same path the webhook
 * takes. Keeps a (partially) refunded status, marks the invoice paid on success and syncs
 * the payment's refunds. Returns what became of the status write, and throws when asking Mollie
 * or one of the writes fails; the webhook turns that into an error answer, so Mollie calls again.
 * `refused` and `conflict` leave the invoice and the refunds alone.
 */
async function syncMolliePayment(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  mollieClient: MollieClient,
  payment: Payment,
): Promise<PaymentStatusOutcome> {
  // Fetch the payment details from Mollie
  const molliePayment = await mollieClient.payments.get(payment.providerId as string)

  // Map Mollie status to our status using proper type-safe mapping
  const status = mapMollieStatusToPaymentStatus(molliePayment.status)

  // Mollie keeps reporting a refunded payment as `paid`; that must not undo the
  // refunded / partially_refunded status our refunds put on it.
  const keepRefundStatus =
    status === 'succeeded' && (payment.status === 'refunded' || payment.status === 'partially_refunded')

  // A first payment that is paid has given Mollie a mandate: store it, so that renewals can
  // charge it. Before the status write, so that whatever reacts to the payment succeeding
  // (a subscription becoming active) finds the mandate on it.
  const mandateId = (molliePayment as { mandateId?: string }).mandateId
  if (
    status === 'succeeded' &&
    payment.recurring?.mode === 'first' &&
    typeof mandateId === 'string' &&
    payment.recurring.mandateId !== mandateId
  ) {
    await payload.update({
      id: payment.id,
      collection: extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection),
      data: {
        recurring: {
          customerId: (molliePayment as { customerId?: string }).customerId ?? payment.recurring.customerId,
          mandateId,
          mode: 'first',
        },
      } as never,
      overrideAccess: true,
    })
  }

  // Update the payment status and provider data
  const providerData = toPlainData(molliePayment)
  const outcome = await applyPaymentStatus(
    payload,
    payment.id,
    keepRefundStatus ? payment.status : status,
    providerData,
    pluginConfig
  )
  const updateSuccess = outcome === 'updated'

  // If payment is successful and update succeeded, update the invoice
  if (status === 'succeeded' && !keepRefundStatus && updateSuccess) {
    await updateInvoiceOnPaymentSuccess(payload, payment, pluginConfig)
  } else if (!updateSuccess) {
    const logger = createContextLogger(payload, 'Mollie')
    logger.warn(`Payment ${payment.id} was not updated (${outcome}), skipping invoice update`)
  }

  // (Only `paid` payments are synced: Mollie refunds only paid payments, and a
  // later canceled/expired status would not carry refunds.)
  // Mollie calls the payment's webhook again whenever one of its refunds changes
  // state, so refunds are synced here: provider refund id, status, and the
  // payment's (partially) refunded status all follow from the refund documents.
  if (status === 'succeeded' && updateSuccess) {
    await syncPaymentRefunds(payload, pluginConfig, payment)
  }

  return outcome
}

/**
 * `createMollieClient` from what `import('@mollie/api-client')` returns. The package has no
 * `exports` map: Node loads its CommonJS build, where `default` is the whole `module.exports`
 * object and the function is a named export, and a bundler that reads its `module` field loads
 * the ES build, where `default` is the function.
 *
 * @internal Exported for dev/mollie-sdk-import.spec.ts; not part of the package's API.
 */
export const mollieClientFactory = (sdk: { createMollieClient?: unknown; default?: unknown }): typeof createMollieClient => {
  const found = typeof sdk.default === 'function' ? sdk.default : sdk.createMollieClient
  return found as typeof createMollieClient
}

export const mollieProvider = (mollieConfig: MollieProviderConfig & {
  webhookUrl?: string
  redirectUrl?: string
}) => {
  // Validate required configuration at initialization
  if (!mollieConfig.apiKey) {
    throw new Error('Mollie API key is required')
  }

  const singleton = createSingleton<MollieClient>(symbol)
  return {
    key: 'mollie',
    onConfig: (config, pluginConfig) => {
      // Always register Mollie webhook since it doesn't require a separate webhook secret
      // Mollie validates webhooks through payment ID verification
      config.endpoints = [
        ...(config.endpoints || []),
        {
          path: '/payload-billing/mollie/webhook',
          method: 'post',
          handler: async (req) => {
            try {
              const payload = req.payload
              const mollieClient = singleton.get(payload)

              // Parse the webhook body to get the Mollie payment ID
              if (!req.text) {
                return webhookResponses.missingBody()
              }
              const body = await req.text()
              if (!body || !body.startsWith('id=')) {
                return webhookResponses.invalidPayload()
              }

              const molliePaymentId = body.slice(3) // Remove 'id=' prefix

              // Find the corresponding payment in our database
              const payment = await findPaymentByProviderId(payload, molliePaymentId, pluginConfig)

              if (!payment) {
                return webhookResponses.paymentNotFound()
              }

              // Mollie's call carries no signature and no status, only the payment id. What
              // makes it trustworthy is that the payment is one of ours and that its state is
              // then read from Mollie itself. From here on the call is an event to act on:
              // when Mollie cannot be asked, or storing what it says fails or meets a
              // concurrent write, the error answer below makes Mollie call again later. An
              // acknowledgement would drop the status change, because Mollie reports each
              // change once.
              const outcome = await syncMolliePayment(payload, pluginConfig, mollieClient, payment)
              if (outcome === 'conflict') {
                throw paymentWriteConflict(payment.id)
              }

              return webhookResponses.success()
            } catch (error) {
              return handleWebhookError('Mollie', error, undefined, req.payload)
            }
          }
        }
      ]
    },
    onInit: async (payload: Payload) => {
      const createMollieClient = mollieClientFactory(await loadProviderSdk('Mollie', '@mollie/api-client', () => import('@mollie/api-client')))
      const mollieClient = createMollieClient(mollieConfig)
      singleton.set(payload, mollieClient)
    },
    refundPayment: async (payload, request) => {
      const client = singleton.get(payload)
      const paymentId = request.payment.providerId as string

      // The Idempotency-Key header only protects for a limited time, so also look for a refund
      // already created for this key (kept in the refund's metadata) before creating one.
      const existing = (await client.paymentRefunds.page({ limit: 250, paymentId })) as unknown as any[]
      const duplicate = existing.find((refund) => refund.metadata?.idempotencyKey === request.idempotencyKey)
      if (duplicate) {
        return toProviderRefund(duplicate)
      }

      const extraMetadata =
        request.metadata && typeof request.metadata === 'object' && !Array.isArray(request.metadata)
          ? request.metadata
          : {}
      const refund = await client.paymentRefunds.create({
        amount: {
          currency: request.currency.toUpperCase(),
          value: formatAmountForProvider(request.amount, request.currency),
        },
        description: request.description || 'Refund',
        idempotencyKey: request.idempotencyKey,
        metadata: { ...extraMetadata, idempotencyKey: request.idempotencyKey },
        paymentId,
      })
      return toProviderRefund(refund)
    },
    syncPayment: async (payload, pluginConfig, payment) => {
      if (!payment.providerId) {
        throw new Error(`Payment ${payment.id} has no Mollie payment id to sync from`)
      }
      return (await syncMolliePayment(payload, pluginConfig, singleton.get(payload), payment)) === 'updated'
    },
    fetchRefunds: async (payload, payment) => {
      const refunds = (await singleton.get(payload).paymentRefunds.page({
        limit: 250, // Mollie's maximum page size
        paymentId: payment.providerId as string,
      })) as unknown as any[]
      return refunds.map(toProviderRefund)
    },
    initPayment: async (payload, payment) => {
      // Validate required fields
      if (payment.amount == null) {
        throw refusal('Amount is required', { path: 'amount' })
      }
      if (!payment.currency) {
        throw refusal('Currency is required', { path: 'currency' })
      }

      // Validate amount
      if (!isValidAmount(payment.amount)) {
        throw refusal('Invalid amount: must be a non-negative integer within reasonable limits', { path: 'amount' })
      }

      // Validate currency code
      if (!isValidCurrencyCode(payment.currency)) {
        throw refusal('Invalid currency: must be a 3-letter ISO code', { path: 'currency' })
      }

      // Setup URLs with development defaults
      // Only use localhost fallbacks in non-production environments
      const isProduction = process.env.NODE_ENV === 'production'

      // Priority: payment.redirectUrl > config.redirectUrl > dev fallback
      let redirectUrl = fillReturnToken(payment.redirectUrl || mollieConfig.redirectUrl, payment)
      if (!redirectUrl && !isProduction) {
        redirectUrl = 'https://localhost:3000/payment/success'
      }

      let webhookUrl = mollieConfig.webhookUrl
      if (!webhookUrl) {
        // Read only when no webhookUrl is configured, so a configured one never triggers the
        // NEXT_PUBLIC_SERVER_URL warning.
        const serverUrl = getServerUrlFromEnv((message) =>
          createContextLogger(payload, 'Mollie Provider').warn(message),
        )
        if (serverUrl) {
          webhookUrl = `${serverUrl}/api/payload-billing/mollie/webhook`
        } else if (!isProduction) {
          webhookUrl = 'https://localhost:3000/api/payload-billing/mollie/webhook'
        }
      }

      // Validate URLs for production
      // A renewal sends the customer nowhere, so it needs no redirect URL.
      if (payment.recurring?.mode !== 'renewal') {
        validateProductionUrl(redirectUrl, 'Redirect', 'redirectUrl')
      }
      validateProductionUrl(webhookUrl, 'Webhook')

      const client = singleton.get(payload)
      const amount = {
        value: formatAmountForProvider(payment.amount, payment.currency),
        currency: payment.currency.toUpperCase(),
      }
      let molliePayment
      if (payment.recurring?.mode === 'renewal') {
        // Charges the mandate a first payment saved, without the customer: no checkout page
        // and no redirect. Mollie reports the outcome through the webhook, also when the bank
        // takes days (a direct debit).
        const { customerId, mandateId } = payment.recurring
        if (!customerId || !mandateId) {
          throw refusal('A Mollie renewal needs the customer and mandate that a first payment saved', { path: 'recurring.mandateId' })
        }
        molliePayment = await client.payments.create({
          amount,
          customerId,
          description: payment.description || '',
          mandateId,
          sequenceType: 'recurring',
          webhookUrl,
        } as never)
      } else if (payment.recurring?.mode === 'first') {
        // A payment through the checkout page that also gives Mollie a mandate for later
        // payments. Mollie keeps mandates per customer, so the payment needs one.
        let customerId = payment.recurring.customerId
        if (!customerId) {
          const customer = await client.customers.create({ metadata: { billingPaymentId: payment.id } } as never)
          customerId = customer.id
        }
        payment.recurring = { ...payment.recurring, customerId }
        molliePayment = await client.payments.create({
          amount,
          customerId,
          description: payment.description || '',
          redirectUrl,
          sequenceType: 'first',
          webhookUrl,
        } as never)
      } else {
        molliePayment = await client.payments.create({
          amount,
          description: payment.description || '',
          redirectUrl,
          webhookUrl,
        })
      }
      payment.providerId = molliePayment.id
      payment.providerData = toPlainData(molliePayment)
      payment.checkoutUrl = molliePayment._links?.checkout?.href || null
      return payment
    },
    supportsRecurring: true,
  } satisfies PaymentProvider
}
