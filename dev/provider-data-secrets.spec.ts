// What ends up in a payment's `providerData`, per provider and per write (creation, webhook,
// sync, refund), and that the payment's return token is never part of it.
//
// `providerData` is a JSON field. Field access and the field rules of other plugins hide named
// fields and cannot look inside JSON, so a host that hides `returnToken` still hands the token
// out when a provider's answer repeats it. The answers that do:
//
// - Mollie's payment object has the `redirectUrl` it was created with;
// - a Stripe PaymentIntent that waits for a redirect has the confirmation's `return_url` in
//   `next_action`, next to a redirect URL that carries a client secret of its own;
// - the test provider used to copy the whole payment document;
// - a provider of the host's own can store anything.
//
// Runs against a real Payload with its own database. Mollie's client and Stripe's client are
// stand-ins that answer with objects shaped like the real API responses, so no request leaves
// the process.
import type { Payload } from 'payload'

import crypto from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload } from 'payload'
import Stripe from 'stripe'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mollie = {
  paymentRefunds: { create: vi.fn(), page: vi.fn() },
  payments: { create: vi.fn(), get: vi.fn() },
}
vi.mock('@mollie/api-client', () => ({ default: () => mollie }))

import type { Payment, PaymentProvider, Refund } from '../src/index'

import { billingPlugin, redactProviderData, refundPayment, syncPaymentFromProvider, testProvider } from '../src/index'
import { mollieProvider } from '../src/providers/mollie'
import { stripeProvider } from '../src/providers/stripe'
import { databaseAdapter } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-provider-data-secrets-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

const WEBHOOK_SECRET = 'whsec_test_signing_secret'
// Where the provider keeps its Stripe client on the Payload instance (see its onInit)
const STRIPE_SYMBOL = Symbol.for('@xtr-dev/payload-billing/stripe')
// `webhooks` is the real SDK's, so the handler verifies a real signature
const stripe = {
  paymentIntents: { create: vi.fn(), retrieve: vi.fn() },
  webhooks: new Stripe('sk_test_not_a_real_key').webhooks,
}

const RETURN_URL = 'https://shop.example/return?token={returnToken}'

/** A provider of the host's own that stores everything it knows about the payment. */
const customProvider: PaymentProvider = {
  key: 'custom',
  initPayment: (_payload, payment) => {
    payment.providerId = `custom_${crypto.randomUUID()}`
    payment.providerData = {
      provider: 'custom',
      raw: {
        links: [{ href: payment.redirectUrl, rel: 'return' }],
        returnToken: payment.returnToken,
        status: 'open',
      },
      timestamp: new Date().toISOString(),
    }
    return payment
  },
}

let payload: Payload
let sequence = 0

