import type { Payment } from '../plugin/types/payments'
import type { PaymentProvider, ProviderData } from '../plugin/types/index'
import type { Payload, PayloadRequest } from 'payload'
import type { BillingPluginConfig } from '../plugin/config'
import { defaults } from '../plugin/config'
import { useBillingPlugin } from '../plugin/index'
import { createSingleton } from '../plugin/singleton'
import { extractSlug, toPayloadId } from '../plugin/utils'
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
import { loadProviderSdk } from './sdk'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { redactProviderData } from '../utils/redactProviderData'
import { fillReturnToken } from '../utils/returnToken'

const symbol = Symbol.for('@xtr-dev/payload-billing/stripe')

/** Where `onInit` keeps the Stripe client of a Payload instance. */
const stripeClient = createSingleton<Stripe>(symbol)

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

/** A PaymentIntent as it is stored in `providerData.raw`: without its client secret. */
type StoredPaymentIntent = Omit<Stripe.PaymentIntent, 'client_secret'>

/**
 * The PaymentIntent as the plugin stores it in `providerData.raw`, at creation, from a webhook
 * event and from a sync: everything Stripe sent except `client_secret` and the details of
 * `next_action`, see {@link redactProviderData}. The payments collection applies the same
 * function to every write, so this only makes the provider's own data match what is stored.
 */
function storedPaymentIntent(paymentIntent: Stripe.PaymentIntent): StoredPaymentIntent {
  return redactProviderData(paymentIntent, { provider: 'stripe' })
}

/** How {@link getStripeClientSecret} reads the payment. */
export interface GetStripeClientSecretOptions {
  /**
   * `true` (the default) reads the payment whoever asks, like the Local API. Pass `false`
   * together with `req` or `user` to read it with that user's access to the payments
   * collection, so that a user who may not read the payment gets Payload's error instead of
   * the secret.
   */
  overrideAccess?: boolean
  /** The request the call belongs to: its user (for `overrideAccess: false`) and transaction. */
  req?: Partial<PayloadRequest>
  /** The user to check access for when there is no `req`. */
  user?: PayloadRequest['user']
}

/**
 * Returns the client secret of a Stripe payment's PaymentIntent, which Stripe.js needs in the
 * browser to confirm the payment. The secret is not stored on the payment, so every call
 * retrieves the PaymentIntent from Stripe: one API request.
 *
 * Server-side only. Whoever holds the secret can confirm that PaymentIntent and read its
 * amount and status, so call this after your own check that the caller is the customer the
 * payment belongs to, and never with a payment id taken from a request without that check. By
 * default the payment is read without access control, like the plugin's other functions; with
 * `overrideAccess: false` it is read as the user of `req`.
 *
 * Stripe returns the secret for a PaymentIntent in any status, also one that is paid or
 * canceled and can no longer be confirmed.
 *
 * Throws when the payment does not exist (or may not be read), is not a Stripe payment or has
 * no PaymentIntent id, when the Stripe provider is not configured on this Payload instance, and
 * when Stripe cannot be reached or does not know the PaymentIntent.
 */
export async function getStripeClientSecret(
  payload: Payload,
  paymentId: Payment['id'],
  options: GetStripeClientSecretOptions = {},
): Promise<string> {
  const pluginConfig = useBillingPlugin(payload)?.config
  if (!pluginConfig) {
    throw new Error('Billing plugin not initialized. Make sure billingPlugin is configured and Payload has finished initializing.')
  }
  const stripe = stripeClient.get(payload)
  if (!stripe) {
    throw new Error('The Stripe provider is not configured on this Payload instance')
  }

  const payment = (await payload.findByID({
    id: toPayloadId(paymentId),
    collection: extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection),
    depth: 0,
    overrideAccess: options.overrideAccess ?? true,
    ...(options.req ? { req: options.req } : {}),
    ...(options.user ? { user: options.user } : {}),
  })) as Payment
  if (payment.provider !== 'stripe') {
    throw new Error(`Payment ${payment.id} is a ${payment.provider} payment, not a Stripe payment; it has no client secret`)
  }
  if (!payment.providerId) {
    throw new Error(`Payment ${payment.id} has no Stripe PaymentIntent id, so there is no client secret to fetch`)
  }

  const paymentIntent = await stripe.paymentIntents.retrieve(String(payment.providerId))
  if (!paymentIntent.client_secret) {
    throw new Error(`Stripe returned no client secret for PaymentIntent ${paymentIntent.id}`)
  }
  return paymentIntent.client_secret
}

/**
 * Stores a status read from a PaymentIntent on the payment, with the intent as provider data,
 * and settles the invoice when the payment became `succeeded`. Returns what became of the status
 * write and throws when a write fails. `refused` and `conflict` leave the invoice alone.
 */
/** The id of an expandable Stripe field: an id, an expanded object, or nothing. */
function idOfStripeObject(value: { id: string } | null | string | undefined): null | string {
  if (typeof value === 'string') {
    return value
  }
  return value?.id ?? null
}

