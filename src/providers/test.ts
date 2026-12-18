import type { Payment } from '../plugin/types/payments'
import type { PaymentProvider, ProviderData } from '../plugin/types/index'
import type { BillingPluginConfig } from '../plugin/config'
import type { Endpoint, Payload } from 'payload'
import { defaults } from '../plugin/config'
import { extractSlug } from '../plugin/utils'
import { useBillingPlugin } from '../plugin/index'
import { findPaymentByProviderId, logWebhookEvent, updateInvoiceOnPaymentSuccess, updatePaymentStatus } from './utils'
import { isValidAmount, isValidCurrencyCode } from './currency'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { fillReturnToken } from '../utils/returnToken'
import { createHash, randomBytes } from 'node:crypto'
import { applyProviderRefund } from './refunds'
import { getServerUrlFromEnv } from './serverUrl'
import type { Refund } from '../plugin/types/refunds'

const TestModeWarningSymbol = Symbol.for('@xtr-dev/payload-billing/test-mode-warning')
const hasGivenTestModeWarning = () => TestModeWarningSymbol in globalThis
const setTestModeWarning = () => ((<any>globalThis)[TestModeWarningSymbol] = true)


/**
 * What `POST /payload-billing/test/process` works with after validation. `providerId` is the
 * payment's id at the test provider (`test_pay_…`, the payment document's `providerId` field),
 * not the id of the payment document: the checkout page only knows the former.
 */
interface ProcessPaymentRequest {
  providerId: string
  scenarioId: string
  method: PaymentMethod
}

// Validation functions
function validateProcessPaymentRequest(body: any): { isValid: boolean; data?: ProcessPaymentRequest; error?: string } {
  if (!body || typeof body !== 'object') {
    return { isValid: false, error: 'Request body must be a valid JSON object' }
  }

  const { scenarioId, method } = body

  // `providerId` is the field's name. `paymentId` is accepted as an alias: it is what the field
  // was called first, and custom checkout pages (`customUiRoute`) post it. It is not the
  // preferred name because everywhere else in the plugin `paymentId` means the id of the payment
  // document, which this endpoint does not take. When both are sent they have to agree, so a
  // request that mixes up the two ids is refused rather than settled for whichever field wins.
  if (body.providerId !== undefined && body.paymentId !== undefined && body.providerId !== body.paymentId) {
    return { isValid: false, error: 'providerId and paymentId (its older name) must be the same value when both are sent' }
  }
  const providerId = body.providerId ?? body.paymentId

  if (!providerId || typeof providerId !== 'string') {
    return {
      isValid: false,
      error: "providerId is required and must be a string: the payment's providerId (test_pay_…), not its document id",
    }
  }

  if (!scenarioId || typeof scenarioId !== 'string') {
    return { isValid: false, error: 'scenarioId is required and must be a string' }
  }

  if (!method || typeof method !== 'string') {
    return { isValid: false, error: 'method is required and must be a string' }
  }

  // Validate method is a valid payment method
  const validMethods: PaymentMethod[] = ['ideal', 'creditcard', 'paypal', 'applepay', 'banktransfer']
  if (!validMethods.includes(method as PaymentMethod)) {
    return { isValid: false, error: `method must be one of: ${validMethods.join(', ')}` }
  }

  return {
    isValid: true,
    data: { providerId, scenarioId, method: method as PaymentMethod }
  }
}

function validatePaymentId(paymentId: string): { isValid: boolean; error?: string } {
  if (!paymentId || typeof paymentId !== 'string') {
    return { isValid: false, error: 'Payment ID is required and must be a string' }
  }

  // Validate payment ID format (should match test payment ID pattern)
  if (!paymentId.startsWith('test_pay_')) {
    return { isValid: false, error: "Invalid payment ID format: expected the payment's providerId (test_pay_…), not its document id" }
  }

  return { isValid: true }
}

/**
 * What a first payment saves at the test provider when it succeeds: a customer (the one the
 * payment named, or a new one) and a mandate. Renewals of the test provider charge a mandate
 * that starts with `test_mdt_`.
 */
async function saveTestMandate(payload: Payload, payment: Payment, pluginConfig: BillingPluginConfig): Promise<void> {
  const suffix = randomBytes(8).toString('hex')
  await payload.update({
    id: payment.id,
    collection: extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection),
    data: {
      recurring: {
        customerId: payment.recurring?.customerId || `test_cst_${suffix}`,
        mandateId: `test_mdt_${suffix}`,
        mode: 'first',
      },
    } as never,
    overrideAccess: true,
  })
}

/** What {@link settleTestPayment} can make of a pending test payment. */
export type TestPaymentSettlement = 'canceled' | 'failed' | 'paid'

/**
 * Settles a pending payment of the test provider without its checkout page, as if the
 * customer had chosen that outcome there. For the host's own tests and scripts: a first
 * payment that succeeds this way saves its mandate, and an invoice it pays is marked paid,
 * as through the page.
 *
 * Throws when the payment does not exist or is not a payment of the test provider.
 */
export async function settleTestPayment(
  payload: Payload,
  { outcome, paymentId }: { outcome: TestPaymentSettlement; paymentId: Payment['id'] },
): Promise<Payment> {
  const plugin = useBillingPlugin(payload)
  if (!plugin) {
    throw new Error('Billing plugin not initialized')
  }
  const slug = extractSlug(plugin.config.collections?.payments, defaults.paymentsCollection)
  const payment = (await payload.findByID({ id: paymentId, collection: slug, depth: 0, overrideAccess: true })) as unknown as Payment
  if (payment.provider !== 'test' || !payment.providerId) {
    throw new Error(`Payment ${String(paymentId)} is not a payment of the test provider`)
  }
  const providerId = String(payment.providerId)
  const status: Payment['status'] = outcome === 'paid' ? 'succeeded' : outcome === 'failed' ? 'failed' : 'canceled'
  const providerData: ProviderData = {
    raw: { id: providerId, processedAt: new Date().toISOString(), settledBy: 'settleTestPayment', status: outcome, testMode: true },
    timestamp: new Date().toISOString(),
    provider: 'test',
  }
  const result = await updatePaymentInDatabase(payload, providerId, status, providerData, plugin.config)
  if (result.error) {
    throw new Error(result.error)
  }
  const session = testPaymentSessions.get(providerId)
  if (session && result.success) {
    session.status = outcome === 'paid' ? 'paid' : outcome === 'failed' ? 'failed' : 'cancelled'
  }
  return (await payload.findByID({ id: paymentId, collection: slug, depth: 0, overrideAccess: true })) as unknown as Payment
}