beforeAll(async () => {
  const config = await buildConfig({
    db: databaseAdapter({ name: 'provider-data-secrets', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        providers: [
          testProvider({ enabled: true, testModeIndicators: { consoleWarnings: false } }),
          mollieProvider({ apiKey: 'test_not_a_real_key' }),
          stripeProvider({ secretKey: 'sk_test_not_a_real_key', webhookSecret: WEBHOOK_SECRET }),
          customProvider,
        ],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
  // Replaces the client onInit made, which would call api.stripe.com
  ;(payload as any)[STRIPE_SYMBOL] = stripe
})

afterAll(async () => {
  try {
    await payload.db.destroy?.()
  } finally {
    await Promise.all([
      rm(sqlitePath, { force: true }),
      rm(`${sqlitePath}-wal`, { force: true }),
      rm(`${sqlitePath}-shm`, { force: true }),
    ])
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  mollie.paymentRefunds.page.mockResolvedValue([])
})

const handler = (endpointPath: string) =>
  payload.config.endpoints.find((endpoint) => endpoint.path === endpointPath)!.handler as (req: any) => Promise<Response>

const newPayment = async (provider: string) =>
  (await payload.create({
    collection: 'payments',
    data: { amount: 5000, currency: 'EUR', description: 'Order 12', provider, redirectUrl: RETURN_URL } as any,
    depth: 0,
  })) as unknown as Payment

const stored = async (payment: Payment) =>
  (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment

/** The payment has a token, its named fields carry it, and its provider data does not. */
const expectTokenOnlyInNamedFields = (payment: Payment) => {
  const token = payment.returnToken!
  expect(token).toMatch(/^[0-9a-f]{32}$/)
  expect(payment.redirectUrl).toBe(`https://shop.example/return?token=${token}`)
  expect(JSON.stringify(payment.providerData)).not.toContain(token)
}

describe('redactProviderData', () => {
  const token = 'a'.repeat(32)

  test('replaces the token at any depth and leaves the input and everything else alone', () => {
    const createdAt = new Date('2026-01-01T00:00:00Z')
    const input = {
      createdAt,
      links: [{ href: `https://shop.example/return?token=${token}&again=${token}` }, 7, null],
      raw: { amount: 5000, paid: false, returnToken: token },
    }
    const copy = structuredClone(input)

    expect(redactProviderData(input, { returnToken: token })).toEqual({
      createdAt,
      links: [{ href: 'https://shop.example/return?token={returnToken}&again={returnToken}' }, 7, null],
      raw: { amount: 5000, paid: false, returnToken: '{returnToken}' },
    })
    expect(input).toEqual(copy)
  })

  test('returns the data as it is for a payment without a token', () => {
    const input = { raw: { url: 'https://shop.example/return' } }
    expect(redactProviderData(input, {})).toBe(input)
    expect(redactProviderData(input, { returnToken: null })).toBe(input)
    expect(redactProviderData(null, { returnToken: token })).toBeNull()
  })
})

describe('test provider', () => {
  const processScenario = async (payment: Payment, scenarioId: string) => {
    const response = await handler('/payload-billing/test/process')({
      json: () => Promise.resolve({ method: 'ideal', providerId: payment.providerId, scenarioId }),
      payload,
    })
    expect(response.status).toBe(200)
    const deadline = Date.now() + 20_000
    for (;;) {
      const status = await handler('/payload-billing/test/status/:id')({
        payload,
        url: `http://localhost/api/payload-billing/test/status/${payment.providerId}`,
      })
      if (((await status.json()) as { status: string }).status !== 'pending') {return}
      if (Date.now() > deadline) {throw new Error(`Scenario ${scenarioId} was not processed in time`)}
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  test('stores a description of the checkout at creation', async () => {
    const payment = await newPayment('test')

    expectTokenOnlyInNamedFields(payment)
    expect(Object.keys((payment.providerData as any).raw).sort()).toEqual([
      'amount', 'currency', 'description', 'id', 'methods', 'paymentUrl', 'scenarios', 'status', 'testMode',
    ])
  })

  test('stores the outcome of a scenario without copying the payment document', async () => {
    const payment = await newPayment('test')
    await processScenario(payment, 'instant-success')

    const after = await stored(payment)
    expect(after.status).toBe('succeeded')
    expectTokenOnlyInNamedFields(after)
    // Before, `raw` was the payment document with these keys laid over it, so it also had
    // `returnToken`, `redirectUrl`, `metadata`, `invoice` and the rest.
    expect((after.providerData as any).raw).toEqual({
      id: payment.providerId,
      amount: 5000,
      currency: 'EUR',
      description: 'Order 12',
      method: 'ideal',
      processedAt: expect.any(String),
      scenario: 'Instant Success',
      status: 'paid',
      testMode: true,
    })
  })

  test('stores a refund without anything of the payment', async () => {
    const payment = await newPayment('test')
    await processScenario(payment, 'instant-success')

    const refund = (await refundPayment(payload, { paymentId: payment.id })) as Refund
    expect((refund.providerData as any).raw).toEqual({
      id: refund.providerId,
      scenario: 'refund-success',
      status: 'succeeded',
      testMode: true,
    })
  })
})

describe('Mollie', () => {
  /** Mollie's payment object: it repeats the `redirectUrl` and `webhookUrl` it was created with. */
  const molliePayment = (id: string, urls: { redirectUrl?: string; webhookUrl?: string }, over: Record<string, unknown> = {}) => ({
    id,
    _links: {
      checkout: { href: `https://www.mollie.com/checkout/select-method/${id.slice(3)}`, type: 'text/html' },
      dashboard: { href: `https://www.mollie.com/dashboard/org_1/payments/${id}`, type: 'text/html' },
      documentation: { href: 'https://docs.mollie.com/reference/create-payment', type: 'text/html' },
      self: { href: `https://api.mollie.com/v2/payments/${id}`, type: 'application/hal+json' },
    },
    amount: { currency: 'EUR', value: '50.00' },
    createdAt: '2026-12-12T10:00:00+00:00',
    description: 'Order 12',
    expiresAt: '2026-12-12T10:15:00+00:00',
    isCancelable: false,
    metadata: null,
    method: null,
    mode: 'test',
    profileId: 'pfl_QkEhN94Ba',
    redirectUrl: urls.redirectUrl,
    resource: 'payment',
    sequenceType: 'oneoff',
    status: 'open',
    webhookUrl: urls.webhookUrl,
    ...over,
  })

  /** What Mollie adds to the payment object once the payment is paid. */
  const paid = {
    amountRefunded: { currency: 'EUR', value: '0.00' },
    amountRemaining: { currency: 'EUR', value: '50.00' },
    countryCode: 'NL',
    details: { consumerAccount: 'NL55INGB0000000000', consumerBic: 'INGBNL2A', consumerName: 'T. TEST' },
    method: 'ideal',
    paidAt: '2026-12-12T10:02:00+00:00',
    status: 'paid',
  }

  /** A Mollie payment created through the collection, plus the URLs Mollie was sent. */
  const newMolliePayment = async () => {
    const id = `tr_${process.pid}x${++sequence}`
    mollie.payments.create.mockImplementationOnce((params: { redirectUrl: string; webhookUrl: string }) =>
      Promise.resolve(molliePayment(id, params)),
    )
    const payment = await newPayment('mollie')
    const sent = mollie.payments.create.mock.calls.at(-1)![0] as { redirectUrl: string; webhookUrl: string }
    return { payment, sent }
  }

  test('sends Mollie the token in the redirect URL and stores the answer with the placeholder', async () => {
    const { payment, sent } = await newMolliePayment()

    expect(sent.redirectUrl).toBe(`https://shop.example/return?token=${payment.returnToken}`)
    expectTokenOnlyInNamedFields(payment)
    // The provider's answer is stored as it came (not under `raw`), with only the token replaced
    expect(payment.providerData).toEqual(
      molliePayment(String(payment.providerId), { redirectUrl: RETURN_URL, webhookUrl: sent.webhookUrl }),
    )
    expect(payment.checkoutUrl).toBe((payment.providerData as any)._links.checkout.href)
    expectTokenOnlyInNamedFields(await stored(payment))
  })

  test('stores what the webhook reads from Mollie with the placeholder', async () => {
    const { payment, sent } = await newMolliePayment()
    mollie.payments.get.mockResolvedValue(molliePayment(String(payment.providerId), sent, paid))

    const response = await handler('/payload-billing/mollie/webhook')({
      payload,
      text: () => Promise.resolve(`id=${payment.providerId}`),
    })
    expect(response.status).toBe(200)

    const after = await stored(payment)
    expect(after.status).toBe('succeeded')
    expectTokenOnlyInNamedFields(after)
    expect(after.providerData).toEqual({
      ...molliePayment(String(payment.providerId), { redirectUrl: RETURN_URL, webhookUrl: sent.webhookUrl }, paid),
      webhookProcessedAt: expect.any(String),
    })
  })

  test('stores what a sync reads from Mollie with the placeholder', async () => {
    const { payment, sent } = await newMolliePayment()
    mollie.payments.get.mockResolvedValue(molliePayment(String(payment.providerId), sent, { status: 'pending' }))

    const after = await syncPaymentFromProvider(payload, payment.id)
    expect(after.status).toBe('pending')
    expectTokenOnlyInNamedFields(after)
    expect(after.providerData).toMatchObject({ redirectUrl: RETURN_URL, status: 'pending', webhookUrl: sent.webhookUrl })
  })

  test('stores a refund as Mollie reports it, which has nothing of the payment but its id', async () => {
    const { payment, sent } = await newMolliePayment()
    mollie.payments.get.mockResolvedValue(molliePayment(String(payment.providerId), sent, paid))
    await syncPaymentFromProvider(payload, payment.id)

    const mollieRefund = {
      id: 're_4qqhO89gsT',
      _links: {
        payment: { href: `https://api.mollie.com/v2/payments/${payment.providerId}`, type: 'application/hal+json' },
        self: { href: `https://api.mollie.com/v2/payments/${payment.providerId}/refunds/re_4qqhO89gsT`, type: 'application/hal+json' },
      },
      amount: { currency: 'EUR', value: '50.00' },
      createdAt: '2026-12-12T11:00:00+00:00',
      description: 'Refund',
      paymentId: payment.providerId,
      resource: 'refund',
      status: 'pending',
    }
    mollie.paymentRefunds.create.mockImplementation((params: { metadata: unknown }) =>
      Promise.resolve({ ...mollieRefund, metadata: params.metadata }),
    )

    const refund = (await refundPayment(payload, { paymentId: payment.id })) as Refund
    expect(refund.status).toBe('processing')
    expect(refund.providerData).toMatchObject({ provider: 'mollie', raw: mollieRefund })
    expect(JSON.stringify(refund.providerData)).not.toContain(payment.returnToken)
  })
})

describe('Stripe', () => {
  /** A PaymentIntent as Stripe's API returns it to a secret key, `client_secret` included. */
  const paymentIntent = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    amount: 5000,
    amount_capturable: 0,
    amount_received: 0,
    automatic_payment_methods: { allow_redirects: 'always', enabled: true },
    capture_method: 'automatic',
    client_secret: `${id}_secret_s3cr3t`,
    confirmation_method: 'automatic',
    created: 1797069600,
    currency: 'eur',
    description: 'Order 12',
    last_payment_error: null,
    latest_charge: null,
    livemode: false,
    metadata: {},
    next_action: null,
    object: 'payment_intent',
    payment_method: null,
    payment_method_types: ['card', 'ideal'],
    status: 'requires_payment_method',
    ...over,
  })

  /** A Stripe payment created through the collection. */
  const newStripePayment = async () => {
    const id = `pi_secrets_${process.pid}_${++sequence}`
    stripe.paymentIntents.create.mockResolvedValueOnce(paymentIntent(id))
    return await newPayment('stripe')
  }

  const deliver = async (type: string, object: Record<string, unknown>) => {
    const body = JSON.stringify({ id: `evt_${++sequence}`, type, data: { object }, object: 'event' })
    const timestamp = Math.floor(Date.now() / 1000)
    const mac = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')
    const response = await handler('/payload-billing/stripe/webhook')({
      headers: new Headers({ 'stripe-signature': `t=${timestamp},v1=${mac}` }),
      payload,
      text: () => Promise.resolve(body),
    })
    expect(response.status).toBe(200)
  }

  test('does not send Stripe the return URL, and stores the PaymentIntent with its client secret', async () => {
    const payment = await newStripePayment()

    expect(JSON.stringify(stripe.paymentIntents.create.mock.calls[0])).not.toContain(payment.returnToken)
    expectTokenOnlyInNamedFields(payment)
    // The checkout in the README reads the client secret from here, so it is kept
    expect(payment.providerData).toEqual({
      provider: 'stripe',
      raw: paymentIntent(String(payment.providerId)),
      timestamp: expect.any(String),
    })
  })

  test('stores the PaymentIntent of a webhook event with its client secret', async () => {
    const payment = await newStripePayment()
    const succeeded = paymentIntent(String(payment.providerId), {
      amount_received: 5000,
      latest_charge: 'ch_3PxSecrets',
      payment_method: 'pm_1PxSecrets',
      status: 'succeeded',
    })
    await deliver('payment_intent.succeeded', succeeded)

    const after = await stored(payment)
    expect(after.status).toBe('succeeded')
    expectTokenOnlyInNamedFields(after)
    expect((after.providerData as any).raw).toEqual(succeeded)
  })

  test('a sync of a PaymentIntent that waits for a redirect keeps only the type of next_action', async () => {
    const payment = await newStripePayment()
    // After stripe.confirmPayment({ confirmParams: { return_url: payment.redirectUrl } }) for a
    // payment method that redirects (iDEAL, a card with 3D Secure in redirect mode)
    const waiting = paymentIntent(String(payment.providerId), {
      next_action: {
        redirect_to_url: {
          return_url: payment.redirectUrl,
          url: 'https://hooks.stripe.com/redirect/authenticate/src_1PxSecrets?client_secret=src_client_secret_r3d1r3ct&source_redirect_slug=test_YWNjdF8x',
        },
        type: 'redirect_to_url',
      },
      payment_method: 'pm_1PxSecrets',
      status: 'requires_action',
    })
    stripe.paymentIntents.retrieve.mockResolvedValue(waiting)

    const after = await syncPaymentFromProvider(payload, payment.id)
    expect(after.status).toBe('pending')
    expectTokenOnlyInNamedFields(after)
    expect(JSON.stringify(after.providerData)).not.toContain('src_client_secret_r3d1r3ct')
    expect((after.providerData as any).raw).toEqual({ ...waiting, next_action: { type: 'redirect_to_url' } })
  })

  test('a sync of a PaymentIntent that waits for Stripe.js keeps only the type of next_action', async () => {
    const payment = await newStripePayment()
    const waiting = paymentIntent(String(payment.providerId), {
      next_action: {
        type: 'use_stripe_sdk',
        use_stripe_sdk: {
          source: 'src_1PxSecrets',
          stripe_js: 'https://hooks.stripe.com/redirect/authenticate/src_1PxSecrets?client_secret=src_client_secret_sdk',
          type: 'three_d_secure_redirect',
        },
      },
      status: 'requires_action',
    })
    stripe.paymentIntents.retrieve.mockResolvedValue(waiting)

    const after = await syncPaymentFromProvider(payload, payment.id)
    expect((after.providerData as any).raw.next_action).toEqual({ type: 'use_stripe_sdk' })
    expect(JSON.stringify(after.providerData)).not.toContain('src_client_secret_sdk')
  })

  test('stores the charge of charge.refunded, which has neither the token nor a client secret', async () => {
    const payment = await newStripePayment()
    await deliver('payment_intent.succeeded', paymentIntent(String(payment.providerId), { status: 'succeeded' }))

    const charge = {
      id: 'ch_3PxSecrets',
      amount: 5000,
      amount_captured: 5000,
      amount_refunded: 5000,
      billing_details: { address: { country: 'NL' }, email: 'customer@example.com', name: 'T. Test' },
      captured: true,
      currency: 'eur',
      object: 'charge',
      paid: true,
      payment_intent: payment.providerId,
      payment_method: 'pm_1PxSecrets',
      payment_method_details: { card: { brand: 'visa', last4: '4242' }, type: 'card' },
      receipt_url: 'https://pay.stripe.com/receipts/payment/CAcaFwoVYWNjdF8x',
      refunded: true,
      status: 'succeeded',
    }
    await deliver('charge.refunded', charge)

    const after = await stored(payment)
    expect(after.status).toBe('refunded')
    expectTokenOnlyInNamedFields(after)
    expect((after.providerData as any).raw).toEqual(charge)
  })
})

describe("a provider of the host's own", () => {
  test('has the token replaced in what its initPayment stores', async () => {
    const payment = await newPayment('custom')

    expectTokenOnlyInNamedFields(payment)
    expect((payment.providerData as any).raw).toEqual({
      links: [{ href: RETURN_URL, rel: 'return' }],
      returnToken: '{returnToken}',
      status: 'open',
    })
  })

  test('has the token replaced in what its webhook stores with payload.update', async () => {
    const payment = await newPayment('custom')
    await payload.update({
      id: payment.id,
      collection: 'payments',
      data: {
        providerData: { provider: 'custom', raw: { returnUrl: payment.redirectUrl, status: 'paid' } },
        status: 'succeeded',
      } as any,
    })

    const after = await stored(payment)
    expectTokenOnlyInNamedFields(after)
    expect((after.providerData as any).raw).toEqual({ returnUrl: RETURN_URL, status: 'paid' })
  })
})

describe('a payment stored by an earlier version', () => {
  test('keeps the token in its provider data until the data is saved again', async () => {
    const payment = await newPayment('custom')
    const token = payment.returnToken!
    // Written past the collection's hooks, the way 0.13.0 left a Mollie payment
    const old = { redirectUrl: payment.redirectUrl, status: 'open' }
    await payload.db.updateOne({ id: payment.id, collection: 'payments', data: { providerData: old } } as any)

    const before = await stored(payment)
    expect(JSON.stringify(before.providerData)).toContain(token)

    // The clean-up UPGRADING.md gives
    await payload.update({
      id: payment.id,
      collection: 'payments',
      data: { providerData: redactProviderData(before.providerData, before) } as any,
    })

    const after = await stored(payment)
    expectTokenOnlyInNamedFields(after)
    expect(after.providerData).toEqual({ redirectUrl: RETURN_URL, status: 'open' })
    expect(after.status).toBe(before.status)
  })
})
