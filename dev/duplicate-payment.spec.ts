// Two payments for one invoice. An invoice records one payment, so a second payment that
// succeeds for it means the customer paid twice. The plugin used to do nothing about that
// except log a warning. Two things changed:
//
// - A new payment for an invoice that is already `paid` (or closed as `void` / `uncollectible`)
//   is refused with HTTP 400 before the provider is called, so no second checkout is started.
// - Two payments that were both started while the invoice was open can still both succeed. The
//   invoice keeps the first, the second stays `succeeded`, nothing is refunded automatically,
//   and the host's `onDuplicatePayment` hook is called: once per double payment, also when the
//   provider delivers the webhook again, and without undoing the payment when the hook throws.
//
// Own database: the config adds a Stripe provider, a provider that counts its calls, host hooks.
import type { CollectionAfterChangeHook, Payload } from 'payload'

import crypto, { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APIError, buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { DuplicatePaymentHookArgs, Invoice, Payment, PaymentProvider } from '../src/index'

import { billingPlugin } from '../src/index'
import { stripeProvider } from '../src/providers/stripe'
import { databaseAdapter, usesTransactions } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-duplicate-payment-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

const WEBHOOK_SECRET = 'whsec_duplicate_test'

let sequence = 0

/** Stands in for a real provider: starting a payment there is what a refusal has to prevent. */
const initPayment = vi.fn((_payload: Payload, payment: Partial<Payment>) => {
  payment.providerId = `counting_${process.pid}_${++sequence}`
  return payment
})
const countingProvider: PaymentProvider = { key: 'counting', initPayment }

/** What the host's hooks are told to do, per test. */
let failing: { duplicateHook?: boolean; paymentsHook?: boolean }
let duplicateCalls: DuplicatePaymentHookArgs[]
/** The payment's stored status at the moment the hook ran, read outside the request. */
let statusSeenByHook: string[]

const failPaymentsOnDemand: CollectionAfterChangeHook = ({ doc }) => {
  if (failing.paymentsHook) {
    throw new Error('host payments hook failed')
  }
  return doc
}

let payload: Payload

beforeAll(async () => {
  const config = await buildConfig({
    db: databaseAdapter({ name: 'duplicate-payment', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          payments: {
            extend: (collection) => ({
              ...collection,
              hooks: {
                ...collection.hooks,
                afterChange: [...(collection.hooks?.afterChange ?? []), failPaymentsOnDemand],
              },
            }),
          },
        },
        hooks: {
          onDuplicatePayment: async (args) => {
            duplicateCalls.push(args)
            // Without the request: this is what another connection sees, that is, what is committed
            const stored = await args.payload.findByID({ id: args.payment.id, collection: 'payments', depth: 0 })
            statusSeenByHook.push(stored.status as string)
            if (failing.duplicateHook) {
              throw new Error('host could not reach its mail server')
            }
          },
        },
        providers: [
          countingProvider,
          stripeProvider({ secretKey: 'sk_test_not_a_real_key', webhookSecret: WEBHOOK_SECRET }),
        ],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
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
  failing = {}
  duplicateCalls = []
  statusSeenByHook = []
})

const newInvoice = async (status: Invoice['status'] = 'open') =>
  (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customerInfo: { name: 'Duplicate', email: 'duplicate@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: 5000 }],
      status,
    } as any,
    depth: 0,
  })) as unknown as Invoice

/**
 * A pending Stripe payment of 50 EUR for `invoice`, written below the collection hooks: creating
 * it through the collection would call Stripe.
 */
const pendingStripePayment = async (invoice: Invoice) =>
  (await payload.db.create({
    collection: 'payments',
    data: {
      amount: 5000,
      currency: 'EUR',
      invoice: invoice.id,
      provider: 'stripe',
      providerId: `pi_duplicate_${process.pid}_${++sequence}`,
      returnToken: randomUUID(),
      status: 'pending',
      version: 1,
    },
  })) as unknown as Payment

const storedPayment = async (payment: Payment) =>
  (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment

const storedInvoice = async (invoice: Invoice) =>
  (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice

/** Delivers Stripe's `payment_intent.succeeded` for the payment, signed as Stripe signs it. */
const deliverSucceeded = (payment: Payment) => {
  const object = { id: payment.providerId, amount: payment.amount, currency: 'eur', status: 'succeeded' }
  const body = JSON.stringify({ id: `evt_${payment.providerId}`, type: 'payment_intent.succeeded', data: { object } })
  const timestamp = Math.floor(Date.now() / 1000)
  const mac = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')
  return handleEndpoints({
    config: payload.config,
    request: new Request('http://localhost/api/payload-billing/stripe/webhook', {
      body,
      headers: { 'stripe-signature': `t=${timestamp},v1=${mac}` },
      method: 'POST',
    }),
  })
}

/** An invoice with two pending payments, the first of which has been paid. */
const paidInvoiceWithSecondPayment = async () => {
  const invoice = await newInvoice()
  const first = await pendingStripePayment(invoice)
  const second = await pendingStripePayment(invoice)
  expect((await deliverSucceeded(first)).status).toBe(200)
  expect((await storedInvoice(invoice)).payment).toEqual(first.id)
  expect(duplicateCalls).toHaveLength(0)
  return { first, invoice, second }
}

const expectOneCallFor = (second: Payment, first: Payment, invoice: Invoice) => {
  expect(duplicateCalls).toHaveLength(1)
  const [call] = duplicateCalls
  expect(call.payment.id).toEqual(second.id)
  expect(call.payment.status).toBe('succeeded')
  expect(call.paidBy?.id).toEqual(first.id)
  expect(call.paidBy?.status).toBe('succeeded')
  expect(call.invoice.id).toEqual(invoice.id)
  expect(call.payload).toBe(payload)
  expect(call.req.payload).toBe(payload)
  // The hook runs when the status can no longer be rolled back
  expect(statusSeenByHook).toEqual(['succeeded'])
}

describe('a new payment for an invoice that needs no payment', () => {
  const create = (invoice: Invoice) =>
    payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', invoice: invoice.id, provider: 'counting', status: 'pending' } as any,
    })

  test.each([
    { status: 'paid' as const, message: /is already paid; another payment for it would charge the customer twice/ },
    { status: 'void' as const, message: /is void; set its status back to open/ },
    { status: 'uncollectible' as const, message: /is uncollectible; set its status back to open/ },
  ])('is refused with 400 at the invoice field when the invoice is $status, before the provider is called', async ({ message, status }) => {
    const invoice = await newInvoice()
    await payload.update({ id: invoice.id, collection: 'invoices', data: { status } as any })

    const error = await create(invoice).then(
      () => null,
      (thrown: unknown) => thrown,
    )

    expect(error).toBeInstanceOf(APIError)
    expect((error as APIError).status).toBe(400)
    expect((error as APIError).message).toMatch(message)
    expect((error as APIError).data).toEqual({ errors: [{ message: (error as APIError).message, path: 'invoice' }] })
    expect(initPayment).not.toHaveBeenCalled()
    const stored = await payload.find({ collection: 'payments', where: { invoice: { equals: invoice.id } } })
    expect(stored.totalDocs).toBe(0)
  })

  test.each(['draft', 'open'] as const)('is accepted when the invoice is %s', async (status) => {
    const invoice = await newInvoice(status)
    const payment = (await create(invoice)) as unknown as Payment
    expect(payment.status).toBe('pending')
    expect(initPayment).toHaveBeenCalledTimes(1)
  })

  test('is accepted without an invoice', async () => {
    const payment = await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', provider: 'counting', status: 'pending' } as any,
    })
    expect(payment.status).toBe('pending')
  })

  test('an update may still link an existing payment to a paid invoice', async () => {
    const invoice = await newInvoice()
    await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'paid' } as any })
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', provider: 'counting', status: 'pending' } as any,
    })) as unknown as Payment

    const linked = (await payload.update({
      id: payment.id,
      collection: 'payments',
      data: { invoice: invoice.id } as any,
      depth: 0,
    })) as unknown as Payment
    expect(linked.invoice).toEqual(invoice.id)
  })
})

