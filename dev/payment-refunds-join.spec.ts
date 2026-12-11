// `payment.refunds` is a join: Payload computes it on read from the refunds whose `payment`
// field points at the payment. Nothing is stored on the payment, so there is no list a hook
// has to keep in step and no way for it to miss a refund.
import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Payment, Refund } from '../src/index'

import { devUser } from './helpers/credentials'
import { usesMongoDB } from './helpers/databaseAdapter'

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

/** Records a refund the provider already made, so no provider call is involved. */
const recordRefund = async (payment: Payment, amount: number, status: Refund['status'] = 'succeeded') =>
  (await payload.create({
    collection: 'refunds',
    data: {
      amount,
      currency: 'EUR',
      payment: payment.id,
      providerId: `re_join_${payment.id}_${amount}_${status}`,
      status,
    } as any,
    depth: 0,
  })) as unknown as Refund

const read = async (id: Payment['id'], options: Record<string, unknown> = {}) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0, ...options })) as unknown as Payment

describe('payment.refunds', () => {
  test('is an empty join result on a payment without refunds', async () => {
    const payment = await paidPayment()

    expect((await read(payment.id)).refunds).toEqual({ docs: [], hasNextPage: false })
  })

  test('lists the refunds of this payment only, oldest first, as ids at depth 0', async () => {
    const payment = await paidPayment()
    const other = await paidPayment()
    const first = await recordRefund(payment, 100)
    const second = await recordRefund(payment, 200, 'failed')
    await recordRefund(other, 300)

    expect((await read(payment.id)).refunds).toEqual({ docs: [first.id, second.id], hasNextPage: false })
  })

  test('holds the refund documents at depth 1', async () => {
    const payment = await paidPayment()
    const refund = await recordRefund(payment, 100)

    const docs = (await read(payment.id, { depth: 1 })).refunds?.docs as Refund[]
    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({ id: refund.id, amount: 100, status: 'succeeded' })
  })

  test('holds 10 refunds unless the read asks for another limit, and says when there are more', async () => {
    const payment = await paidPayment(5000)
    for (let amount = 1; amount <= 11; amount++) {
      await recordRefund(payment, amount)
    }

    const byDefault = (await read(payment.id)).refunds
    expect(byDefault?.docs).toHaveLength(10)
    expect(byDefault?.hasNextPage).toBe(true)

    const all = (await read(payment.id, { joins: { refunds: { limit: 0 } } })).refunds
    expect(all?.docs).toHaveLength(11)
    expect(all?.hasNextPage).toBe(false)

    const counted = (await read(payment.id, { joins: { refunds: { count: true, limit: 1 } } })).refunds
    expect(counted?.totalDocs).toBe(11)
  })

  test('is left out of a read with joins switched off', async () => {
    const payment = await paidPayment()
    await recordRefund(payment, 100)

    expect((await read(payment.id, { joins: false })).refunds).toBeUndefined()
  })

  test('is not part of what create and update return; read the payment to get it', async () => {
    const payment = await paidPayment()
    await recordRefund(payment, 100)

    const updated = (await payload.update({
      id: payment.id,
      collection: 'payments',
      data: { description: 'Updated' } as any,
      depth: 0,
    })) as unknown as Payment

    expect(payment.refunds).toBeUndefined()
    expect(updated.refunds).toBeUndefined()
    expect((await read(payment.id)).refunds?.docs).toHaveLength(1)
  })

  test('cannot be written: a value sent on create or update is ignored', async () => {
    const other = await paidPayment()
    const foreign = await recordRefund(other, 100)

    const created = (await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test', refunds: [foreign.id] } as any,
    })) as unknown as Payment
    expect((await read(created.id)).refunds).toEqual({ docs: [], hasNextPage: false })

    await payload.update({ id: created.id, collection: 'payments', data: { refunds: [foreign.id] } as any })
    expect((await read(created.id)).refunds).toEqual({ docs: [], hasNextPage: false })
    expect((await read(other.id)).refunds).toEqual({ docs: [foreign.id], hasNextPage: false })
  })

  test('shows every one of several refunds created at the same time', async () => {
    const payment = await paidPayment(5000)

    const refunds = await Promise.all([100, 200, 300, 400].map((amount) => recordRefund(payment, amount, 'processing')))

    const ids = (await read(payment.id)).refunds?.docs ?? []
    expect([...ids].sort()).toEqual(refunds.map((refund) => refund.id).sort())
  })

  test('no longer lists a refund that was deleted', async () => {
    const payment = await paidPayment()
    const kept = await recordRefund(payment, 100, 'failed')
    const removed = await recordRefund(payment, 200, 'failed')

    await payload.delete({ id: removed.id, collection: 'refunds' })

    expect((await read(payment.id)).refunds).toEqual({ docs: [kept.id], hasNextPage: false })
  })

  test('can be used to find payments by their refunds', async () => {
    const payment = await paidPayment()
    await recordRefund(payment, 100, 'canceled')

    const found = await payload.find({
      collection: 'payments',
      depth: 0,
      where: { and: [{ id: { equals: payment.id } }, { 'refunds.status': { equals: 'canceled' } }] },
    })
    expect(found.docs.map((doc) => doc.id)).toEqual([payment.id])
  })
})

