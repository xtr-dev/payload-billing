// Refunds of a payment whose provider cannot issue refunds (Stripe has no `refundPayment`).
// Such a refund can only be recorded (with the provider's refund id) or kept by hand (`manual`).
// A reservation the plugin would have to send must be refused before it is stored, because a
// stored `pending` reservation counts against the refundable amount; one that exists anyway
// has to end as `failed`, and must not keep the sweep from the refunds after it.
// Own database so the Stripe provider and the jobs queue do not touch the shared dev config.
import type { Payload } from 'payload'

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { Payment, Refund } from '../src/index'

import {
  REFUND_SWEEP_TASK_SLUG,
  REFUND_TASK_SLUG,
  billingPlugin,
  processPendingRefunds,
  processRefund,
  refundPayment,
} from '../src/index'
import { useBillingPlugin } from '../src/plugin/index'
import { testProvider } from '../src/providers/test'
import { stripeProvider } from '../src/providers/stripe'
import { databaseAdapter } from './helpers/databaseAdapter'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(
  os.tmpdir(),
  `payload-billing-refund-unsupported-${process.pid}.sqlite`,
)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

const CANNOT_REFUND = /Provider "stripe" cannot issue refunds/

let payload: Payload
let failedHookCalls: Refund[]
let sequence = 0

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: databaseAdapter({ name: 'refund-unsupported', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites(),
        providers: [
          testProvider({ enabled: true }),
          // No webhook secret: no endpoint is registered and nothing here calls Stripe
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
    await Promise.all([
      rm(sqlitePath, { force: true }),
      rm(`${sqlitePath}-wal`, { force: true }),
      rm(`${sqlitePath}-shm`, { force: true }),
    ])
  }
})

beforeEach(() => {
  failedHookCalls = []
  useBillingPlugin(payload)!.config.hooks = {
    onRefundFailed: ({ refund }) => void failedHookCalls.push(refund),
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  // Every test starts without refunds, so a sweep in one test only meets its own rows
  await payload.delete({ collection: 'payload-jobs' as any, where: { id: { exists: true } } })
  await payload.delete({ collection: 'refunds', where: { id: { exists: true } } })
})

/**
 * A paid Stripe payment, written through the database adapter: creating it through the
 * collection would call Stripe to open a PaymentIntent.
 */
const stripePayment = async (amount = 5000) =>
  (await payload.db.create({
    collection: 'payments',
    data: {
      amount,
      currency: 'EUR',
      provider: 'stripe',
      providerId: `pi_unsupported_${process.pid}_${++sequence}`,
      // Unique per payment, as the collection's hook would have generated it
      returnToken: randomUUID(),
      status: 'succeeded',
    },
  })) as unknown as Payment

const testPayment = async (amount = 5000) => {
  const created = (await payload.create({
    collection: 'payments',
    data: { amount, currency: 'EUR', provider: 'test' } as any,
  })) as unknown as Payment
  return (await payload.update({
    id: created.id,
    collection: 'payments',
    data: { status: 'succeeded' } as any,
  })) as unknown as Payment
}

/**
 * A `pending` refund without a provider refund id, written below the collection hooks. This is
 * the row earlier versions left behind when `refundPayment` was called for a Stripe payment,
 * and what a refund created by hand without `providerId` looked like.
 */
const strandedRefund = async (payment: Payment, amount = payment.amount) =>
  (await payload.db.create({
    collection: 'refunds',
    data: {
      amount,
      currency: payment.currency,
      idempotencyKey: `stranded-${process.pid}-${++sequence}`,
      manual: false,
      payment: payment.id,
      status: 'pending',
    },
  })) as unknown as Refund

const refundsOf = async (payment: Payment) =>
  (
    await payload.find({
      collection: 'refunds',
      depth: 0,
      pagination: false,
      where: { payment: { equals: payment.id } },
    })
  ).docs as unknown as Refund[]

const reloadRefund = async (id: Refund['id']) =>
  (await payload.findByID({ id, collection: 'refunds', depth: 0 })) as unknown as Refund

const reloadPayment = async (id: Payment['id']) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment

describe('a refund the provider would have to issue is refused before it reserves anything', () => {
  test('refundPayment rejects, stores no refund, and the payment stays refundable', async () => {
    const payment = await stripePayment()

    await expect(refundPayment(payload, { paymentId: payment.id })).rejects.toThrow(CANNOT_REFUND)
    expect(await refundsOf(payment)).toHaveLength(0)

    // A second attempt gets the same answer, not "exceeds the 0 still refundable"
    await expect(refundPayment(payload, { amount: 100, paymentId: payment.id })).rejects.toThrow(
      CANNOT_REFUND,
    )
    expect(await refundsOf(payment)).toHaveLength(0)
    expect(failedHookCalls).toHaveLength(0)
  })

  test('creating the refund with the Local API rejects and queues no job', async () => {
    const payment = await stripePayment()

    await expect(
      payload.create({
        collection: 'refunds',
        data: { amount: 1000, currency: 'EUR', payment: payment.id } as any,
      }),
    ).rejects.toThrow(CANNOT_REFUND)

    expect(await refundsOf(payment)).toHaveLength(0)
    const jobs = await payload.find({
      collection: 'payload-jobs' as any,
      where: { taskSlug: { equals: REFUND_TASK_SLUG } },
    })
    expect(jobs.docs).toHaveLength(0)
  })

  test('creating the refund over REST as an admin user is refused and stores nothing', async () => {
    const payment = await stripePayment()
    const email = `staff-${process.pid}-${++sequence}@example.com`
    await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as any })
    const { token } = await payload.login({
      collection: 'users',
      data: { email, password: 'test-password' },
    })

    const post = (body: Record<string, unknown>) =>
      handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/refunds', {
          body: JSON.stringify(body),
          headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
          method: 'POST',
        }),
      })

    const refused = await post({ amount: 1000, currency: 'EUR', payment: payment.id })
    expect(refused.ok).toBe(false)
    expect(await refundsOf(payment)).toHaveLength(0)

    // The same request with the provider's refund id is a record of a refund made at Stripe
    const recorded = await post({
      amount: 1000,
      currency: 'EUR',
      payment: payment.id,
      providerId: `re_rest_${payment.id}`,
    })
    expect(recorded.status).toBe(201)
    expect(await refundsOf(payment)).toHaveLength(1)
  })

  test('a recorded refund (providerId) and a manual refund are still accepted', async () => {
    const payment = await stripePayment(5000)

    const manual = (await payload.create({
      collection: 'refunds',
      data: { amount: 2000, currency: 'EUR', manual: true, payment: payment.id } as any,
    })) as unknown as Refund
    expect(manual.status).toBe('pending')
    expect(manual.manual).toBe(true)

    const recorded = (await payload.create({
      collection: 'refunds',
      data: {
        amount: 3000,
        currency: 'EUR',
        payment: payment.id,
        providerId: `re_recorded_${payment.id}`,
        status: 'succeeded',
      } as any,
    })) as unknown as Refund
    expect(recorded.status).toBe('succeeded')
    expect((await reloadPayment(payment.id)).status).toBe('partially_refunded')

    // The sweep leaves the manual refund alone, as it does for every provider
    await processPendingRefunds(payload)
    expect((await reloadRefund(manual.id)).status).toBe('pending')
  })

  test('a payment whose provider is not configured is refused the same way', async () => {
    const payment = (await payload.db.create({
      collection: 'payments',
      data: {
        amount: 1000,
        currency: 'EUR',
        provider: 'mollie',
        providerId: `tr_unconfigured_${process.pid}_${++sequence}`,
        returnToken: randomUUID(),
        status: 'succeeded',
      },
    })) as unknown as Payment

    await expect(refundPayment(payload, { paymentId: payment.id })).rejects.toThrow(
      /Provider "mollie" cannot issue refunds/,
    )
    expect(await refundsOf(payment)).toHaveLength(0)
  })
})

