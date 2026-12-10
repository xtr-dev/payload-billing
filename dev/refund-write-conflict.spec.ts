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
    // The payment's status is left out on purpose. Both refunds update it from their own
    // request; MongoDB aborts one of the two writes and the retry sees both refunds, but under
    // Postgres's read-committed isolation each request sums the succeeded refunds without the
    // other's uncommitted one, so the payment can end as `partially_refunded` until one of its
    // refunds changes again.
  })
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