// Only MongoDB keeps a value the schema no longer has: the list of refund ids that versions up
// to 0.7.0 stored on the payment stays in the document. On the SQL adapters it lived in a table
// of its own, which the upgrade migration drops, so there is nothing to test there.
//
// Payload puts the join's result over the stored list only on a read that runs the join. On
// every other path (the document an update or delete returns, `joins: false`, GraphQL) the list
// used to reach Payload's relationship population, which threw `Cannot set properties of
// undefined (setting '0')`. These payments keep the list for the whole test: the plugin has to
// work without the host having removed it.
describe.runIf(usesMongoDB)('a payment that still holds the refund list of an older version', () => {
  const model = () => (payload.db as any).collections.payments
  const objectId = (id: unknown) => model().base.Types.ObjectId.createFromHexString(String(id))
  const storedList = async (payment: Payment) => (await model().collection.findOne({ _id: objectId(payment.id) }))?.refunds

  /**
   * A paid payment of 5000 with one succeeded refund of 100, as 0.7.0 left it: the stored list
   * holds that refund and one that no longer exists, so it differs from what the join finds.
   * Written past Payload, which has no way to store the list any more.
   */
  const paymentWithStoredList = async () => {
    const payment = await paidPayment()
    const refund = await recordRefund(payment, 100)
    const deleted = new (model().base.Types.ObjectId)()
    await model().collection.updateOne({ _id: objectId(payment.id) }, { $set: { refunds: [objectId(refund.id), deleted] } })
    return { deleted: String(deleted), payment, refund }
  }

  test('reads show the join, not the stored list', async () => {
    const { payment, refund } = await paymentWithStoredList()
    const second = await recordRefund(payment, 200, 'failed')

    expect((await read(payment.id)).refunds).toEqual({ docs: [refund.id, second.id], hasNextPage: false })
    const found = await payload.find({ collection: 'payments', depth: 0, where: { id: { equals: payment.id } } })
    expect((found.docs[0] as unknown as Payment).refunds?.docs).toEqual([refund.id, second.id])
  })

  test('a read with joins switched off leaves the field out instead of failing', async () => {
    const { payment } = await paymentWithStoredList()

    expect((await read(payment.id, { joins: false })).refunds).toBeUndefined()
    expect((await read(payment.id, { depth: 1, joins: false })).refunds).toBeUndefined()
  })

  test('can be updated, and the update does not write to the stored list', async () => {
    const { deleted, payment, refund } = await paymentWithStoredList()

    const updated = (await payload.update({
      id: payment.id,
      collection: 'payments',
      data: { description: 'After the upgrade' } as any,
      depth: 0,
    })) as unknown as Payment

    expect(updated.description).toBe('After the upgrade')
    expect(updated.refunds).toBeUndefined()
    expect((await storedList(payment)).map(String)).toEqual([String(refund.id), deleted])
  })

  test('becomes refunded when a later refund covers the rest', async () => {
    const { payment } = await paymentWithStoredList()

    // The refund's hook updates the payment's status in the same request
    await recordRefund(payment, 4900)

    const after = await read(payment.id)
    expect(after.status).toBe('refunded')
    expect(after.refunds?.docs).toHaveLength(2)
  })

  test('is served over GraphQL with the refunds of the join', async () => {
    const { payment, refund } = await paymentWithStoredList()
    const { token } = await payload.login({ collection: 'users', data: devUser })

    const response = await GRAPHQL_POST(config)(
      new Request('http://localhost:3000/api/graphql', {
        body: JSON.stringify({ query: `{ Payment(id: "${payment.id}") { refunds { docs { id } } } }` }),
        headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
        method: 'POST',
      }),
    )

    expect(await response.json()).toEqual({ data: { Payment: { refunds: { docs: [{ id: refund.id }] } } } })
  })

  test('can be deleted', async () => {
    const { payment, refund } = await paymentWithStoredList()
    await payload.delete({ id: refund.id, collection: 'refunds' })

    await payload.delete({ id: payment.id, collection: 'payments' })

    expect(await payload.findByID({ id: payment.id, collection: 'payments', disableErrors: true })).toBeNull()
  })
})
