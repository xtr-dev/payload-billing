// The Stripe provider's syncPayment, which `syncPaymentFromProvider` and the expiry sweep call:
// it retrieves the payment's PaymentIntent and stores its status the way the webhook stores the
// one of an event. Runs against a real Payload with its own database and a stand-in for the
// Stripe client, so no request leaves the process.
//
// - every PaymentIntent status ends as the payment status the webhook would give it, and an
//   intent whose last attempt was declined is `failed` although Stripe reports it as
//   `requires_payment_method`;
// - the answer is `true` whenever the status was stored, also when it did not change, because
//   the expiry sweep cancels only after a `true`;
// - a paid PaymentIntent settles the invoice, and does not undo a refund status;
// - an authorised PaymentIntent that waits for capture is `pending` and leaves the invoice open.
import type { Payload } from 'payload'

import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { Invoice, Payment } from '../src/index'

import { billingPlugin, syncPaymentFromProvider } from '../src/index'
import { useBillingPlugin } from '../src/plugin/index'
import { stripeProvider } from '../src/providers/stripe'
import { databaseAdapter } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-stripe-sync-payment-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

// Where the provider keeps its Stripe client on the Payload instance (see its onInit)
const STRIPE_SYMBOL = Symbol.for('@xtr-dev/payload-billing/stripe')

const stripe = { customers: { create: vi.fn() }, paymentIntents: { cancel: vi.fn(), create: vi.fn(), retrieve: vi.fn() } }

let payload: Payload
let sequence = 0

beforeAll(async () => {
  const config = await buildConfig({
    db: databaseAdapter({ name: 'stripe-sync-payment', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ providers: [stripeProvider({ secretKey: 'sk_test_not_a_real_key' })] })],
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
})

const newInvoice = async () =>
  (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customerInfo: { name: 'Sync', email: 'sync@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: 5000 }],
      status: 'open',
    } as any,
    depth: 0,
  })) as unknown as Invoice

/** A Stripe payment as `initPayment` leaves it, created through the collection. */
const newPayment = async (invoice?: Invoice) => {
  const id = `pi_sync_${process.pid}_${++sequence}`
  stripe.paymentIntents.create.mockResolvedValueOnce({
    id,
    amount: 5000,
    client_secret: `${id}_secret_abc`,
    currency: 'eur',
    status: 'requires_payment_method',
  })
  return (await payload.create({
    collection: 'payments',
    data: { amount: 5000, currency: 'EUR', invoice: invoice?.id, provider: 'stripe' } as any,
    depth: 0,
  })) as unknown as Payment
}

/** What Stripe answers when the payment's PaymentIntent is retrieved. */
const stripeReports = (payment: Payment, intent: Record<string, unknown>) => {
  stripe.paymentIntents.retrieve.mockResolvedValue({
    id: payment.providerId,
    amount: 5000,
    client_secret: `${payment.providerId}_secret_abc`,
    currency: 'eur',
    last_payment_error: null,
    ...intent,
  })
}

