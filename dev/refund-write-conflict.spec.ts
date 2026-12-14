// Two transactions that write the same document, or insert the same unique value, do not wait
// for each other on MongoDB: the server aborts one with a write conflict, labelled
// TransientTransactionError. refundPayment and processRefund have to turn that into the same
// result a database with row locks gives: one refund, returned to every caller.
//
// The first tests run real parallel calls on whichever database the run uses. The rest inject
// the labelled error, so every branch of the handling is exercised on SQLite and Postgres too,
// where the server never produces it.
import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { Payment, Refund } from '../src/index'

import { processRefund, refundPayment } from '../src/index'
import { useBillingPlugin } from '../src/plugin/index'
import { applyProviderRefund } from '../src/providers/refunds'
import { usesMongoDB, usesTransactions } from './helpers/databaseAdapter'
import { isTransientTransactionError } from '../src/utils/transientError'

let payload: Payload

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  await payload.db.destroy?.()
  await rm(`${vitestSqlitePath()}`, { force: true })
  await rm(`${vitestSqlitePath()}-wal`, { force: true })
  await rm(`${vitestSqlitePath()}-shm`, { force: true })
})

beforeEach(() => {
  useBillingPlugin(payload)!.config.hooks = {}
})

afterEach(() => {
  vi.restoreAllMocks()
})