/**
 * Writes the outcome of a test scenario to the payment with provider id `sessionId`, through
 * the same guarded update the Stripe and Mollie webhooks use. `/test/process` can be called
 * again for a payment that has already settled (its checkout URL keeps working), and without
 * the guard a replay moved a paid payment to `failed` while its invoice stayed paid.
 *
 * `payment` is the document as it is stored after the call, whether or not it was written, so
 * the caller can report the payment's real state. `success` is false, without an `error`, when
 * the payment's status may not be replaced by `status` or another writer changed it meanwhile.
 */
async function updatePaymentInDatabase(
  payload: Payload,
  sessionId: string,
  status: Payment['status'],
  providerData: ProviderData,
  pluginConfig: BillingPluginConfig
): Promise<{ success: boolean; error?: string; payment?: Payment }> {
  try {
    const found = await findPaymentByProviderId(payload, sessionId, pluginConfig)
    // Sessions only exist for test payments (findTestSession); checked again where the write is
    if (!found || found.provider !== 'test') {
      return { success: false, error: 'Payment not found in database' }
    }

    const success = await updatePaymentStatus(payload, found.id, status, providerData, pluginConfig)
    // The step the Stripe and Mollie webhooks take after a successful payment: it points the
    // invoice at the payment that paid it (`invoice.payment`), under the same rule that decides
    // whether the invoice is paid at all. Without it a checkout developed against the test
    // provider reads an empty `invoice.payment` that is filled once a real provider is used.
    // The payment is stored as paid by now, so a failure here is logged and the payment is
    // still reported as written; the caller would otherwise try to mark it failed.
    if (success && status === 'succeeded' && found.recurring?.mode === 'first') {
      await saveTestMandate(payload, found, pluginConfig)
    }
    if (success && status === 'succeeded') {
      try {
        await updateInvoiceOnPaymentSuccess(payload, found, pluginConfig)
      } catch (error) {
        createContextLogger(payload, 'Test Provider').error(
          `Payment ${found.id} succeeded, but its invoice could not be updated: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const payment = (await findPaymentByProviderId(payload, sessionId, pluginConfig)) ?? found
    return { success, payment }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown database error'
    const logger = createContextLogger(payload, 'Test Provider')
    logger.error('Database update failed:', errorMessage)
    return { success: false, error: errorMessage }
  }
}

/**
 * The scenario outcome the checkout page shows for a stored payment status. Used when a
 * scenario was not written because the payment had already settled: the page then shows what
 * the payment is. A refunded payment was paid, and the page has no outcome for refunds.
 */
function outcomeOfStatus(status: Payment['status'] | null | undefined): PaymentOutcome {
  switch (status) {
    case 'succeeded':
    case 'partially_refunded':
    case 'refunded':
      return 'paid'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'cancelled'
    default:
      return 'pending'
  }
}

/**
 * The checkout session of the test payment with provider id `paymentId`, from memory or rebuilt
 * from the stored payment (sessions do not survive a restart). Undefined when there is no such
 * payment or when it belongs to another provider.
 *
 * The endpoints take no authentication, so this is what keeps them to the test provider's own
 * payments: without the check on `provider`, the provider id of a Stripe or Mollie payment was
 * enough to have it marked paid. The stored document decides, not the shape of the id, and the
 * caller answers a foreign payment like a missing one, so the endpoints do not reveal which
 * payments of other providers exist.
 */
async function findTestSession(
  payload: Payload,
  paymentId: string,
  pluginConfig: BillingPluginConfig,
  scenarios: PaymentScenario[]
): Promise<TestPaymentSession | undefined> {
  // Only initPayment and this function put sessions in the map, so one found there is a test payment
  const known = testPaymentSessions.get(paymentId)
  if (known || !payload) {
    return known
  }
  try {
    const payment = await findPaymentByProviderId(payload, paymentId, pluginConfig)
    if (!payment || payment.provider !== 'test') {
      return undefined
    }
    // A rebuilt session reports what the payment is, so a checkout page that polls after a
    // restart sees a paid payment as paid. The scenario and method come from the provider data
    // the last processed choice wrote; a payment that was never processed has neither.
    const raw = (payment.providerData as ProviderData | null | undefined)?.raw as Record<string, unknown> | undefined
    const scenario = scenarios.find((candidate) => candidate.name === raw?.scenario)
    const method = typeof raw?.method === 'string' && raw.method in PAYMENT_METHODS ? (raw.method as PaymentMethod) : undefined
    const applied = scenario && method ? { method, scenario } : undefined
    const session: TestPaymentSession = {
      id: paymentId,
      payment,
      createdAt: new Date(payment.createdAt || Date.now()),
      status: outcomeOfStatus(payment.status),
      scenario: applied?.scenario,
      method: applied?.method,
      applied,
    }
    testPaymentSessions.set(paymentId, session)
    return session
  } catch (error) {
    createContextLogger(payload, 'Test Provider').error(
      `Error fetching payment from database: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

/** The value of `NEXT_PHASE` while `next build` runs (PHASE_PRODUCTION_BUILD in next/constants). */
const NEXT_BUILD_PHASE = 'phase-production-build'

/**
 * Why the test provider must not serve this process, or undefined when it may.
 *
 * The provider's endpoints settle payments and refunds for anyone who calls them: that is what
 * makes it usable without an account at a payment provider, and what makes it unsafe on a
 * server with real customers, where holding a checkout URL would be enough to get an order
 * marked paid. A host that wants it on a production build anyway (a staging or demo server)
 * says so with `allowInProduction`.
 *
 * NODE_ENV is read when this is called, not when `testProvider()` is: the config is also
 * evaluated at build time, and the decision belongs to the environment the server runs in.
 */
function productionRefusal(testConfig: TestProviderConfig): string | undefined {
  if (process.env.NODE_ENV !== 'production' || testConfig.allowInProduction === true) {
    return undefined
  }
  return (
    '@xtr-dev/payload-billing: testProvider is enabled while NODE_ENV is "production". ' +
    'Its endpoints (/api/payload-billing/test/*) settle payments and refunds without authentication, ' +
    'so anyone with the checkout URL of a test payment can mark it paid. ' +
    "Turn it off in production, for example `testProvider({ enabled: process.env.NODE_ENV !== 'production' })`, " +
    'or pass `allowInProduction: true` if this server only handles test payments (a staging or demo deployment).'
  )
}

export type PaymentOutcome = 'paid' | 'failed' | 'cancelled' | 'expired' | 'pending'

export type PaymentMethod = 'ideal' | 'creditcard' | 'paypal' | 'applepay' | 'banktransfer'

export interface PaymentScenario {
  id: string
  name: string
  description: string
  outcome: PaymentOutcome
  delay?: number // Delay in milliseconds before processing
  method?: PaymentMethod
}

/**
 * How the test provider answers a refund. Pick one per refund with
 * `metadata: { testScenario: '<id>' }` on the refund document; `refund-success` is the default.
 */
export type RefundScenarioId = 'refund-success' | 'refund-processing' | 'refund-failed' | 'refund-rejected'

export const TEST_REFUND_SCENARIOS: Array<{ id: RefundScenarioId; description: string }> = [
  { id: 'refund-success', description: 'Refund succeeds immediately' },
  { id: 'refund-processing', description: 'Refund stays processing until settled via POST /payload-billing/test/refund' },
  { id: 'refund-failed', description: 'Provider accepts the refund, then reports it failed' },
  { id: 'refund-rejected', description: 'Provider rejects the refund request outright (HTTP 422)' },
]

export interface TestProviderConfig {
  enabled: boolean
  /**
   * Lets the provider run when `NODE_ENV` is `production`. Without it Payload's initialization
   * fails there with the provider enabled, and the provider's endpoints answer 403, because
   * those endpoints settle payments and refunds without authentication. Set it only on a
   * server that handles no real payments, such as a staging or demo deployment.
   */
  allowInProduction?: boolean
  scenarios?: PaymentScenario[]
  customUiRoute?: string
  testModeIndicators?: {
    showWarningBanners?: boolean
    showTestBadges?: boolean
    consoleWarnings?: boolean
  }
  defaultDelay?: number
  baseUrl?: string
  returnUrl?: string
}

export interface TestProviderConfigResponse {
  enabled: boolean
  scenarios: PaymentScenario[]
  methods: Array<{
    id: string
    name: string
    icon: string
  }>
  testModeIndicators: {
    showWarningBanners: boolean
    showTestBadges: boolean
    consoleWarnings: boolean
  }
  defaultDelay: number
  customUiRoute: string
}

/** A scenario picked on the checkout page together with the payment method picked with it. */
interface ScenarioChoice {
  scenario: PaymentScenario
  method: PaymentMethod
}

/**
 * What the provider remembers of one test payment's checkout. `GET /test/status/:id` answers
 * from it, so `status`, `scenario` and `method` always describe the same thing: while a scenario
 * waits for its delay they are `pending` and that choice, and afterwards the outcome the payment
 * has and the choice that gave it that outcome.
 */
interface TestPaymentSession {
  id: string
  payment: Partial<Payment>
  scenario?: PaymentScenario
  method?: PaymentMethod
  /**
   * The choice whose outcome was last written to the payment. A later choice that is not
   * written, because the payment had settled into a status it may not replace, is answered with
   * the payment's status, and the session then names this choice again rather than the refused
   * one. Undefined until a scenario has been written, and after a restart, when the session is
   * rebuilt from the stored payment.
   */
  applied?: ScenarioChoice
  createdAt: Date
  status: PaymentOutcome
  redirectUrl?: string
}

// Use the proper BillingPluginConfig type

// Default payment scenarios
const DEFAULT_SCENARIOS: PaymentScenario[] = [
  {
    id: 'instant-success',
    name: 'Instant Success',
    description: 'Payment succeeds immediately',
    outcome: 'paid',
    delay: 0
  },
  {
    id: 'delayed-success',
    name: 'Delayed Success',
    description: 'Payment succeeds after a delay',
    outcome: 'paid',
    delay: 3000
  },
  {
    id: 'cancelled-payment',
    name: 'Cancelled Payment',
    description: 'User cancels the payment',
    outcome: 'cancelled',
    delay: 1000
  },
  {
    id: 'declined-payment',
    name: 'Declined Payment',
    description: 'Payment is declined by the provider',
    outcome: 'failed',
    delay: 2000
  },
  {
    id: 'expired-payment',
    name: 'Expired Payment',
    description: 'Payment expires before completion',
    outcome: 'expired',
    delay: 5000
  },
  {
    id: 'pending-payment',
    name: 'Pending Payment',
    description: 'Payment remains in pending state',
    outcome: 'pending',
    delay: 1500
  }
]

// Payment method configurations
const PAYMENT_METHODS: Record<PaymentMethod, { name: string; icon: string }> = {
  ideal: { name: 'iDEAL', icon: '🏦' },
  creditcard: { name: 'Credit Card', icon: '💳' },
  paypal: { name: 'PayPal', icon: '🅿️' },
  applepay: { name: 'Apple Pay', icon: '🍎' },
  banktransfer: { name: 'Bank Transfer', icon: '🏛️' }
}

// In-memory storage for test payment sessions
const testPaymentSessions = new Map<string, TestPaymentSession>()

/** The outcome a test renewal asks for in its metadata, `succeeded` by default. */
const renewalOutcomeOf = (payment: Partial<Payment>): 'failed' | 'pending' | 'succeeded' => {
  const metadata = payment.metadata
  const asked = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata) ? (metadata as Record<string, unknown>).testRenewalOutcome : undefined
  return asked === 'failed' || asked === 'pending' ? asked : 'succeeded'
}

export const testProvider = (testConfig: TestProviderConfig) => {
  if (!testConfig.enabled) {
    return
  }

  const scenarios = testConfig.scenarios || DEFAULT_SCENARIOS
  // Resolved per request, not when testProvider() runs, so the URL comes from the environment
  // the server runs in rather than the one the config was first evaluated in.
  const resolveBaseUrl = () => testConfig.baseUrl || getServerUrlFromEnv() || 'http://localhost:3000'
  const uiRoute = testConfig.customUiRoute || '/test-payment'

  // Test mode warnings will be logged in onInit when payload is available

  // onInit fails the initialization of a production server, but that alone does not keep the
  // endpoints closed: Payload skips onInit for an instance created with `disableOnInit`, and
  // Payload 3.93 and older also skip it when `getPayload` is called again after an
  // initialization that failed, which is what the next request to a Next.js server does (from
  // 3.94.0 on that call runs onInit again). So each endpoint refuses on its own as well.
  const refuseInProduction = (endpoint: Omit<Endpoint, 'root'>): Omit<Endpoint, 'root'> => ({
    ...endpoint,
    handler: (req) => {
      const refusal = productionRefusal(testConfig)
      if (refusal) {
        return new Response(JSON.stringify({ error: refusal }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return endpoint.handler(req)
    },
  })

  return {
    key: 'test',
    onConfig: (config, pluginConfig) => {
      const endpoints: Array<Omit<Endpoint, 'root'>> = [
        {
          path: '/payload-billing/test/payment/:id',
          method: 'get',
          handler: async (req) => {
            // Extract payment ID from URL path
            const urlParts = req.url?.split('/') || []
            let paymentId = urlParts[urlParts.length - 1]

            // Remove query parameters if present
            if (paymentId?.includes('?')) {
              paymentId = paymentId.split('?')[0]
            }

            if (!paymentId) {
              return new Response(JSON.stringify({ error: 'Payment ID required' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
              })
            }

            // Validate payment ID format
            const validation = validatePaymentId(paymentId)
            if (!validation.isValid) {
              return new Response(JSON.stringify({ error: validation.error }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
              })
            }

            const session = await findTestSession(req.payload, paymentId, pluginConfig, scenarios)

            if (!session) {
              return new Response(JSON.stringify({ error: 'Payment session not found' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' }
              })
            }

            const baseUrl = resolveBaseUrl()
            // Determine redirect URL: session.redirectUrl > payment.redirectUrl > config.returnUrl > default
            const defaultReturnUrl = testConfig.returnUrl ? `${baseUrl}${testConfig.returnUrl}` : `${baseUrl}/payment/success`
            const redirectUrl = fillReturnToken(
              session.redirectUrl || (session.payment as Payment)?.redirectUrl || defaultReturnUrl,
              session.payment as Payment,
            )

            // Generate test payment UI
            const html = generateTestPaymentUI(session, scenarios, uiRoute, baseUrl, testConfig, redirectUrl)
            return new Response(html, {
              headers: { 'Content-Type': 'text/html' }
            })
          }
        },
        {
          path: '/payload-billing/test/config',
          method: 'get',
          handler: () => {
            const response: TestProviderConfigResponse = {
              enabled: testConfig.enabled,
              scenarios,
              methods: Object.entries(PAYMENT_METHODS).map(([id, method]) => ({
                id,
                name: method.name,
                icon: method.icon
              })),
              testModeIndicators: {
                showWarningBanners: testConfig.testModeIndicators?.showWarningBanners ?? true,
                showTestBadges: testConfig.testModeIndicators?.showTestBadges ?? true,
                consoleWarnings: testConfig.testModeIndicators?.consoleWarnings ?? true
              },
              defaultDelay: testConfig.defaultDelay ?? 1000,
              customUiRoute: uiRoute
            }
            return new Response(JSON.stringify(response), {
              headers: { 'Content-Type': 'application/json' }
            })
          }
        },
        {
          path: '/payload-billing/test/process',
          method: 'post',
          handler: async (req) => {
            try {
              const payload = req.payload
              const body = await req.json?.() || {}

              // Validate request body
              const validation = validateProcessPaymentRequest(body)
              if (!validation.isValid) {
                return new Response(JSON.stringify({ error: validation.error }), {
                  status: 400,
                  headers: { 'Content-Type': 'application/json' }
                })
              }

              const { providerId, scenarioId, method } = validation.data!

              const idValidation = validatePaymentId(providerId)
              if (!idValidation.isValid) {
                return new Response(JSON.stringify({ error: idValidation.error }), {
                  status: 400,
                  headers: { 'Content-Type': 'application/json' }
                })
              }

              const session = await findTestSession(req.payload, providerId, pluginConfig, scenarios)

              if (!session) {
                return new Response(JSON.stringify({ error: 'Payment session not found' }), {
                  status: 404,
                  headers: { 'Content-Type': 'application/json' }
                })
              }

              const scenario = scenarios.find(s => s.id === scenarioId)
              if (!scenario) {
                return new Response(JSON.stringify({ error: 'Invalid scenario ID' }), {
                  status: 400,
                  headers: { 'Content-Type': 'application/json' }
                })
              }

              // Until the timer below fires, the session reports this choice as pending
              session.scenario = scenario
              session.method = method
              session.status = 'pending'

              // A scenario's own delay wins, including 0 (Instant Success), so `??` rather than `||`
              const delay = scenario.delay ?? testConfig.defaultDelay ?? 1000

              // The timer gets the choice of this request and does not read it from the session:
              // a second request for the same payment replaces the session's scenario before
              // this timer fires, and the timer would then write that scenario's outcome.
              setTimeout(() => {
                processTestPayment(payload, session, { method, scenario }, pluginConfig).catch(async (error) => {
                  const logger = createContextLogger(payload, 'Test Provider')
                  const errorMessage = error instanceof Error ? error.message : String(error)
                  logger.error(`Failed to process payment: ${errorMessage}`)


                  // Create error provider data
                  const errorProviderData: ProviderData = {
                    raw: {
                      error: error instanceof Error ? error.message : 'Unknown processing error',
                      processedAt: new Date().toISOString(),
                      testMode: true
                    },
                    timestamp: new Date().toISOString(),
                    provider: 'test'
                  }

                  // Update payment record in database with enhanced error handling
                  const dbResult = await updatePaymentInDatabase(
                    payload,
                    session.id,
                    'failed',
                    errorProviderData,
                    pluginConfig
                  )

                  if (dbResult.success) {
                    session.status = 'failed'
                    logWebhookEvent('Test Provider', `Payment ${session.id} marked as failed after processing error`, undefined, req.payload)
                  } else if (dbResult.payment) {
                    // The payment settled before the error; the session keeps showing that
                    reportStoredPayment(session, dbResult.payment)
                  } else {
                    session.status = 'failed'
                    logger.error('Database error during failure handling:', dbResult.error)
                  }
                })
              }, delay)

              return new Response(JSON.stringify({
                success: true,
                status: 'processing',
                scenario: scenario.name,
                delay
              }), {
                headers: { 'Content-Type': 'application/json' }
              })
            } catch (error) {
              // Answered 200 with `received: false` and not with the 500 a provider's webhook
              // gives: the checkout page reads the body, and no provider is waiting to deliver
              // the request again.
              const logger = createContextLogger(req.payload, 'Test Provider Webhook - Failed to process test payment')
              logger.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
              if (error instanceof Error && error.stack) {
                logger.error(`Stack trace: ${error.stack}`)
              }
              return Response.json({ received: false, error: 'Processing error' }, { status: 200 })
            }
          }
        },
        {
          // Settles a `refund-processing` refund, standing in for the provider's webhook
          path: '/payload-billing/test/refund',
          method: 'post',
          handler: async (req) => {
            const json = (body: unknown, status = 200) =>
              new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
            const body = (await req.json?.()) as { refundId?: unknown; outcome?: unknown } | undefined
            const refundId = body?.refundId
            const outcome = body?.outcome
            if (typeof refundId !== 'string' || !refundId.startsWith('test_re_')) {
              return json({ error: 'refundId must be a test provider refund id (test_re_…)' }, 400)
            }
            if (outcome !== 'succeeded' && outcome !== 'failed') {
              return json({ error: "outcome must be 'succeeded' or 'failed'" }, 400)
            }
            const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
            const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
            const found = await req.payload.find({
              collection: refundsSlug,
              depth: 0,
              limit: 1,
              where: { providerId: { equals: refundId } },
            })
            const refund = found.docs[0] as Refund | undefined
            if (!refund) {
              return json({ error: 'Refund not found' }, 404)
            }
            const payment = (await req.payload.findByID({
              collection: paymentsSlug,
              depth: 0,
              id: (typeof refund.payment === 'object' ? refund.payment.id : refund.payment) as any,
              disableErrors: true,
            })) as Payment | null
            // A refund of another provider's payment is answered like a missing one: this
            // endpoint is unauthenticated and settles test refunds only.
            if (!payment || payment.provider !== 'test') {
              return json({ error: 'Refund not found' }, 404)
            }
            const updated = await applyProviderRefund(req.payload, pluginConfig, payment, {
              amount: refund.amount,
              currency: refund.currency,
              failureReason: outcome === 'failed' ? 'Test provider: refund failed' : null,
              providerId: refundId,
              status: outcome,
            })
            return json({ status: updated?.status })
          }
        },
        {
          path: '/payload-billing/test/status/:id',
          method: 'get',
          handler: async (req) => {
            // Extract payment ID from URL path
            const urlParts = req.url?.split('/') || []
            let paymentId = urlParts[urlParts.length - 1]

            // Remove query parameters if present
            if (paymentId?.includes('?')) {
              paymentId = paymentId.split('?')[0]
            }

            if (!paymentId) {
              return new Response(JSON.stringify({ error: 'Payment ID required' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
              })
            }

            // Validate payment ID format
            const validation = validatePaymentId(paymentId)
            if (!validation.isValid) {
              return new Response(JSON.stringify({ error: validation.error }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
              })
            }

            const session = await findTestSession(req.payload, paymentId, pluginConfig, scenarios)

            if (!session) {
              return new Response(JSON.stringify({ error: 'Payment session not found' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' }
              })
            }

            return new Response(JSON.stringify({
              status: session.status,
              scenario: session.scenario?.name,
              method: session.method ? PAYMENT_METHODS[session.method]?.name : undefined
            }), {
              headers: { 'Content-Type': 'application/json' }
            })
          }
        }
      ]
      config.endpoints = [...(config.endpoints || []), ...endpoints.map(refuseInProduction)]
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- the provider contract is async
    refundPayment: async (payload, request) => {
      const scenario = (request.metadata as Record<string, unknown> | null | undefined)?.testScenario ?? 'refund-success'
      if (!TEST_REFUND_SCENARIOS.some((candidate) => candidate.id === scenario)) {
        // Refused like a request the provider cannot accept (a 4xx), so the refund ends as
        // `failed` with this message as its reason. A plain error would count as "provider
        // unreachable": the refund would stay `pending`, keep its amount reserved on the payment
        // and be sent again by every sweep, although no later attempt can make the id known.
        throw Object.assign(
          new Error(
            `Unknown test refund scenario ${JSON.stringify(scenario)}. ` +
              `metadata.testScenario must be one of: ${TEST_REFUND_SCENARIOS.map((candidate) => candidate.id).join(', ')}`,
          ),
          { statusCode: 400 },
        )
      }
      if (scenario === 'refund-rejected') {
        throw Object.assign(new Error('Test provider rejected the refund'), { statusCode: 422 })
      }
      // Derived from the idempotency key, so the same refund always gets the same provider id
      // (and the unique providerId on refunds turns a double submit into a conflict, not a payout)
      const providerId = `test_re_${createHash('sha1').update(request.idempotencyKey).digest('hex').slice(0, 16)}`
      const status: Refund['status'] =
        scenario === 'refund-processing' ? 'processing' : scenario === 'refund-failed' ? 'failed' : 'succeeded'
      return {
        amount: request.amount,
        currency: request.currency,
        failureReason: status === 'failed' ? 'Test provider: refund failed' : null,
        idempotencyKey: request.idempotencyKey,
        providerData: {
          provider: 'test',
          raw: { id: providerId, scenario, status, testMode: true },
          timestamp: new Date().toISOString(),
        },
        providerId,
        status,
      }
    },
    onInit: (payload: Payload) => {
      const refusal = productionRefusal(testConfig)
      if (refusal) {
        // `next build` sets NODE_ENV to production and initializes Payload for pages it
        // prerenders, but serves no requests, so nobody can reach the endpoints. Throwing
        // there would fail the build of a host that decides at run time (from a variable the
        // build does not have) whether the provider is enabled. The server that starts from
        // that build runs this again and refuses.
        if (process.env.NEXT_PHASE !== NEXT_BUILD_PHASE) {
          throw new Error(refusal)
        }
        createContextLogger(payload, 'Test Provider').warn(
          'testProvider is enabled in this production build without allowInProduction; the server will refuse to start with this configuration',
        )
      }

      // Debug, not info: a start is not an event a reader acts on. The test mode warning below
      // is the line that tells the host something, and it has its own switch.
      createContextLogger(payload, 'Test Provider').debug('Test payment provider initialized')

      // Log test mode warnings if enabled
      if (testConfig.testModeIndicators?.consoleWarnings !== false && !hasGivenTestModeWarning()) {
        setTestModeWarning()
        const logger = createContextLogger(payload, 'Test Provider')
        logger.warn('🧪 Payment system is running in test mode')
      }

      // Clean up old sessions periodically (older than 1 hour)
      setInterval(() => {
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)
        testPaymentSessions.forEach((session, id) => {
          if (session.createdAt < oneHourAgo) {
            testPaymentSessions.delete(id)
          }
        })
      }, 10 * 60 * 1000) // Clean every 10 minutes
    },
    supportsRecurring: true,
    initPayment: (payload, payment) => {
      // No new test payments on a production server either, for the case where Payload came up
      // without running onInit (see refuseInProduction)
      const refused = productionRefusal(testConfig)
      if (refused) {
        throw refusal(refused, { status: 403 })
      }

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

      // A renewal charges a mandate that a first payment of the test provider saved, without
      // the customer. The outcome is `payment.metadata.testRenewalOutcome` when that is set:
      // 'failed', or 'pending' for a bank that asks the customer to confirm, which then goes
      // through the checkout page like any payment.
      const renewalOutcome = renewalOutcomeOf(payment)
      if (payment.recurring?.mode === 'renewal') {
        if (!payment.recurring.mandateId?.startsWith('test_mdt_')) {
          throw refusal('A renewal of the test provider needs a mandate that a first payment of the test provider saved (test_mdt_…)', {
            path: 'recurring.mandateId',
          })
        }
        if (renewalOutcome !== 'pending') {
          const renewalId = `test_pay_${Date.now()}_${randomBytes(16).toString('hex')}`
          payment.providerId = renewalId
          payment.status = renewalOutcome
          payment.providerData = {
            raw: { id: renewalId, amount: payment.amount, currency: payment.currency, renewal: true, status: renewalOutcome, testMode: true },
            timestamp: new Date().toISOString(),
            provider: 'test',
          }
          return payment
        }
      }

      // The id is the only thing the checkout page and the /test/process endpoint ask for
      // before they settle the payment, so whoever can guess it can mark the payment paid.
      // Its random part therefore comes from the system's random source (128 bits), not from
      // Math.random(), whose output can be predicted from earlier values.
      const testPaymentId = `test_pay_${Date.now()}_${randomBytes(16).toString('hex')}`

      // Create test payment session with redirect URL
      const session: TestPaymentSession = {
        id: testPaymentId,
        payment: { ...payment },
        createdAt: new Date(),
        status: 'pending' as PaymentOutcome,
        redirectUrl: payment.redirectUrl || undefined
      }

      testPaymentSessions.set(testPaymentId, session)

      // Set provider ID and data
      payment.providerId = testPaymentId
      // Use custom UI route if specified, otherwise use built-in UI endpoint
      const baseUrl = resolveBaseUrl()
      const paymentUrl = testConfig.customUiRoute
        ? `${baseUrl}${testConfig.customUiRoute}/${testPaymentId}`
        : `${baseUrl}/api/payload-billing/test/payment/${testPaymentId}`
      const providerData: ProviderData = {
        raw: {
          id: testPaymentId,
          amount: payment.amount,
          currency: payment.currency,
          description: payment.description,
          status: 'pending',
          testMode: true,
          paymentUrl,
          scenarios: scenarios.map(s => ({ id: s.id, name: s.name, description: s.description })),
          methods: Object.entries(PAYMENT_METHODS).map(([key, value]) => ({
            id: key,
            name: value.name,
            icon: value.icon
          }))
        },
        timestamp: new Date().toISOString(),
        provider: 'test'
      }
      payment.providerData = providerData
      payment.checkoutUrl = paymentUrl

      return payment
    },
  } satisfies PaymentProvider
}

/**
 * Makes the session report the payment as it is stored, after a choice that was not written to
 * it. The scenario and method go back to the choice that was written last, so the status
 * endpoint does not name a scenario next to an outcome that scenario did not produce.
 */
function reportStoredPayment(session: TestPaymentSession, payment: Payment): void {
  session.status = outcomeOfStatus(payment.status)
  session.scenario = session.applied?.scenario
  session.method = session.applied?.method
}

/**
 * Writes the outcome of `choice` to the session's payment and makes the session report the
 * result. Runs when the scenario's delay has passed.
 */
async function processTestPayment(
  payload: Payload,
  session: TestPaymentSession,
  choice: ScenarioChoice,
  pluginConfig: BillingPluginConfig
): Promise<void> {
  const { method, scenario } = choice
  try {
    // Map scenario outcome to payment status
    let finalStatus: Payment['status'] = 'pending'
    switch (scenario.outcome) {
      case 'paid':
        finalStatus = 'succeeded'
        break
      case 'failed':
        finalStatus = 'failed'
        break
      case 'cancelled':
        finalStatus = 'canceled'
        break
      case 'expired':
        finalStatus = 'canceled' // Treat expired as canceled
        break
      case 'pending':
        finalStatus = 'pending'
        break
    }

    // Update payment with final status and provider data
    const updatedProviderData: ProviderData = {
      // The payment's amount, currency and description, as at creation, and nothing else of the
      // payment: the session holds the whole document, return token and redirect URL included.
      raw: {
        amount: session.payment.amount,
        currency: session.payment.currency,
        description: session.payment.description,
        id: session.id,
        status: scenario.outcome,
        scenario: scenario.name,
        method,
        processedAt: new Date().toISOString(),
        testMode: true
      },
      timestamp: new Date().toISOString(),
      provider: 'test'
    }

    // Use the utility function for database operations
    const dbResult = await updatePaymentInDatabase(
      payload,
      session.id,
      finalStatus,
      updatedProviderData,
      pluginConfig
    )

    if (dbResult.success) {
      // Only now, after the write: the checkout page polls the session and sends the customer
      // back to the site as soon as it reports an outcome, and the return page reads the payment.
      session.status = scenario.outcome
      session.scenario = scenario
      session.method = method
      session.applied = choice
      logWebhookEvent('Test Provider', `Payment ${session.id} processed with outcome: ${scenario.outcome}`, undefined, payload)
    } else if (dbResult.payment) {
      // Not written: the payment had already settled into a status this outcome may not
      // replace (or another writer changed it meanwhile). That is an answer, not an error, and
      // the checkout page is shown the status the payment has.
      reportStoredPayment(session, dbResult.payment)
      logWebhookEvent(
        'Test Provider',
        `Payment ${session.id} is ${dbResult.payment.status}; outcome ${scenario.outcome} was not applied`,
        undefined,
        payload,
      )
    } else {
      throw new Error(`Database update failed: ${dbResult.error}`)
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown processing error'
    const logger = createContextLogger(payload, 'Test Provider')
    logger.error('Failed to process payment:', errorMessage)
    session.status = 'failed'
    throw error // Re-throw to be handled by the caller
  }
}

// Escapes a value for interpolation into HTML text or attribute context. The checkout
// page interpolates the payment description and config-supplied scenario fields, so a
// description like `Bolts <3" & washers` must render as text rather than markup.
function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ))
}

// Serializes a value for interpolation into an inline <script> block. JSON.stringify
// emits its own quotes and escapes any inside the value (an apostrophe in a redirectUrl
// was a parse error that silently killed every handler on the page). It leaves `<`
// intact, though, and the HTML parser ends a script block at `</script>` even inside a
// string literal — so replace `<` with the escape sequence \u003c, which the JS parser
// reads as the same character.
function jsString(value: unknown): string {
  return JSON.stringify(String(value)).replace(/</g, '\\u003c')
}

// Helper function to generate test payment UI
function generateTestPaymentUI(
  session: TestPaymentSession,
  scenarios: PaymentScenario[],
  uiRoute: string,
  baseUrl: string,
  testConfig: TestProviderConfig,
  redirectUrl: string
): string {
  const payment = session.payment
  const testModeIndicators = testConfig.testModeIndicators || {}

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Test Payment - ${escapeHtml(payment.description || 'Payment')}</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            padding: 20px;
        }
        .container {
            max-width: 600px;
            margin: 0 auto;
            background: white;
            border-radius: 12px;
            box-shadow: 0 20px 40px rgba(0,0,0,0.1);
            overflow: hidden;
        }
        ${testModeIndicators.showWarningBanners !== false ? `
        .test-banner {
            background: linear-gradient(90deg, #ff6b6b, #ffa726);
            color: white;
            padding: 12px 20px;
            text-align: center;
            font-weight: 600;
            font-size: 14px;
        }
        ` : ''}
        .header {
            background: #f8f9fa;
            padding: 30px 40px 20px;
            border-bottom: 1px solid #e9ecef;
        }
        .title {
            font-size: 24px;
            line-height: 1.2;
            font-weight: 700;
            color: #2c3e50;
            margin-bottom: 8px;
        }
        .amount {
            font-size: 32px;
            font-weight: 800;
            color: #27ae60;
            margin-bottom: 16px;
        }
        .description {
            color: #6c757d;
            font-size: 16px;
            line-height: 1.5;
        }
        .content { padding: 40px; }
        /* min-width: a fieldset is as wide as its content by default, which stops the grids in it from shrinking */
        .section { margin-bottom: 30px; border: 0; min-width: 0; }
        .section-title {
            font-size: 18px;
            font-weight: 600;
            color: #2c3e50;
            margin-bottom: 16px;
            padding: 0;
        }
        .payment-methods {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
            gap: 12px;
        }
        /* A choice is a label around a radio button and a card. The radio button is laid over the
           card and made transparent, not hidden with display or visibility: it stays in the tab
           order and takes the arrow keys and Space, while the card shows its state. */
        .method, .scenario { position: relative; display: block; cursor: pointer; }
        .method input, .scenario input {
            position: absolute;
            inset: 0;
            width: 100%;
            height: 100%;
            margin: 0;
            opacity: 0;
            cursor: pointer;
        }
        .method-card, .scenario-card {
            display: block;
            height: 100%;
            border: 2px solid #e9ecef;
            border-radius: 8px;
            /* Not "all": the focus outline has to appear at once, not fade in */
            transition: border-color 0.2s, background-color 0.2s, color 0.2s;
            background: white;
        }
        .method input:focus-visible + .method-card,
        .scenario input:focus-visible + .scenario-card,
        .process-btn:focus-visible {
            outline: 3px solid #1a1a2e;
            outline-offset: 2px;
        }
        .method-card { padding: 16px 12px; text-align: center; }
        .method:hover .method-card {
            border-color: #007bff;
            background: #f8f9ff;
        }
        .method input:checked + .method-card {
            border-color: #0056b3;
            background: #0056b3;
            color: white;
        }
        .method-icon { display: block; font-size: 24px; margin-bottom: 8px; }
        .method-name { display: block; font-size: 12px; font-weight: 500; }
        .scenarios {
            display: grid;
            gap: 12px;
        }
        .scenario-card { padding: 16px; }
        .scenario:hover .scenario-card {
            border-color: #28a745;
            background: #f8fff9;
        }
        .scenario input:checked + .scenario-card {
            border-color: #1e7e34;
            background: #1e7e34;
            color: white;
        }
        .scenario-name { display: block; font-weight: 600; margin-bottom: 4px; }
        .scenario-desc { display: block; font-size: 14px; opacity: 0.9; }
        .process-btn {
            width: 100%;
            background: linear-gradient(135deg, #007bff, #0056b3);
            color: white;
            border: none;
            padding: 16px;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            transition: transform 0.2s, box-shadow 0.2s;
            margin-top: 20px;
        }
        .process-btn:hover:not(:disabled) {
            transform: translateY(-2px);
            box-shadow: 0 8px 20px rgba(0,123,255,0.3);
        }
        .process-btn:disabled {
            opacity: 0.6;
            cursor: not-allowed;
            transform: none;
        }
        .status {
            text-align: center;
            padding: 20px;
            border-radius: 8px;
            margin-top: 20px;
            font-weight: 600;
        }
        .status.processing { background: #fff3cd; color: #856404; }
        .status.success { background: #d4edda; color: #155724; }
        .status.error { background: #f8d7da; color: #721c24; }
        .loading {
            display: inline-block;
            width: 20px;
            height: 20px;
            border: 3px solid #f3f3f3;
            border-top: 3px solid #007bff;
            border-radius: 50%;
            animation: spin 1s linear infinite;
            margin-right: 10px;
        }
        @keyframes spin {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }
        ${testModeIndicators.showTestBadges !== false ? `
        .test-badge {
            display: inline-block;
            background: #6c757d;
            color: white;
            padding: 4px 8px;
            border-radius: 4px;
            font-size: 12px;
            font-weight: 600;
            text-transform: uppercase;
            margin-left: 8px;
        }
        ` : ''}
    </style>
</head>
<body>
    <main class="container">
        ${testModeIndicators.showWarningBanners !== false ? `
        <div class="test-banner">
            🧪 TEST MODE - This is a simulated payment for development purposes
        </div>
        ` : ''}

        <div class="header">
            <h1 class="title">
                Test Payment Checkout
                ${testModeIndicators.showTestBadges !== false ? '<span class="test-badge">Test</span>' : ''}
            </h1>
            <div class="amount">${escapeHtml(payment.currency?.toUpperCase())} ${payment.amount ? (payment.amount / 100).toFixed(2) : '0.00'}</div>
            ${payment.description ? `<div class="description">${escapeHtml(payment.description)}</div>` : ''}
        </div>

        <form class="content" id="checkoutForm">
            <fieldset class="section">
                <legend class="section-title">
                    <span aria-hidden="true">💳</span> Select Payment Method
                </legend>
                <div class="payment-methods">
                    ${Object.entries(PAYMENT_METHODS).map(([key, method]) => `
                        <label class="method" data-method="${key}">
                            <input type="radio" name="method" value="${key}">
                            <span class="method-card">
                                <span class="method-icon" aria-hidden="true">${method.icon}</span>
                                <span class="method-name">${method.name}</span>
                            </span>
                        </label>
                    `).join('')}
                </div>
            </fieldset>

            <fieldset class="section">
                <legend class="section-title">
                    <span aria-hidden="true">🎭</span> Select Test Scenario
                </legend>
                <div class="scenarios">
                    ${scenarios.map(scenario => `
                        <label class="scenario" data-scenario="${escapeHtml(scenario.id)}">
                            <input type="radio" name="scenario" value="${escapeHtml(scenario.id)}">
                            <span class="scenario-card">
                                <span class="scenario-name">${escapeHtml(scenario.name)}</span>
                                <span class="scenario-desc">${escapeHtml(scenario.description)}</span>
                            </span>
                        </label>
                    `).join('')}
                </div>
            </fieldset>

            <button type="submit" class="process-btn" id="processBtn" disabled>
                Process Test Payment
            </button>

            <div id="status" class="status" role="status" style="display: none;"></div>
        </form>
    </main>

    <script>
        const form = document.getElementById('checkoutForm');

        // The value of the checked radio button of a group ('method' or 'scenario'), or null
        function chosen(name) {
            const input = form.querySelector('input[name="' + name + '"]:checked');
            return input ? input.value : null;
        }

        function updateProcessButton() {
            document.getElementById('processBtn').disabled = !chosen('method') || !chosen('scenario');
        }

        form.addEventListener('change', updateProcessButton);
        // A browser can restore the choices of an earlier visit when the page is reloaded
        updateProcessButton();

        // Submitting covers the button and Enter in either group of choices
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            const btn = document.getElementById('processBtn');
            const status = document.getElementById('status');
            const selectedMethod = chosen('method');
            const selectedScenario = chosen('scenario');
            if (btn.disabled || !selectedMethod || !selectedScenario) { return; }

            btn.disabled = true;
            btn.innerHTML = '<span class="loading"></span>Processing...';

            try {
                const response = await fetch('/api/payload-billing/test/process', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        providerId: ${jsString(session.id)},
                        scenarioId: selectedScenario,
                        method: selectedMethod
                    })
                });

                const result = await response.json();

                if (result.success) {
                    status.className = 'status processing';
                    status.style.display = 'block';
                    status.innerHTML = '<span class="loading"></span>';
                    status.appendChild(document.createTextNode(\`Processing payment with \${result.scenario}...\`));

                    // Poll for status updates
                    setTimeout(() => pollStatus(), result.delay ?? 1000);
                } else {
                    throw new Error(result.error || 'Failed to process payment');
                }
            } catch (error) {
                status.className = 'status error';
                status.style.display = 'block';
                status.textContent = 'Error: ' + error.message;
                btn.disabled = false;
                btn.textContent = 'Process Test Payment';
            }
        });

        async function pollStatus() {
            try {
                const response = await fetch('/api/payload-billing/test/status/' + encodeURIComponent(${jsString(session.id)}));
                const result = await response.json();

                const status = document.getElementById('status');
                const btn = document.getElementById('processBtn');

                if (result.status === 'paid') {
                    status.className = 'status success';
                    status.textContent = '✅ Payment successful! Redirecting...';
                    setTimeout(() => {
                        window.location.href = ${jsString(redirectUrl)};
                    }, 2000);
                } else if (result.status === 'failed' || result.status === 'cancelled' || result.status === 'expired') {
                    // Like Mollie and Stripe, every final outcome returns the customer to the
                    // site, so the host's return page also handles declined payments.
                    status.className = 'status error';
                    status.textContent = \`❌ Payment \${result.status}. Returning to the site...\`;
                    btn.disabled = true;
                    setTimeout(() => {
                        window.location.href = ${jsString(redirectUrl)};
                    }, 2000);
                } else if (result.status === 'pending') {
                    status.className = 'status processing';
                    status.innerHTML = '<span class="loading"></span>Payment is still pending...';
                    setTimeout(() => pollStatus(), 2000);
                }
            } catch (error) {
                console.error('[Test Provider] Failed to poll status:', error);
            }
        }

        ${testModeIndicators.consoleWarnings !== false ? `
        console.warn('[Test Provider] 🧪 TEST MODE: This is a simulated payment interface for development purposes');
        ` : ''}
    </script>
</body>
</html>`
}
