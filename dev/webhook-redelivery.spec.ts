// A provider takes a 2xx answer to a webhook as "delivered" and never sends that event again.
// When acting on an accepted event fails on this side (a host hook throws, a write fails, Mollie
// cannot be asked for the payment), the handlers therefore answer 500, and Stripe and Mollie
// deliver the event again later.
//
// That only works when an event can be handled twice. These tests fail the first delivery at
// each stage (the payment's status write, the invoice update, the refund sync), deliver the
// event again, and check that everything is applied exactly once: one fulfilment job, one
// transition of the invoice to paid with its paid date kept, one document and one host callback
// per refund. A third delivery of the same event changes nothing.
//
// Requests that are refused or concern nothing known keep their answers: 400 for a bad
// signature, 200 for a payment the plugin does not have.
//
// Own database: the config adds Stripe and Mollie providers, host hooks and a job task.
import type { CollectionAfterChangeHook, CollectionBeforeChangeHook, Payload } from 'payload'

import crypto, { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mollie = {
  paymentRefunds: { create: vi.fn(), page: vi.fn() },
  payments: { create: vi.fn(), get: vi.fn() },
}
vi.mock('@mollie/api-client', () => ({ default: () => mollie }))

import type { Invoice, Payment, Refund } from '../src/index'

import { billingPlugin } from '../src/index'
import { mollieProvider } from '../src/providers/mollie'
import { stripeProvider } from '../src/providers/stripe'
import { databaseAdapter, usesTransactions } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-webhook-redelivery-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

const WEBHOOK_SECRET = 'whsec_redelivery_test'
const PAID = ['succeeded', 'partially_refunded', 'refunded']

/** What the host hooks below are told to break, per test. */
let failing: { invoices?: boolean; payments?: boolean; refundProviderId?: string }
/** How often an invoice went from not paid to paid, as a host hook that sends a receipt sees it. */
let invoicePaidTransitions: number
let refundSucceededCalls: Refund['id'][]

// The hook the README tells a host to add: queue the fulfilment once, when the payment is paid
const queueFulfilment: CollectionAfterChangeHook = async ({ doc, operation, previousDoc, req }) => {
  if (failing.payments) {
    throw new Error('host payments hook failed')
  }
  const wasPaid = operation === 'update' && PAID.includes(previousDoc?.status)
  if (doc.status !== 'succeeded' || wasPaid) {return doc}
  await req.payload.jobs.queue({ input: { paymentId: doc.id }, req, task: 'fulfilOrder' as never })
  return doc
}

const failInvoiceOnDemand: CollectionBeforeChangeHook = ({ data }) => {
  if (failing.invoices) {
    throw new Error('host invoices hook failed')
  }
  return data
}

const countPaidTransitions: CollectionAfterChangeHook = ({ doc, previousDoc }) => {
  if (doc.status === 'paid' && previousDoc?.status !== 'paid') {
    invoicePaidTransitions++
  }
  return doc
}

const failRefundOnDemand: CollectionBeforeChangeHook = ({ data }) => {
  if (failing.refundProviderId && data.providerId === failing.refundProviderId) {
    throw new Error('host refunds hook failed')
  }
  return data
}

let payload: Payload
let sequence = 0

beforeAll(async () => {
  const config = await buildConfig({
    db: databaseAdapter({ name: 'webhook-redelivery', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    jobs: {
      tasks: [
        {
          slug: 'fulfilOrder',
          handler: () => ({ output: {} }),
          inputSchema: [{ name: 'paymentId', type: 'json', required: true }],
        },
      ],
    },
    plugins: [
      billingPlugin({
        collections: {
          invoices: {
            extend: (collection) => ({
              ...collection,
              hooks: {
                ...collection.hooks,
                afterChange: [...(collection.hooks?.afterChange ?? []), countPaidTransitions],
                beforeChange: [...(collection.hooks?.beforeChange ?? []), failInvoiceOnDemand],
              },
            }),
          },
          payments: {
            extend: (collection) => ({
              ...collection,
              hooks: {
                ...collection.hooks,
                afterChange: [...(collection.hooks?.afterChange ?? []), queueFulfilment],
              },
            }),
          },
          refunds: {
            extend: (collection) => ({
              ...collection,
              hooks: {
                ...collection.hooks,
                beforeChange: [...(collection.hooks?.beforeChange ?? []), failRefundOnDemand],
              },
            }),
          },
        },
        hooks: {
          onRefundSucceeded: ({ refund }) => void refundSucceededCalls.push(refund.id),
        },
        providers: [
          stripeProvider({ secretKey: 'sk_test_not_a_real_key', webhookSecret: WEBHOOK_SECRET }),
          mollieProvider({ apiKey: 'test_not_a_real_key' }),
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
  invoicePaidTransitions = 0
  refundSucceededCalls = []
})

/**
 * An open invoice of 50 EUR and a pending payment of `provider` for it. The payment is written
 * below the collection hooks: creating it through the collection would call the provider. The
 * invoice does not point at the payment yet, so the tests see the webhook set that link.
 */
const invoicedPayment = async (provider: 'mollie' | 'stripe') => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customerInfo: { name: 'Redelivery', email: 'redelivery@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: 5000 }],
      status: 'open',
    } as any,
    depth: 0,
  })) as unknown as Invoice
  const payment = (await payload.db.create({
    collection: 'payments',
    data: {
      amount: 5000,
      currency: 'EUR',
      invoice: invoice.id,
      provider,
      providerId: `${provider === 'stripe' ? 'pi' : 'tr'}_redelivery_${process.pid}_${++sequence}`,
      returnToken: randomUUID(),
      status: 'pending',
      version: 1,
    },
  })) as unknown as Payment
  return { invoice, payment }
}

const storedPayment = async (payment: Payment) =>
  (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment

const storedInvoice = async (invoice: Invoice) =>
  (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice

const fulfilmentJobs = async (payment: Payment) => {
  const jobs = await payload.find({
    collection: 'payload-jobs' as any,
    pagination: false,
    where: { taskSlug: { equals: 'fulfilOrder' } },
  })
  return jobs.docs.filter((job: any) => String(job.input?.paymentId) === String(payment.id))
}

const refundsOf = async (payment: Payment) =>
  (
    await payload.find({
      collection: 'refunds',
      depth: 0,
      pagination: false,
      sort: 'providerId',
      where: { payment: { equals: payment.id } },
    })
  ).docs as unknown as Refund[]

const post = (provider: 'mollie' | 'stripe', body: string, headers: Record<string, string> = {}) =>
  handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api/payload-billing/${provider}/webhook`, {
      body,
      headers,
      method: 'POST',
    }),
  })

/** Delivers a Stripe event with a valid signature, as Stripe does (again) for the same event. */
const deliverStripe = (type: string, object: Record<string, unknown>) => {
  const body = JSON.stringify({ id: `evt_${type}_${object.id as string}`, type, data: { object } })
  const timestamp = Math.floor(Date.now() / 1000)
  const mac = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')
  return post('stripe', body, { 'stripe-signature': `t=${timestamp},v1=${mac}` })
}

const deliverStripeSucceeded = (payment: Payment) =>
  deliverStripe('payment_intent.succeeded', {
    id: payment.providerId,
    amount: payment.amount,
    currency: 'eur',
    status: 'succeeded',
  })

const deliverMollie = (payment: Payment) =>
  post('mollie', `id=${payment.providerId}`, { 'Content-Type': 'application/x-www-form-urlencoded' })

const mollieRefund = (id: string, value: string) => ({
  id,
  amount: { currency: 'EUR', value },
  metadata: {},
  status: 'refunded',
})

/** The state every scenario must end in, however its first delivery failed. */
const expectSettledOnce = async (payment: Payment, invoice: Invoice, jobs = 1) => {
  expect((await storedPayment(payment)).status).toBe('succeeded')
  const paid = await storedInvoice(invoice)
  expect(paid.status).toBe('paid')
  expect(paid.payment).toEqual(payment.id)
  expect(paid.paidAt).toBeTruthy()
  expect(invoicePaidTransitions).toBe(1)
  expect(await fulfilmentJobs(payment)).toHaveLength(jobs)
  return paid
}

describe.each([
  { name: 'Stripe', deliver: deliverStripeSucceeded, provider: 'stripe' as const },
  { name: 'Mollie', deliver: deliverMollie, provider: 'mollie' as const },
])('$name webhook for a paid payment', ({ deliver, provider }) => {
  beforeEach(() => {
    mollie.payments.get.mockImplementation((id: string) => Promise.resolve({ id, status: 'paid' }))
    mollie.paymentRefunds.page.mockResolvedValue([])
  })

  test('is acknowledged and applied once when nothing fails, also when delivered twice', async () => {
    const { invoice, payment } = await invoicedPayment(provider)

    expect((await deliver(payment)).status).toBe(200)
    const paid = await expectSettledOnce(payment, invoice)

    expect((await deliver(payment)).status).toBe(200)
    const again = await expectSettledOnce(payment, invoice)
    expect(again.paidAt).toBe(paid.paidAt)
  })

  test('answers 500 when a host hook on payments throws, and the redelivery applies the event', async () => {
    const { invoice, payment } = await invoicedPayment(provider)

    failing = { payments: true }
    const failed = await deliver(payment)
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'Processing error', received: false })
    expect(await fulfilmentJobs(payment)).toHaveLength(0)
    if (usesTransactions) {
      // The claim, the status write and the invoice update shared one transaction
      expect((await storedPayment(payment)).status).toBe('pending')
      expect((await storedInvoice(invoice)).status).toBe('open')
      // The invoice's hooks ran inside that transaction before it was rolled back, so the
      // counter saw a transition that was never stored. Only what a hook does outside the
      // database survives a rollback, which is why the README has hosts queue a job (a row
      // in the same transaction) instead of acting in the hook. Stored state is what counts.
      invoicePaidTransitions = 0
    }

    failing = {}
    expect((await deliver(payment)).status).toBe(200)
    // Without transactions the status was stored before the hook threw. The redelivery then
    // repeats the status, which is no transition to `succeeded` for the hook: nothing is
    // fulfilled twice, but the fulfilment the failed hook was to queue is not made up for.
    const paid = await expectSettledOnce(payment, invoice, usesTransactions ? 1 : 0)

    expect((await deliver(payment)).status).toBe(200)
    const again = await expectSettledOnce(payment, invoice, usesTransactions ? 1 : 0)
    expect(again.paidAt).toBe(paid.paidAt)
  })

  test('answers 500 when the invoice cannot be updated, and the redelivery marks it paid once', async () => {
    const { invoice, payment } = await invoicedPayment(provider)

    failing = { invoices: true }
    expect((await deliver(payment)).status).toBe(500)
    expect((await storedInvoice(invoice)).status).toBe('open')
    // With transactions the failed invoice update took the payment's status write with it.
    // Without, the payment is stored as paid and its job queued; only the invoice is behind.
    expect((await storedPayment(payment)).status).toBe(usesTransactions ? 'pending' : 'succeeded')
    expect(await fulfilmentJobs(payment)).toHaveLength(usesTransactions ? 0 : 1)

    failing = {}
    expect((await deliver(payment)).status).toBe(200)
    const paid = await expectSettledOnce(payment, invoice)

    expect((await deliver(payment)).status).toBe(200)
    const again = await expectSettledOnce(payment, invoice)
    expect(again.paidAt).toBe(paid.paidAt)
  })

  test('answers 500 when another writer changed the payment in between, and the redelivery applies the event', async () => {
    const { invoice, payment } = await invoicedPayment(provider)

    // The status write opens its transaction right after reading the payment. Bumping the
    // version at that moment is what a concurrent webhook that committed first looks like.
    const beginTransaction = payload.db.beginTransaction.bind(payload.db)
    const spy = vi.spyOn(payload.db, 'beginTransaction').mockImplementationOnce(async (...args) => {
      await payload.db.updateOne({ id: payment.id, collection: 'payments', data: { version: 7 }, returning: false })
      return beginTransaction(...args)
    })
    try {
      expect((await deliver(payment)).status).toBe(500)
    } finally {
      spy.mockRestore()
    }
    expect((await storedPayment(payment)).status).toBe('pending')

    expect((await deliver(payment)).status).toBe(200)
    await expectSettledOnce(payment, invoice)
  })
})

describe('Stripe webhook requests that are not acted on', () => {
  test('a verified event for a payment the plugin does not have is acknowledged', async () => {
    const response = await deliverStripe('payment_intent.succeeded', {
      id: 'pi_redelivery_unknown',
      amount: 5000,
      currency: 'eur',
      status: 'succeeded',
    })
    expect(response.status).toBe(200)
  })

  test('an invalid signature is refused with 400', async () => {
    const response = await post('stripe', '{}', { 'stripe-signature': 't=1,v1=bad' })
    expect(response.status).toBe(400)
  })

  test('a status that may not replace the stored one is acknowledged, not retried', async () => {
    const { payment } = await invoicedPayment('stripe')
    expect((await deliverStripeSucceeded(payment)).status).toBe(200)

    // A late `processing` event for a payment that has succeeded: refused for good
    const late = await deliverStripe('payment_intent.succeeded', {
      id: payment.providerId,
      amount: payment.amount,
      currency: 'eur',
      status: 'processing',
    })
    expect(late.status).toBe(200)
    expect((await storedPayment(payment)).status).toBe('succeeded')
  })
})

describe('Mollie webhook', () => {
  test('a call for a payment the plugin does not have is acknowledged without asking Mollie', async () => {
    const response = await post('mollie', 'id=tr_redelivery_unknown')
    expect(response.status).toBe(200)
    expect(mollie.payments.get).not.toHaveBeenCalled()
  })

  test('answers 500 when Mollie cannot be asked for the payment, and the next call applies its state', async () => {
    const { invoice, payment } = await invoicedPayment('mollie')
    mollie.paymentRefunds.page.mockResolvedValue([])

    mollie.payments.get.mockRejectedValueOnce(Object.assign(new Error('Mollie is unavailable'), { statusCode: 503 }))
    expect((await deliverMollie(payment)).status).toBe(500)
    expect((await storedPayment(payment)).status).toBe('pending')

    mollie.payments.get.mockResolvedValue({ id: payment.providerId, status: 'paid' })
    expect((await deliverMollie(payment)).status).toBe(200)
    await expectSettledOnce(payment, invoice)
  })

  test('answers 500 when a refund cannot be stored, and the redelivery stores each refund once', async () => {
    const { invoice, payment } = await invoicedPayment('mollie')
    const first = `re_first_${payment.id}`
    const second = `re_second_${payment.id}`
    mollie.payments.get.mockResolvedValue({ id: payment.providerId, status: 'paid' })
    mollie.paymentRefunds.page.mockResolvedValue([mollieRefund(first, '20.00'), mollieRefund(second, '30.00')])

    // The payment's status, its invoice and the first refund are stored; the second refund fails
    failing = { refundProviderId: second }
    expect((await deliverMollie(payment)).status).toBe(500)
    expect((await refundsOf(payment)).map((refund) => refund.providerId)).toEqual([first])
    expect((await storedPayment(payment)).status).toBe('partially_refunded')

    failing = {}
    for (const delivery of ['redelivery', 'one more']) {
      expect((await deliverMollie(payment)).status, delivery).toBe(200)
      const refunds = await refundsOf(payment)
      expect(refunds.map((refund) => [refund.providerId, refund.amount, refund.status])).toEqual([
        [first, 2000, 'succeeded'],
        [second, 3000, 'succeeded'],
      ])
      expect((await storedPayment(payment)).status).toBe('refunded')
      // One callback per refund, however often the refund was reported
      expect([...refundSucceededCalls].sort()).toEqual(refunds.map((refund) => refund.id).sort())
      expect((await storedInvoice(invoice)).status).toBe('paid')
      expect(invoicePaidTransitions).toBe(1)
      expect(await fulfilmentJobs(payment)).toHaveLength(1)
    }
  })
})