const stored = async (payment: Payment) =>
  (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment

const sync = (payment: Payment) => {
  const pluginConfig = useBillingPlugin(payload)!.config
  const provider = pluginConfig.providers!.find((candidate) => candidate?.key === 'stripe')!
  return provider.syncPayment!(payload, pluginConfig, payment)
}

describe('stripe syncPayment', () => {
  test.each([
    ['requires_payment_method', 'pending'],
    ['requires_confirmation', 'pending'],
    ['requires_action', 'pending'],
    ['processing', 'processing'],
    ['succeeded', 'succeeded'],
    ['canceled', 'canceled'],
    // Authorised and waiting for the host to capture: no money has moved, so not succeeded,
    // and nothing went wrong, so not failed. The plugin's own PaymentIntents capture
    // automatically; a host reaches this status by switching one to manual capture.
    ['requires_capture', 'pending'],
  ] as const)('stores a PaymentIntent that is %s as %s and answers true', async (stripeStatus, status) => {
    const payment = await newPayment()
    stripeReports(payment, { status: stripeStatus })

    expect(await sync(payment)).toBe(true)

    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledWith(payment.providerId)
    const after = await stored(payment)
    expect(after.status).toBe(status)
    expect(after.providerData).toMatchObject({
      provider: 'stripe',
      raw: { id: payment.providerId, status: stripeStatus },
      timestamp: expect.any(String),
    })
  })

  test('stores a PaymentIntent whose last attempt was declined as failed', async () => {
    const payment = await newPayment()
    stripeReports(payment, {
      last_payment_error: { code: 'card_declined', message: 'Your card was declined.', type: 'card_error' },
      status: 'requires_payment_method',
    })

    expect(await sync(payment)).toBe(true)

    expect((await stored(payment)).status).toBe('failed')
  })

  test('a declined attempt the customer is retrying is pending, not failed', async () => {
    const payment = await newPayment()
    // Stripe keeps the error until the next confirmation; in requires_action that confirmation
    // has happened and the customer is in 3D Secure
    stripeReports(payment, {
      last_payment_error: { code: 'card_declined', type: 'card_error' },
      status: 'requires_action',
    })

    expect(await sync(payment)).toBe(true)

    expect((await stored(payment)).status).toBe('pending')
  })

  test('a paid PaymentIntent settles the invoice', async () => {
    const invoice = await newInvoice()
    const payment = await newPayment(invoice)
    stripeReports(payment, { status: 'succeeded' })

    expect(await sync(payment)).toBe(true)

    const paid = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(paid.status).toBe('paid')
    expect(paid.payment).toEqual(payment.id)
  })

  test('an authorised PaymentIntent leaves the invoice open until Stripe reports the capture', async () => {
    const invoice = await newInvoice()
    const payment = await newPayment(invoice)
    const storedInvoice = async () =>
      (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice

    stripeReports(payment, { amount_capturable: 5000, status: 'requires_capture' })
    expect(await sync(payment)).toBe(true)

    expect((await stored(payment)).status).toBe('pending')
    const open = await storedInvoice()
    expect(open.status).toBe('open')
    expect(open.payment ?? null).toBeNull()

    // The host captured the PaymentIntent
    stripeReports(payment, { amount_capturable: 0, amount_received: 5000, status: 'succeeded' })
    expect(await sync(await stored(payment))).toBe(true)

    expect((await stored(payment)).status).toBe('succeeded')
    const paid = await storedInvoice()
    expect(paid.status).toBe('paid')
    expect(paid.payment).toEqual(payment.id)
  })

  test.each(['refunded', 'partially_refunded'] as const)(
    'keeps the status %s of a payment whose PaymentIntent still reads succeeded',
    async (refundStatus) => {
      const payment = await newPayment()
      await payload.db.updateOne({ id: payment.id, collection: 'payments', data: { status: refundStatus } })
      stripeReports(payment, { status: 'succeeded' })

      expect(await sync(await stored(payment))).toBe(true)

      expect((await stored(payment)).status).toBe(refundStatus)
    },
  )

  test('answers false and changes nothing when the reported status may not replace the stored one', async () => {
    const payment = await newPayment()
    await payload.db.updateOne({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } })
    stripeReports(payment, { status: 'canceled' })

    expect(await sync(await stored(payment))).toBe(false)

    expect((await stored(payment)).status).toBe('succeeded')
  })

  test('throws what Stripe throws and leaves the payment as it was', async () => {
    const payment = await newPayment()
    stripe.paymentIntents.retrieve.mockRejectedValue(new Error(`No such payment_intent: '${payment.providerId}'`))

    await expect(sync(payment)).rejects.toThrow('No such payment_intent')

    expect((await stored(payment)).status).toBe('pending')
  })

  test('refuses a payment without a PaymentIntent id before asking Stripe', async () => {
    const payment = await newPayment()

    await expect(sync({ ...payment, providerId: null } as unknown as Payment)).rejects.toThrow(
      'has no Stripe PaymentIntent id',
    )
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled()
  })

  test('never cancels or creates anything at Stripe', async () => {
    const payment = await newPayment()
    stripe.paymentIntents.create.mockClear()
    stripeReports(payment, { status: 'requires_payment_method' })

    await sync(payment)

    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled()
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled()
  })
})

describe('syncPaymentFromProvider with a Stripe payment', () => {
  test('returns the payment with the status Stripe reports', async () => {
    const invoice = await newInvoice()
    const payment = await newPayment(invoice)
    stripeReports(payment, { status: 'succeeded' })

    const synced = await syncPaymentFromProvider(payload, payment.id)

    expect(synced.id).toEqual(payment.id)
    expect(synced.status).toBe('succeeded')
  })

  test('rejects when Stripe cannot be asked', async () => {
    const payment = await newPayment()
    stripe.paymentIntents.retrieve.mockRejectedValue(new Error('Stripe is unreachable'))

    await expect(syncPaymentFromProvider(payload, payment.id)).rejects.toThrow('Stripe is unreachable')
  })
})

describe('stripe syncPayment of a first payment', () => {
  test('stores the customer and the payment method once it succeeds, and nothing before', async () => {
    stripe.customers.create.mockResolvedValue({ id: 'cus_sync' })
    stripe.paymentIntents.create.mockResolvedValueOnce({ id: `pi_first_${process.pid}`, amount: 5000, client_secret: 's', currency: 'eur', status: 'requires_payment_method' })
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', provider: 'stripe', recurring: { mode: 'first' } } as any,
      depth: 0,
    })) as unknown as Payment
    expect(payment.recurring).toMatchObject({ customerId: 'cus_sync', mode: 'first' })

    stripeReports(payment, { customer: 'cus_sync', payment_method: 'pm_saved', status: 'processing' })
    await sync(payment)
    expect((await stored(payment)).recurring?.mandateId ?? null).toBeNull()

    stripeReports(payment, { customer: 'cus_sync', payment_method: 'pm_saved', status: 'succeeded' })
    await sync(await stored(payment))
    const after = await stored(payment)
    expect(after.status).toBe('succeeded')
    expect(after.recurring).toMatchObject({ customerId: 'cus_sync', mandateId: 'pm_saved', mode: 'first' })
  })
})