describe('a pending refund that cannot be sent ends as failed', () => {
  test('processRefund stores failed with the reason, fires onRefundFailed once and frees the amount', async () => {
    const payment = await stripePayment(5000)
    const stranded = await strandedRefund(payment)

    const refund = await processRefund(payload, stranded.id)
    expect(refund.status).toBe('failed')
    expect(refund.failureReason).toMatch(CANNOT_REFUND)
    expect(refund.providerId).toBeFalsy()
    expect(failedHookCalls.map((failed) => String(failed.id))).toEqual([String(stranded.id)])

    // A failed refund reserves nothing: the full amount can be kept as a manual refund again
    const manual = (await payload.create({
      collection: 'refunds',
      data: { currency: 'EUR', manual: true, payment: payment.id } as any,
    })) as unknown as Refund
    expect(manual.amount).toBe(5000)

    // Asking again changes nothing and does not fire the hook a second time
    expect((await processRefund(payload, stranded.id)).status).toBe('failed')
    expect(failedHookCalls).toHaveLength(1)
  })

  test('refundPayment with the idempotency key of such a refund returns it as failed', async () => {
    const payment = await stripePayment(5000)
    const stranded = await strandedRefund(payment)

    const refund = await refundPayment(payload, {
      idempotencyKey: stranded.idempotencyKey as string,
      paymentId: payment.id,
    })
    expect(String(refund.id)).toBe(String(stranded.id))
    expect(refund.status).toBe('failed')
    expect(refund.failureReason).toMatch(CANNOT_REFUND)
  })

  test('the refund job of such a refund completes and leaves it failed', async () => {
    const payment = await stripePayment(5000)
    const stranded = await strandedRefund(payment)

    await payload.jobs.queue({
      input: { refundId: stranded.id },
      task: REFUND_TASK_SLUG as never,
    } as never)
    await payload.jobs.run({ queue: 'default' })

    expect((await reloadRefund(stranded.id)).status).toBe('failed')
    const jobs = await payload.find({ collection: 'payload-jobs' as any, pagination: false })
    expect(jobs.docs.filter((job: any) => job.hasError)).toHaveLength(0)
  })
})