const paidPayment = async (amount = 5000) => {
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

const refundsOf = async (id: Payment['id']) =>
  (await payload.find({ collection: 'refunds', depth: 0, where: { payment: { equals: id } } }))
    .docs as unknown as Refund[]

const paymentStatus = async (id: Payment['id']) =>
  ((await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment).status

/** The error MongoDB gives the transaction it aborts in a write conflict. */
const writeConflict = () =>
  Object.assign(new Error('WriteConflict error: this operation conflicted with another operation'), {
    code: 112,
    errorLabels: ['TransientTransactionError'],
  })

describe('isTransientTransactionError', () => {
  test('recognises the label on a plain error object and through the driver\'s hasErrorLabel', () => {
    expect(isTransientTransactionError(writeConflict())).toBe(true)
    expect(
      isTransientTransactionError({ hasErrorLabel: (label: string) => label === 'TransientTransactionError' }),
    ).toBe(true)
  })

  test('is false for everything else, including a duplicate key and a missing label', () => {
    expect(isTransientTransactionError(new Error('E11000 duplicate key error'))).toBe(false)
    expect(isTransientTransactionError({ errorLabels: ['RetryableWriteError'] })).toBe(false)
    expect(isTransientTransactionError({ hasErrorLabel: () => false })).toBe(false)
    expect(isTransientTransactionError(null)).toBe(false)
    expect(isTransientTransactionError('WriteConflict')).toBe(false)
  })
})

describe('parallel refundPayment calls', () => {
  test('with one idempotency key all return the same refund, which is paid out once', async () => {
    const payment = await paidPayment(5000)
    const idempotencyKey = `conflict-${payment.id}`

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(() => refundPayment(payload, { amount: 5000, idempotencyKey, paymentId: payment.id })),
    )

    expect(new Set(results.map((refund) => refund.id)).size).toBe(1)
    for (const refund of results) {
      expect(refund).toMatchObject({ amount: 5000, idempotencyKey, status: 'succeeded' })
      expect(refund.providerId).toBe(results[0].providerId)
    }
    const stored = await refundsOf(payment.id)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ id: results[0].id, status: 'succeeded' })
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test('two partial refunds with different keys, started together, both go through', async () => {
    const payment = await paidPayment(5000)

    const [first, second] = await Promise.all([
      refundPayment(payload, { amount: 2000, idempotencyKey: `first-${payment.id}`, paymentId: payment.id }),
      refundPayment(payload, { amount: 3000, idempotencyKey: `second-${payment.id}`, paymentId: payment.id }),
    ])

    expect(first.id).not.toBe(second.id)
    expect([first.status, second.status]).toEqual(['succeeded', 'succeeded'])
    expect((await refundsOf(payment.id)).map((refund) => refund.status)).toEqual(['succeeded', 'succeeded'])
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })
})

// A payment's refunded / partially_refunded status is derived from the sum of its succeeded
// refunds by the request that settles a refund. When two refunds settle at the same moment,
// each request has to count the other's refund as well, whichever database it runs on: with
// transactions neither sees what the other has not committed yet.
describe('refunds of one payment that succeed at the same moment', () => {
  /**
   * Makes the requests that settle `count` refunds overlap. `onRefundSucceeded` runs at the end
   * of the refund's afterChange hook, after the payment's status was derived and, on a database
   * with transactions, before the request commits. Every request is held there until all of them
   * have arrived, so none commits before the others have derived the status. A request that
   * (correctly) cannot get that far while another is still open never arrives, so the hold also
   * ends after `holdMs`.
   */
  const holdSucceededRefundsTogether = (count: number, holdMs = 150) => {
    let arrived = 0
    let release: () => void = () => {}
    const allArrived = new Promise<void>((resolve) => {
      release = resolve
    })
    useBillingPlugin(payload)!.config.hooks = {
      onRefundSucceeded: async () => {
        arrived++
        if (arrived >= count) {release()}
        await Promise.race([allArrived, new Promise((resolve) => setTimeout(resolve, holdMs))])
      },
    }
  }

  const succeededTotal = async (id: Payment['id']) =>
    (await refundsOf(id))
      .filter((refund) => refund.status === 'succeeded')
      .reduce((sum, refund) => sum + refund.amount, 0)

  test('two partial refunds that together cover the payment leave it refunded', async () => {
    const payment = await paidPayment(5000)
    holdSucceededRefundsTogether(2)

    const refunds = await Promise.all([
      refundPayment(payload, { amount: 2000, idempotencyKey: `held-a-${payment.id}`, paymentId: payment.id }),
      refundPayment(payload, { amount: 3000, idempotencyKey: `held-b-${payment.id}`, paymentId: payment.id }),
    ])

    expect(refunds.map((refund) => refund.status)).toEqual(['succeeded', 'succeeded'])
    expect(await succeededTotal(payment.id)).toBe(5000)
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test('the last two refunds of an already partially refunded payment leave it refunded', async () => {
    // Neither request changes the status it sees (partially_refunded stays partially_refunded
    // when it counts only its own refund), so neither writes the payment unless it first makes
    // sure it is the only one deriving the status.
    const payment = await paidPayment(5000)
    await refundPayment(payload, { amount: 1000, paymentId: payment.id })
    expect(await paymentStatus(payment.id)).toBe('partially_refunded')
    holdSucceededRefundsTogether(2)

    const refunds = await Promise.all([
      refundPayment(payload, { amount: 2000, idempotencyKey: `last-a-${payment.id}`, paymentId: payment.id }),
      refundPayment(payload, { amount: 2000, idempotencyKey: `last-b-${payment.id}`, paymentId: payment.id }),
    ])

    expect(refunds.map((refund) => refund.status)).toEqual(['succeeded', 'succeeded'])
    expect(await succeededTotal(payment.id)).toBe(5000)
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test('three refunds settling together are all counted', async () => {
    const payment = await paidPayment(6000)
    holdSucceededRefundsTogether(3)

    const refunds = await Promise.all(
      ['a', 'b', 'c'].map((name) =>
        refundPayment(payload, { amount: 2000, idempotencyKey: `three-${name}-${payment.id}`, paymentId: payment.id }),
      ),
    )

    expect(refunds.map((refund) => refund.status)).toEqual(['succeeded', 'succeeded', 'succeeded'])
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test('two refunds that together exceed the payment are never both paid out', async () => {
    // Repeated, because which of the two requests reserves and verifies first differs per run
    for (let round = 0; round < 5; round++) {
      const payment = await paidPayment(5000)

      const outcomes = await Promise.allSettled([
        refundPayment(payload, { amount: 3000, idempotencyKey: `over-a-${payment.id}`, paymentId: payment.id }),
        refundPayment(payload, { amount: 3000, idempotencyKey: `over-b-${payment.id}`, paymentId: payment.id }),
      ])

      // The second request is turned away in one of two ways. When the first reservation was
      // already stored, the early check rejects the call. When both reserved before either
      // looked, the verification marks a refund `failed`: one of them, or both when each saw
      // the other's reservation.
      const refunds = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []))
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(String(outcome.reason)).toContain('exceeds the 2000 still refundable')
        }
      }
      const paidOut = refunds.filter((refund) => refund.status === 'succeeded')
      expect(paidOut.length).toBeLessThanOrEqual(1)
      expect(refunds.filter((refund) => refund.status === 'failed').length).toBe(refunds.length - paidOut.length)
      expect(await succeededTotal(payment.id)).toBe(paidOut.length * 3000)
      expect(await paymentStatus(payment.id)).toBe(paidOut.length === 1 ? 'partially_refunded' : 'succeeded')
    }
  })
})

// What keeps the status right differs per database: in a transaction the request first takes
// the payment (a write of its own to the payment document), without one it derives the status
// again after writing it. These tests drive each mechanism directly.
describe('deriving the payment status next to another request', () => {
  /** Records a refund the provider is still working on, so settling it involves no provider call. */
  const processingRefund = async (payment: Payment, amount: number) =>
    (await payload.create({
      collection: 'refunds',
      data: {
        amount,
        currency: 'EUR',
        payment: payment.id,
        providerId: `re_status_${payment.id}_${amount}`,
        status: 'processing',
      } as any,
      depth: 0,
    })) as unknown as Refund

  const settle = (refund: Refund) =>
    payload.update({ id: refund.id, collection: 'refunds', data: { status: 'succeeded' } as any, depth: 0 })

  /**
   * Runs `before` every time a request takes the payment before the refunds are summed, ahead
   * of the write itself. What `before` throws is what the write fails with.
   *
   * The write sets the payment's `updatedAt` and nothing else, around Payload's adapter: an
   * update through the Mongoose model on MongoDB, an `UPDATE` statement on Postgres and SQLite.
   */
  const beforePaymentIsTaken = (before: () => void) => {
    if (usesMongoDB) {
      type Update = (filter: unknown, update: { $set?: Record<string, unknown> }, options?: { timestamps?: boolean }) => unknown
      const model = (payload.db as unknown as { collections: { payments: { updateOne: Update } } }).collections.payments
      const realUpdateOne = model.updateOne.bind(model)
      vi.spyOn(model, 'updateOne').mockImplementation((filter, update, options) => {
        // With Mongoose's own timestamp turned off, which tells this write from the one that
        // keeps two refunds of one payment apart.
        if (Object.keys(update.$set ?? {}).join() === 'updatedAt' && options?.timestamps === false) {before()}
        return realUpdateOne(filter, update, options)
      })
      return
    }
    const db = payload.db as unknown as { execute: (args: { raw?: string }) => Promise<unknown> }
    const realExecute = db.execute.bind(db)
    vi.spyOn(db, 'execute').mockImplementation(async (args) => {
      // A date in quotes, which tells this write from the statement that keeps two refunds of
      // one payment apart: that one stores the column's own value.
      if (/^UPDATE "payments" SET "updated_at" = '/.test(args.raw ?? '')) {before()}
      return realExecute(args)
    })
  }

  test.skipIf(usesTransactions)(
    'without transactions, a status written after another refund settled is derived again',
    async () => {
      const payment = await paidPayment(5000)
      const first = await processingRefund(payment, 2000)
      const second = await processingRefund(payment, 3000)
      const realUpdate = payload.update.bind(payload)
      let statusWrites = 0
      // The second refund settles after the first request has summed (2000 of 5000) and before
      // it writes `partially_refunded`, which then replaces the `refunded` of the second.
      vi.spyOn(payload, 'update').mockImplementation((async (args: any) => {
        if (args.collection === 'payments' && args.data.status && statusWrites++ === 0) {
          await settle(second)
          expect(await paymentStatus(payment.id)).toBe('refunded')
        }
        return realUpdate(args)
      }) as any)

      await settle(first)

      expect(await paymentStatus(payment.id)).toBe('refunded')
    },
  )

  test.skipIf(!usesTransactions)('in a transaction, the payment is taken before the refunds are summed', async () => {
    const payment = await paidPayment(5000)
    const refund = await processingRefund(payment, 5000)
    const order: string[] = []
    beforePaymentIsTaken(() => void order.push('take payment'))
    const realFind = payload.find.bind(payload)
    vi.spyOn(payload, 'find').mockImplementation((async (args: any) => {
      if (args.collection === 'refunds') {order.push('sum refunds')}
      return realFind(args)
    }) as any)

    await settle(refund)

    expect(order).toEqual(['take payment', 'sum refunds'])
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test.skipIf(!usesTransactions)(
    'in a transaction, a refund is not settled when the payment cannot be taken',
    async () => {
      const payment = await paidPayment(5000)
      const refund = await processingRefund(payment, 5000)
      beforePaymentIsTaken(() => {
        throw new Error('payment is busy')
      })

      await expect(settle(refund)).rejects.toThrow('payment is busy')

      // The request was rolled back as a whole: no succeeded refund next to a payment that
      // does not count it
      expect((await refundsOf(payment.id)).map((stored) => stored.status)).toEqual(['processing'])
      expect(await paymentStatus(payment.id)).toBe('succeeded')
    },
  )

  test.skipIf(!usesTransactions)(
    'processRefund stores the provider\'s answer again when taking the payment was a write conflict',
    async () => {
      const payment = await paidPayment(5000)
      const reserved = (await payload.create({
        collection: 'refunds',
        data: { amount: 5000, payment: payment.id } as any,
        depth: 0,
      })) as unknown as Refund
      let conflicts = 0
      beforePaymentIsTaken(() => {
        if (conflicts++ === 0) {throw writeConflict()}
      })

      const refund = await processRefund(payload, reserved.id)

      expect(conflicts).toBe(2)
      expect(refund.status).toBe('succeeded')
      expect(await paymentStatus(payment.id)).toBe('refunded')
    },
  )

  test.skipIf(!usesTransactions)(
    'a refund reported by the provider is applied again when taking the payment was a write conflict',
    async () => {
      const payment = await paidPayment(5000)
      const refund = await processingRefund(payment, 5000)
      let conflicts = 0
      beforePaymentIsTaken(() => {
        if (conflicts++ === 0) {throw writeConflict()}
      })

      const applied = await applyProviderRefund(payload, useBillingPlugin(payload)!.config, payment, {
        amount: 5000,
        currency: 'EUR',
        providerId: refund.providerId as string,
        status: 'succeeded',
      })

      expect(conflicts).toBe(2)
      expect(applied).toMatchObject({ id: refund.id, status: 'succeeded' })
      expect(await paymentStatus(payment.id)).toBe('refunded')
    },
  )
})

describe('refundPayment when reserving the refund is aborted as a transient transaction error', () => {
  test('reserves again when no refund with the key exists yet', async () => {
    const payment = await paidPayment(5000)
    const create = vi.spyOn(payload, 'create').mockRejectedValueOnce(writeConflict())

    const refund = await refundPayment(payload, { idempotencyKey: `retry-${payment.id}`, paymentId: payment.id })

    expect(create).toHaveBeenCalledTimes(2)
    expect(refund.status).toBe('succeeded')
    expect(await refundsOf(payment.id)).toHaveLength(1)
  })

  test('returns the refund of the call that won, once that one has committed', async () => {
    const payment = await paidPayment(5000)
    const idempotencyKey = `lost-${payment.id}`
    const realCreate = payload.create.bind(payload)
    // The other caller's reservation commits while this caller's own insert is aborted
    const create = vi.spyOn(payload, 'create').mockImplementationOnce((async (args: any) => {
      await realCreate(args)
      throw writeConflict()
    }) as any)

    const refund = await refundPayment(payload, { idempotencyKey, paymentId: payment.id })

    expect(create).toHaveBeenCalledTimes(1)
    expect(refund).toMatchObject({ idempotencyKey, status: 'succeeded' })
    expect(await refundsOf(payment.id)).toHaveLength(1)
  })

  test('gives up with the database\'s error when the conflict does not go away', async () => {
    const payment = await paidPayment(5000)
    const create = vi.spyOn(payload, 'create').mockRejectedValue(writeConflict())

    await expect(
      refundPayment(payload, { idempotencyKey: `stuck-${payment.id}`, paymentId: payment.id }),
    ).rejects.toThrow('WriteConflict')

    // The first attempt and one more after each wait
    expect(create.mock.calls.length).toBeGreaterThan(2)
    create.mockRestore()
    expect(await refundsOf(payment.id)).toHaveLength(0)
  })

  test('does not repeat a reservation that failed for another reason', async () => {
    const payment = await paidPayment(5000)
    const create = vi.spyOn(payload, 'create').mockRejectedValue(new Error('connection lost'))

    await expect(refundPayment(payload, { paymentId: payment.id })).rejects.toThrow('connection lost')

    expect(create).toHaveBeenCalledTimes(1)
  })
})

describe('processRefund when storing the provider\'s answer is aborted as a transient transaction error', () => {
  const reserve = async (payment: Payment) =>
    (await payload.create({
      collection: 'refunds',
      data: { amount: payment.amount, payment: payment.id } as any,
      depth: 0,
    })) as unknown as Refund

  /** Writes to the refund itself; the refunds hook also updates the payment through `payload.update`. */
  const refundWrites = (update: { mock: { calls: unknown[][] } }) =>
    update.mock.calls.filter(([args]) => (args as { collection: string }).collection === 'refunds')

  test('stores the answer on the next attempt', async () => {
    const payment = await paidPayment(5000)
    const reserved = await reserve(payment)
    const update = vi.spyOn(payload, 'update').mockRejectedValueOnce(writeConflict())

    const refund = await processRefund(payload, reserved.id)

    expect(refundWrites(update)).toHaveLength(2)
    expect(refund.status).toBe('succeeded')
    expect(refund.providerId).toBeTruthy()
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test('returns what a concurrent call stored instead of writing again', async () => {
    const payment = await paidPayment(5000)
    const reserved = await reserve(payment)
    const realUpdate = payload.update.bind(payload)
    // The other call's write commits; this call's write is the one MongoDB aborts
    const update = vi.spyOn(payload, 'update').mockImplementationOnce((async (args: any) => {
      await realUpdate(args)
      throw writeConflict()
    }) as any)

    const refund = await processRefund(payload, reserved.id)

    expect(refundWrites(update)).toHaveLength(1)
    expect(refund).toMatchObject({ id: reserved.id, status: 'succeeded' })
    expect(await paymentStatus(payment.id)).toBe('refunded')
  })

  test('does not repeat a write that failed for another reason', async () => {
    const payment = await paidPayment(5000)
    const reserved = await reserve(payment)
    const update = vi.spyOn(payload, 'update').mockRejectedValue(new Error('connection lost'))

    await expect(processRefund(payload, reserved.id)).rejects.toThrow('connection lost')

    expect(update).toHaveBeenCalledTimes(1)
  })
})