/**
 * Charges a saved payment method without the customer (`off_session`), confirmed at once.
 * Stripe answers a declined charge with an error that carries the PaymentIntent: that is a
 * payment that `failed`, or `pending` when the bank wants the customer to confirm it
 * (`authentication_required`), which they do with the PaymentIntent's client secret.
 * Any other error is thrown.
 */
async function chargeOffSession(
  stripe: Stripe,
  params: Stripe.PaymentIntentCreateParams,
): Promise<{ paymentIntent: Stripe.PaymentIntent; status: Payment['status'] }> {
  try {
    const paymentIntent = await stripe.paymentIntents.create(params)
    return { paymentIntent, status: mapPaymentIntentStatus(paymentIntent, false) }
  } catch (error) {
    const declined = error as { code?: string; payment_intent?: Stripe.PaymentIntent; type?: string }
    if (declined.type !== 'StripeCardError' || !declined.payment_intent) {
      throw error
    }
    return {
      paymentIntent: declined.payment_intent,
      status: declined.code === 'authentication_required' ? 'pending' : 'failed',
    }
  }
}

async function storePaymentIntentStatus(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
  paymentIntent: Stripe.PaymentIntent,
  status: Payment['status'],
  logContext: string,
): Promise<PaymentStatusOutcome> {
  const providerData: ProviderData<StoredPaymentIntent> = {
    raw: storedPaymentIntent(paymentIntent),
    timestamp: new Date().toISOString(),
    provider: 'stripe'
  }
  // A first payment that succeeded has attached its payment method to the customer, for later
  // charges: store it, so that renewals can charge it. Before the status write, so that
  // whatever reacts to the payment succeeding finds it on the payment.
  const paymentMethod = idOfStripeObject(paymentIntent.payment_method)
  if (status === 'succeeded' && payment.recurring?.mode === 'first' && paymentMethod && payment.recurring.mandateId !== paymentMethod) {
    await payload.update({
      id: payment.id,
      collection: extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection),
      data: {
        recurring: {
          customerId: idOfStripeObject(paymentIntent.customer) ?? payment.recurring.customerId,
          mandateId: paymentMethod,
          mode: 'first',
        },
      } as never,
      overrideAccess: true,
    })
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

  const singleton = stripeClient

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
      const { default: Stripe } = await loadProviderSdk('Stripe', 'stripe', () => import('stripe'))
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

      // The payment's own metadata and nothing else. The id of the payment document cannot be
      // added: the PaymentIntent is created before the document is inserted, so there is no
      // id yet. The two are tied together the other way round, by the PaymentIntent's id that
      // is stored on the payment as `providerId`.
      const metadata = (typeof payment.metadata === 'object' &&
          payment.metadata !== null &&
          !Array.isArray(payment.metadata)
          ? payment.metadata
          : {}) as Stripe.MetadataParam
      const base = {
        amount: payment.amount, // Stripe handles currency conversion internally
        currency: payment.currency.toLowerCase(),
        description: payment.description || undefined,
        metadata,
      }

      let paymentIntent: Stripe.PaymentIntent
      if (payment.recurring?.mode === 'renewal') {
        const { customerId, mandateId } = payment.recurring
        if (!customerId || !mandateId) {
          throw refusal('A Stripe renewal needs the customer and payment method that a first payment saved', { path: 'recurring.mandateId' })
        }
        const charged = await chargeOffSession(stripe, {
          ...base,
          confirm: true,
          customer: customerId,
          off_session: true,
          payment_method: mandateId,
        })
        paymentIntent = charged.paymentIntent
        payment.status = charged.status
      } else {
        // A first payment keeps its payment method on a Stripe customer for later charges.
        let customer: string | undefined
        if (payment.recurring?.mode === 'first') {
          customer = payment.recurring.customerId || (await stripe.customers.create({})).id
          payment.recurring = { ...payment.recurring, customerId: customer }
        }
        paymentIntent = await stripe.paymentIntents.create({
          ...base,
          automatic_payment_methods: {
            enabled: true,
          },
          ...(customer ? { customer, setup_future_usage: 'off_session' as const } : {}),
          // No `return_url` here: Stripe only accepts it together with `confirm: true`, and this
          // PaymentIntent is confirmed by the frontend (Stripe.js `confirmPayment` with the client
          // secret), which takes the return URL as `confirmParams.return_url`.
        })
      }

      // Store the resolved return URL (with {returnToken} filled in) on the payment, so the
      // frontend can pass `payment.redirectUrl` to `confirmPayment` even when it came from the
      // provider's `returnUrl` default.
      if (returnUrl) {
        payment.redirectUrl = returnUrl
      }

      payment.providerId = paymentIntent.id
      const providerData: ProviderData<StoredPaymentIntent> = {
        raw: storedPaymentIntent(paymentIntent),
        timestamp: new Date().toISOString(),
        provider: 'stripe'
      }
      payment.providerData = providerData

      return payment
    },
    supportsRecurring: true,
  } satisfies PaymentProvider
}
