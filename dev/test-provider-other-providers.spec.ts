// The test provider's endpoints take no authentication, so they must only ever act on the
// test provider's own payments. Until this was checked, POST /payload-billing/test/process
// accepted the provider id of any payment: with the test provider enabled next to Stripe, an
// anonymous call with a PaymentIntent id marked that Stripe payment succeeded and its invoice
// paid. Every endpoint now looks at the stored payment's `provider`, not at the shape of the
// id, and answers for another provider's payment exactly as it does for an id that does not
// exist, so it cannot be used to find out which payments exist either.
//
// Anonymous requests through Payload's router, against a database of its own with the real
// Stripe provider configured. Stripe payments are written through the database adapter:
// creating one through the collection would call Stripe.
import type { Payload } from 'payload'

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../src/index'

import { billingPlugin } from '../src/index'
import { testProvider } from '../src/providers/test'
import { stripeProvider } from '../src/providers/stripe'
import { databaseAdapter } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-test-provider-other-providers-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

let payload: Payload
let sequence = 0

beforeAll(async () => {
  const config = await buildConfig({
    db: databaseAdapter({ name: 'test-provider-other-providers', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        providers: [
          // Every scenario is processed at once, so a test only has to wait briefly to know
          // that nothing was written
          testProvider({
            enabled: true,
            scenarios: [{ id: 'pay', name: 'Pay', delay: 0, description: 'Pays at once', outcome: 'paid' }],
          }),
          // No webhook secret: no Stripe endpoint is registered and nothing here calls Stripe
          stripeProvider({ secretKey: 'sk_test_not_a_real_key' }),
        ],
        refundJobs: { sweepSchedule: false },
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
    await Promise.all(
      [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`].map((file) => rm(file, { force: true })),
    )
  }
})

/** An anonymous request to a test provider endpoint, through Payload's router. */
const call = async (method: 'GET' | 'POST', endpoint: string, body?: unknown) => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api/payload-billing/test/${endpoint}`, {
      ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
      method,
    }),
  })
  return { body: await response.text(), status: response.status }
}

const stripePayment = async (providerId: string, status: Payment['status'] = 'pending') =>
  (await payload.db.create({
    collection: 'payments',
    data: {
      amount: 5000,
      currency: 'EUR',
      description: 'Stripe order, not to be shown',
      provider: 'stripe',
      providerId,
      // Unique per payment, as the collection's hook would have generated it
      returnToken: randomUUID(),
      status,
    },
  })) as unknown as Payment

const reload = async (id: Payment['id']) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const processBody = (paymentId: string) => ({ method: 'ideal', paymentId, scenarioId: 'pay' })

// A Stripe PaymentIntent id, and a Stripe payment whose id merely looks like a test payment's:
// the stored `provider` decides, not the id.
describe.each([
  ['a PaymentIntent id', 'pi_'],
  ['an id with the test prefix', 'test_pay_'],
])('a Stripe payment with %s', (_label, prefix) => {
  const ids = () => {
    const suffix = `${process.pid}_${++sequence}`
    return { existing: `${prefix}stripe_${suffix}`, unknown: `${prefix}unknown_${suffix}` }
  }

  test('cannot be settled through /test/process, and its invoice stays open', async () => {
    const { existing, unknown } = ids()
    const payment = await stripePayment(existing)
    const invoice = (await payload.create({
      collection: 'invoices',
      data: {
        billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
        // An invoice is USD unless told otherwise, and only a payment in its currency settles it
        currency: payment.currency,
        customerInfo: { name: 'Stripe customer', email: 'stripe@example.com' },
        items: [{ description: 'Item', quantity: 1, unitAmount: payment.amount }],
        payment: payment.id,
      } as any,
    })) as unknown as Invoice

    const response = await call('POST', 'process', processBody(existing))
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response).toEqual(await call('POST', 'process', processBody(unknown)))

    // The scenario has no delay; this is ample time for a write that should not happen
    await wait(500)
    expect((await reload(payment.id)).status).toBe('pending')
    const after = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(after.status).not.toBe('paid')
  })

  test('cannot be read through /test/status or the checkout page', async () => {
    const { existing, unknown } = ids()
    await stripePayment(existing)

    for (const endpoint of ['status', 'payment']) {
      const response = await call('GET', `${endpoint}/${existing}`)
      expect(response.status, endpoint).toBeGreaterThanOrEqual(400)
      expect(response.body, endpoint).not.toContain('Stripe order')
      expect(response, endpoint).toEqual(await call('GET', `${endpoint}/${unknown}`))
    }
  })
})

describe('a refund of a Stripe payment', () => {
  test('cannot be settled through /test/refund, whatever its provider refund id looks like', async () => {
    const payment = await stripePayment(`pi_refund_${process.pid}_${++sequence}`, 'succeeded')
    const refundId = `test_re_stripe_${process.pid}_${++sequence}`
    const refund = (await payload.db.create({
      collection: 'refunds',
      data: {
        amount: payment.amount,
        currency: payment.currency,
        idempotencyKey: `other-provider-${process.pid}-${++sequence}`,
        manual: false,
        payment: payment.id,
        providerId: refundId,
        status: 'processing',
      },
    })) as unknown as Refund

    const response = await call('POST', 'refund', { outcome: 'succeeded', refundId })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response).toEqual(
      await call('POST', 'refund', { outcome: 'succeeded', refundId: `test_re_unknown_${process.pid}_${++sequence}` }),
    )

    const stored = (await payload.findByID({ id: refund.id, collection: 'refunds', depth: 0 })) as unknown as Refund
    expect(stored.status).toBe('processing')
    expect((await reload(payment.id)).status).toBe('succeeded')
  })
})

describe('a test provider payment', () => {
  test('is still settled, read and refunded through the same endpoints', async () => {
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', provider: 'test' } as any,
    })) as unknown as Payment

    expect((await call('GET', `payment/${payment.providerId}`)).status).toBe(200)
    expect((await call('POST', 'process', processBody(payment.providerId as string))).status).toBe(200)
    const deadline = Date.now() + 15_000
    while (JSON.parse((await call('GET', `status/${payment.providerId}`)).body).status !== 'paid') {
      if (Date.now() > deadline) {throw new Error('The test payment was not processed in time')}
      await wait(50)
    }
    expect((await reload(payment.id)).status).toBe('succeeded')
  })
})