describe('onDuplicatePayment', () => {
  test('is not called for the payment that pays the invoice', async () => {
    const invoice = await newInvoice()
    const payment = await pendingStripePayment(invoice)
    expect((await deliverSucceeded(payment)).status).toBe(200)
    expect((await deliverSucceeded(payment)).status).toBe(200)
    expect((await storedInvoice(invoice)).status).toBe('paid')
    expect(duplicateCalls).toHaveLength(0)
  })

  test('is called once when a second payment succeeds, and not again when the webhook is delivered again', async () => {
    const { first, invoice, second } = await paidInvoiceWithSecondPayment()

    expect((await deliverSucceeded(second)).status).toBe(200)
    expectOneCallFor(second, first, invoice)

    // Nothing is refunded or undone: the second payment is collected money, and the invoice
    // keeps the payment that paid it
    expect((await storedPayment(second)).status).toBe('succeeded')
    const paid = await storedInvoice(invoice)
    expect(paid.status).toBe('paid')
    expect(paid.payment).toEqual(first.id)
    const refunds = await payload.find({ collection: 'refunds', where: { payment: { equals: second.id } } })
    expect(refunds.totalDocs).toBe(0)

    expect((await deliverSucceeded(second)).status).toBe(200)
    expect((await deliverSucceeded(first)).status).toBe(200)
    expect(duplicateCalls).toHaveLength(1)
  })

  test('is called once in total when the first delivery fails and the provider delivers again', async () => {
    const { first, invoice, second } = await paidInvoiceWithSecondPayment()

    failing = { paymentsHook: true }
    expect((await deliverSucceeded(second)).status).toBe(500)
    if (usesTransactions) {
      // The status write was rolled back, so there is no double payment to report yet: a hook
      // that refunded now would refund a payment the database says was never paid
      expect((await storedPayment(second)).status).toBe('pending')
      expect(duplicateCalls).toHaveLength(0)
    } else {
      // The status was stored before the host's hook threw, and it stays
      expect((await storedPayment(second)).status).toBe('succeeded')
      expect(duplicateCalls).toHaveLength(1)
    }

    failing = {}
    expect((await deliverSucceeded(second)).status).toBe(200)
    expect((await storedPayment(second)).status).toBe('succeeded')
    expectOneCallFor(second, first, invoice)

    expect((await deliverSucceeded(second)).status).toBe(200)
    expect(duplicateCalls).toHaveLength(1)
  })

  test('a hook that throws leaves the payment succeeded, the webhook acknowledged, and is not called again', async () => {
    const { first, invoice, second } = await paidInvoiceWithSecondPayment()

    failing = { duplicateHook: true }
    expect((await deliverSucceeded(second)).status).toBe(200)
    expect((await storedPayment(second)).status).toBe('succeeded')
    expect((await storedInvoice(invoice)).payment).toEqual(first.id)
    expect(duplicateCalls).toHaveLength(1)

    failing = {}
    expect((await deliverSucceeded(second)).status).toBe(200)
    expect(duplicateCalls).toHaveLength(1)
  })

  test('is called when the second payment is marked succeeded by an update instead of a webhook', async () => {
    const { first, invoice, second } = await paidInvoiceWithSecondPayment()

    await payload.update({ id: second.id, collection: 'payments', data: { status: 'succeeded' } as any })
    expectOneCallFor(second, first, invoice)
  })

  test('is called for a closed invoice that already records a payment', async () => {
    const invoice = await newInvoice()
    const first = await pendingStripePayment(invoice)
    const second = await pendingStripePayment(invoice)
    await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'void' } as any })

    // The first late payment is recorded on the void invoice, which is no double payment
    expect((await deliverSucceeded(first)).status).toBe(200)
    const recorded = await storedInvoice(invoice)
    expect(recorded.status).toBe('void')
    expect(recorded.payment).toEqual(first.id)
    expect(duplicateCalls).toHaveLength(0)

    expect((await deliverSucceeded(second)).status).toBe(200)
    expectOneCallFor(second, first, invoice)
    expect((await storedInvoice(invoice)).payment).toEqual(first.id)
  })

  test('gets paidBy as it is stored, so a host can see that the first payment was refunded meanwhile', async () => {
    const { first, second } = await paidInvoiceWithSecondPayment()
    await payload.update({ id: first.id, collection: 'payments', data: { status: 'refunded' } as any })

    expect((await deliverSucceeded(second)).status).toBe(200)
    expect(duplicateCalls).toHaveLength(1)
    expect(duplicateCalls[0].paidBy?.status).toBe('refunded')
  })
})

describe('finding double payments without the hook', () => {
  // The query the documentation gives (docs/payments.md, "Two payments for one invoice")
  const findDoublePayments = async () => {
    const { docs } = await payload.find({
      collection: 'payments',
      depth: 1,
      pagination: false,
      where: {
        and: [
          { status: { in: ['succeeded', 'partially_refunded'] } },
          { 'invoice.payment': { exists: true } },
        ],
      },
    })
    const idOf = (value: unknown) => (typeof value === 'object' && value !== null ? (value as { id: unknown }).id : value)
    return docs.filter(
      (payment) => typeof payment.invoice === 'object' && payment.invoice !== null && idOf((payment.invoice as Invoice).payment) !== payment.id,
    )
  }

  test('lists the second payment of an invoice and not the one that paid it', async () => {
    const { first, second } = await paidInvoiceWithSecondPayment()
    const before = (await findDoublePayments()).map((payment) => payment.id)
    expect(before).not.toContain(first.id)
    expect(before).not.toContain(second.id)

    expect((await deliverSucceeded(second)).status).toBe(200)

    const after = (await findDoublePayments()).map((payment) => payment.id)
    expect(after).toContain(second.id)
    expect(after).not.toContain(first.id)
  })
})
