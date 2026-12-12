import type { Payment } from '../plugin/types/payments'
import type { PaymentProvider, ProviderData } from '../plugin/types/index'
import type { Payload } from 'payload'
import type { BillingPluginConfig } from '../plugin/config'
import { createSingleton } from '../plugin/singleton'
import type Stripe from 'stripe'
import type { PaymentStatusOutcome } from './utils'
import {
  webhookResponses,
  findPaymentByProviderId,
  applyPaymentStatus,
  paymentWriteConflict,
  updateInvoiceOnPaymentSuccess,
  handleWebhookError,
  logWebhookEvent
} from './utils'
import { isValidAmount, isValidCurrencyCode } from './currency'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { fillReturnToken } from '../utils/returnToken'

const symbol = Symbol.for('@xtr-dev/payload-billing/stripe')

export interface StripeProviderConfig {
  secretKey: string
  webhookSecret?: string
  // string, not Stripe.StripeConfig['apiVersion']: that type is a single literal tied to
  // whichever version the installed stripe SDK release happens to pin as "latest", so it
  // breaks on every SDK bump that changes the pin rather than only on ones that matter here.
  apiVersion?: string
  returnUrl?: string
  /**
   * @deprecated Ignored; it never had an effect. Stripe sends webhooks to the endpoint URL you
   * register in the Stripe Dashboard (Developers → Webhooks), not to a URL chosen per payment, so
   * there is nothing for the plugin to pass it to. Remove it from your config; it will be dropped
   * from this type in a future major release.
   */
  webhookUrl?: string
}

// Pinned independently of the installed SDK's "latest" version so upgrading stripe doesn't
// silently change what API version this plugin talks to.
const DEFAULT_API_VERSION = '2025-08-27.basil'

/**
 * Maps a PaymentIntent onto a payment status, for the webhook and for `syncPayment` alike.
 *
 * Stripe has no "failed" PaymentIntent status. After a declined attempt the intent goes back to
 * `requires_payment_method`, which is also the status of an intent nobody has tried to pay yet.
 * `attemptFailed` tells the two apart: the webhook passes whether the event is
 * `payment_intent.payment_failed`, and a caller that only holds the intent passes
 * {@link lastAttemptFailed}.
 *
 * `requires_capture` is `pending`: the amount is authorised and held on the customer's payment
 * method, but no money has moved, and the host decides whether it ever does (by capturing the
 * PaymentIntent or canceling it). The invoice is therefore left alone until Stripe reports
 * `succeeded` after the capture. {@link isAwaitingCapture} tells such a payment from one the
 * customer has not paid.
 *
 * A status that is not listed maps to `failed`. Stripe documents no PaymentIntent status besides
 * the seven below, so that is where a status Stripe adds later would end up.
 */
function mapPaymentIntentStatus(paymentIntent: Stripe.PaymentIntent, attemptFailed: boolean): Payment['status'] {
  if (attemptFailed) {
    return 'failed'
  }
  switch (paymentIntent.status) {
    case 'succeeded':
      return 'succeeded'
    case 'canceled':
      return 'canceled'
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action':
    case 'requires_capture':
      return 'pending'
    case 'processing':
      return 'processing'
    default:
      return 'failed'
  }
}

/**
 * Whether a retrieved PaymentIntent is in the state Stripe sends `payment_intent.payment_failed`
 * for: back in `requires_payment_method` with the error of the declined attempt still on it.
 * Stripe clears `last_payment_error` when the customer starts another attempt.
 */
function lastAttemptFailed(paymentIntent: Stripe.PaymentIntent): boolean {
  return paymentIntent.status === 'requires_payment_method' && paymentIntent.last_payment_error != null
}

/**
 * Whether the payment's PaymentIntent, as last stored in `providerData`, is authorised and waits
 * for the host to capture it (`requires_capture`).
 */
function isAwaitingCapture(payment: Payment): boolean {
  const providerData = payment.providerData as null | Partial<ProviderData<Partial<Stripe.PaymentIntent>>> | undefined
  return providerData?.raw?.status === 'requires_capture'
}

/**
 * The PaymentIntent as the plugin stores it in `providerData.raw`, at creation, from a webhook
 * event and from a sync: everything Stripe sent except the details of `next_action`, of which
 * only `type` is kept.
 *
 * `next_action` tells a browser how to continue a payment that needs a redirect or a 3D Secure
 * challenge. Its URLs carry credentials for that one step (a source's client secret in the
 * redirect URL, the data Stripe.js needs in `use_stripe_sdk`), and Stripe.js reads them from
 * Stripe with the client secret, not from the stored payment. `type` stays, so the stored
 * payment still says what the customer is waiting at.
 *
 * `client_secret` is kept: the checkout the README documents reads it from here.
 */
function storedPaymentIntent(paymentIntent: Stripe.PaymentIntent): Stripe.PaymentIntent {
  if (!paymentIntent.next_action) {
    return paymentIntent
  }
  return { ...paymentIntent, next_action: { type: paymentIntent.next_action.type } }
}