describe('the sweep handles every pending refund on its own', () => {
  test('processPendingRefunds settles a stranded Stripe refund and still sends the refunds after it', async () => {
    const stripe = await stripePayment(5000)
    const stranded = await strandedRefund(stripe)
    const other = await testPayment(3000)
    const reserved = (await payload.create({
      collection: 'refunds',
      context: { payloadBillingSkipRefundJob: true },
      data: { amount: 3000, currency: 'EUR', payment: other.id } as any,
    })) as unknown as Refund

    const processed = await processPendingRefunds(payload)

    expect(processed.map((refund) => [String(refund.id), refund.status])).toEqual([
      [String(stranded.id), 'failed'],
      [String(reserved.id), 'succeeded'],
    ])
    expect((await reloadRefund(stranded.id)).failureReason).toMatch(CANNOT_REFUND)
    expect((await reloadRefund(reserved.id)).providerId).toMatch(/^test_re_/)
    expect((await reloadPayment(other.id)).status).toBe('refunded')
    expect((await reloadPayment(stripe.id)).status).toBe('succeeded')
  })

  test('a refund that throws is left out of the result, stays pending, and the rest is processed', async () => {
    const first = await testPayment(1000)
    const second = await testPayment(1000)
    const reserve = async (payment: Payment) =>
      (await payload.create({
        collection: 'refunds',
        context: { payloadBillingSkipRefundJob: true },
        data: { amount: 1000, currency: 'EUR', payment: payment.id } as any,
      })) as unknown as Refund
    const broken = await reserve(first)
    const healthy = await reserve(second)

    // Stands in for anything unexpected while one refund is processed (a database error, a
    // payment that no longer exists): reading this one refund fails
    const findByID = payload.findByID.bind(payload)
    vi.spyOn(payload, 'findByID').mockImplementation(((args: any) => {
      if (args.collection === 'refunds' && String(args.id) === String(broken.id)) {
        return Promise.reject(new Error('simulated database failure'))
      }
      return findByID(args)
    }) as any)

    const processed = await processPendingRefunds(payload)
    vi.restoreAllMocks()

    expect(processed.map((refund) => String(refund.id))).toEqual([String(healthy.id)])
    expect((await reloadRefund(healthy.id)).status).toBe('succeeded')
    expect((await reloadRefund(broken.id)).status).toBe('pending')

    // Nothing was lost: the next sweep sends the refund that failed this time
    const retried = await processPendingRefunds(payload)
    expect(retried.map((refund) => [String(refund.id), refund.status])).toEqual([
      [String(broken.id), 'succeeded'],
    ])
  })

  test('the sweep task settles a stranded refund, sends the others, polls open refunds and completes', async () => {
    const stripe = await stripePayment(5000)
    const stranded = await strandedRefund(stripe)

    // A refund the test provider is still working on, which the sweep's second half polls
    const polled = await testPayment(2000)
    const processing = await refundPayment(payload, {
      amount: 2000,
      metadata: { testScenario: 'refund-processing' },
      paymentId: polled.id,
    })
    expect(processing.status).toBe('processing')

    const other = await testPayment(3000)
    const reserved = (await payload.create({
      collection: 'refunds',
      context: { payloadBillingSkipRefundJob: true },
      data: { amount: 3000, currency: 'EUR', payment: other.id } as any,
    })) as unknown as Refund

    const provider = useBillingPlugin(payload)!.config.providers!.find(
      (candidate) => candidate?.key === 'test',
    )!
    // The test provider has no refund list to poll; this one records that the sweep asked
    const fetchRefunds = vi.fn(() => Promise.resolve([]))
    provider.fetchRefunds = fetchRefunds

    await payload.jobs.queue({ input: {}, task: REFUND_SWEEP_TASK_SLUG as never } as never)
    await payload.jobs.run({ queue: 'default' })

    const settled = await reloadRefund(stranded.id)
    expect(settled.status).toBe('failed')
    expect(settled.failureReason).toMatch(CANNOT_REFUND)
    expect((await reloadRefund(reserved.id)).status).toBe('succeeded')
    delete provider.fetchRefunds
    expect(fetchRefunds).toHaveBeenCalledTimes(1)
    expect(failedHookCalls.map((failed) => String(failed.id))).toEqual([String(stranded.id)])

    const jobs = await payload.find({ collection: 'payload-jobs' as any, pagination: false })
    expect(jobs.docs.filter((job: any) => job.hasError)).toHaveLength(0)

    // With the reservation released, the Stripe refund can be recorded for the full amount
    await payload.create({
      collection: 'refunds',
      data: {
        amount: 5000,
        currency: 'EUR',
        payment: stripe.id,
        providerId: `re_after_sweep_${stripe.id}`,
        status: 'succeeded',
      } as any,
    })
    expect((await reloadPayment(stripe.id)).status).toBe('refunded')
  })
})