/**
 * Stores a status read from a PaymentIntent on the payment, with the intent as provider data,
 * and settles the invoice when the payment became `succeeded`. Returns what became of the status
 * write and throws when a write fails. `refused` and `conflict` leave the invoice alone.
 */
async function storePaymentIntentStatus(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
  paymentIntent: Stripe.PaymentIntent,
  status: Payment['status'],
  logContext: string,
): Promise<PaymentStatusOutcome> {
  const providerData: ProviderData<Stripe.PaymentIntent> = {
    raw: storedPaymentIntent(paymentIntent),
    timestamp: new Date().toISOString(),
    provider: 'stripe'
  }
  const outcome = await applyPaymentStatus(payload, payment.id, status, providerData, pluginConfig)

  if (status === 'succeeded' && outcome === 'updated') {
    await updateInvoiceOnPaymentSuccess(payload, payment, pluginConfig)
  } else if (outcome === 'refused') {
    const logger = createContextLogger(payload, logContext)
    logger.warn(`Payment ${payment.id} was not updated to ${status}, skipping invoice update`)
  }
  return outcome
}

export const stripeProvider = (stripeConfig: StripeProviderConfig) => {
  // Validate required configuration at initialization
  if (!stripeConfig.secretKey) {
    throw new Error('Stripe secret key is required')
  }

  const singleton = createSingleton<Stripe>(symbol)

  return {
    key: 'stripe',
    onConfig: (config, pluginConfig) => {
      // Only register webhook endpoint if webhook secret is configured
      if (stripeConfig.webhookSecret) {
        config.endpoints = [
          ...(config.endpoints || []),
          {
            path: '/payload-billing/stripe/webhook',
            method: 'post',
            handler: async (req) => {
            try {
              const payload = req.payload
              const stripe = singleton.get(payload)

              // Check the signature header before touching the body: an absent
              // signature must be refused with 4xx regardless of what the body
              // contains, so this has to happen before any body-related early return.
              const signature = req.headers.get('stripe-signature')

              if (!signature) {
                return webhookResponses.error('Missing webhook signature', 400, req.payload)
              }

              // Get the raw body for signature verification
              let body: string
              try {
                if (!req.text) {
                  return webhookResponses.error('Missing webhook body', 400, req.payload)
                }
                body = await req.text()
                if (!body) {
                  return webhookResponses.error('Missing webhook body', 400, req.payload)
                }
              } catch (error) {
                // A read failure means the signature was never checked, so the request is
                // refused like any other that cannot be verified, rather than reported as a
                // failure on this side. Stripe retries on this answer too.
                const message = error instanceof Error ? error.message : String(error)
                return webhookResponses.error(`Failed to read request body: ${message}`, 400, req.payload)
              }

              // webhookSecret is guaranteed to exist since we only register this endpoint when it's configured

              // Verify webhook signature and construct event
              let event: Stripe.Event
              try {
                event = stripe.webhooks.constructEvent(body, signature, stripeConfig.webhookSecret!)
              } catch (err) {
                // A present-but-invalid signature is a rejected request, not a processing
                // error: it answers 4xx, not the 500 handleWebhookError gives when acting on
                // a verified event fails.
                const message = err instanceof Error ? err.message : String(err)
                return webhookResponses.error(`Signature verification failed: ${message}`, 400, req.payload)
              }

              // Handle different event types
              switch (event.type) {
                // Sent when a PaymentIntent with manual capture is authorised and enters
                // `requires_capture`. The payment stays `pending`; the event is stored so that
                // the payment's provider data shows the authorisation without a sync.
                case 'payment_intent.amount_capturable_updated':
                case 'payment_intent.succeeded':
                case 'payment_intent.payment_failed':
                case 'payment_intent.canceled': {
                  const paymentIntent = event.data.object

                  // Find the corresponding payment in our database
                  const payment = await findPaymentByProviderId(payload, paymentIntent.id, pluginConfig)

                  if (!payment) {
                    logWebhookEvent('Stripe', `Payment not found for intent: ${paymentIntent.id}`, undefined, req.payload)
                    return webhookResponses.success() // Still return 200 to acknowledge receipt
                  }

                  const status = mapPaymentIntentStatus(
                    paymentIntent,
                    event.type === 'payment_intent.payment_failed',
                  )
                  // Throws when a write fails, which ends in the 500 below so that Stripe
                  // delivers the event again.
                  const outcome = await storePaymentIntentStatus(
                    payload,
                    pluginConfig,
                    payment,
                    paymentIntent,
                    status,
                    'Stripe Webhook',
                  )
                  if (outcome === 'conflict') {
                    throw paymentWriteConflict(payment.id)
                  }
                  break
                }

                case 'charge.refunded': {
                  const charge = event.data.object

                  // Find the payment by charge ID or payment intent
                  let payment: Payment | null = null

                  // First try to find by payment intent ID
                  if (charge.payment_intent) {
                    payment = await findPaymentByProviderId(
                      payload,
                      charge.payment_intent as string,
                      pluginConfig
                    )
                  }

                  // If not found, try charge ID
                  if (!payment) {
                    payment = await findPaymentByProviderId(payload, charge.id, pluginConfig)
                  }

                  if (payment) {
                    // Determine if fully or partially refunded
                    const isFullyRefunded = charge.amount_refunded === charge.amount

                    const providerData: ProviderData<Stripe.Charge> = {
                      raw: charge,
                      timestamp: new Date().toISOString(),
                      provider: 'stripe'
                    }
                    const refundStatus = isFullyRefunded ? 'refunded' : 'partially_refunded'
                    const outcome = await applyPaymentStatus(
                      payload,
                      payment.id,
                      refundStatus,
                      providerData,
                      pluginConfig
                    )
                    if (outcome === 'conflict') {
                      throw paymentWriteConflict(payment.id)
                    }

                    if (outcome === 'refused') {
                      const logger = createContextLogger(payload, 'Stripe Webhook')
                      logger.warn(`Refund status ${refundStatus} was not stored for payment ${payment.id}`)
                    }
                  }
                  break
                }

                default:
                  // Unhandled event type
                  logWebhookEvent('Stripe', `Unhandled event type: ${event.type}`, undefined, req.payload)
              }

              return webhookResponses.success()
            } catch (error) {
              return handleWebhookError('Stripe', error, undefined, req.payload)
            }
            }
          }
        ]
      }
    },
    onInit: async (payload: Payload) => {
      const { default: Stripe } = await import('stripe')
      const stripe = new Stripe(stripeConfig.secretKey, {
        // Cast needed because the SDK's apiVersion type only accepts its own "latest" literal;
        // Stripe's own docs say to pin an explicit version this way (stripe.com/docs/api/versioning).
        apiVersion: (stripeConfig.apiVersion || DEFAULT_API_VERSION) as Stripe.StripeConfig['apiVersion'],
      })
      singleton.set(payload, stripe)

      // Log webhook registration status
      if (!stripeConfig.webhookSecret) {
        const logger = createContextLogger(payload, 'Stripe Provider')
        logger.warn('Webhook endpoint not registered - webhookSecret not configured')
      }
    },
    syncPayment: async (payload, pluginConfig, payment) => {
      if (!payment.providerId) {
        throw new Error(`Payment ${payment.id} has no Stripe PaymentIntent id to sync from`)
      }
      const paymentIntent = await singleton.get(payload).paymentIntents.retrieve(String(payment.providerId))
      const status = mapPaymentIntentStatus(paymentIntent, lastAttemptFailed(paymentIntent))

      // A refunded PaymentIntent still reads `succeeded`: the refund is on its charge, which
      // only the `charge.refunded` webhook reports. That must not undo a refund status.
      const keepRefundStatus =
        status === 'succeeded' && (payment.status === 'refunded' || payment.status === 'partially_refunded')

      const outcome = await storePaymentIntentStatus(
        payload,
        pluginConfig,
        payment,
        paymentIntent,
        keepRefundStatus ? payment.status : status,
        'Stripe',
      )
      return outcome === 'updated'
    },
    isAwaitingCapture,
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

      // Validate description length if provided
      if (payment.description && payment.description.length > 1000) {
        throw refusal('Description must be 1000 characters or less', { path: 'description' })
      }

      const stripe = singleton.get(payload)

      // Priority: payment.redirectUrl > config.returnUrl
      const returnUrl = fillReturnToken(payment.redirectUrl || stripeConfig.returnUrl, payment)

      // Create a payment intent
      const paymentIntent = await stripe.paymentIntents.create({
        amount: payment.amount, // Stripe handles currency conversion internally
        currency: payment.currency.toLowerCase(),
        description: payment.description || undefined,
        // The payment's own metadata and nothing else. The id of the payment document cannot be
        // added: the PaymentIntent is created before the document is inserted, so there is no
        // id yet. The two are tied together the other way round, by the PaymentIntent's id that
        // is stored on the payment as `providerId`.
        metadata: (typeof payment.metadata === 'object' &&
            payment.metadata !== null &&
            !Array.isArray(payment.metadata)
            ? payment.metadata
            : {}) as Stripe.MetadataParam,
        automatic_payment_methods: {
          enabled: true,
        },
        // No `return_url` here: Stripe only accepts it together with `confirm: true`, and this
        // PaymentIntent is confirmed by the frontend (Stripe.js `confirmPayment` with the client
        // secret), which takes the return URL as `confirmParams.return_url`.
      })

      // Store the resolved return URL (with {returnToken} filled in) on the payment, so the
      // frontend can pass `payment.redirectUrl` to `confirmPayment` even when it came from the
      // provider's `returnUrl` default.
      if (returnUrl) {
        payment.redirectUrl = returnUrl
      }

      payment.providerId = paymentIntent.id
      const providerData: ProviderData<Stripe.PaymentIntent> = {
        raw: storedPaymentIntent(paymentIntent),
        timestamp: new Date().toISOString(),
        provider: 'stripe'
      }
      payment.providerData = providerData

      return payment
    },
  } satisfies PaymentProvider
}
