// removeStoredPaymentRefunds is the one-time cleanup a host runs after upgrading from 0.7.0 or
// older: it unsets the refund list those versions stored on each payment, which only MongoDB
// still holds. The payments collection is renamed and has versions here, so the tests also
// cover that the function finds the collection by its configured slug and reaches the copies
// of the list in stored versions.
// Own database so the documents counted here are only the ones this file creates.
import type { CollectionSlug, Payload } from 'payload'

import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Payment, Refund } from '../src/index'

import { removeStoredPaymentRefunds } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { databaseAdapter, usesMongoDB } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-remove-stored-payment-refunds-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

const PAYMENTS = 'orders' as CollectionSlug
const REFUNDS = 'refunds' as CollectionSlug

let payload: Payload

beforeAll(async () => {
  const config = await buildConfig({
    collections: [],
    db: databaseAdapter({ name: 'remove-stored-payment-refunds', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: {
      disable: true,
    },
    plugins: [
      billingPlugin({
        collections: {
          payments: { slug: 'orders', extend: (collection) => ({ ...collection, versions: true }) },
        },
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: {
      autoGenerate: false,
    },
  })

  payload = await getPayload({ config })
})

afterAll(async () => {
  await payload.db.destroy?.()
  await rm(sqlitePath, { force: true })
  await rm(`${sqlitePath}-wal`, { force: true })
  await rm(`${sqlitePath}-shm`, { force: true })
})

const paidPayment = async () => {
  const created = (await payload.create({
    collection: PAYMENTS,
    data: { amount: 5000, currency: 'EUR', provider: 'test' } as any,
  })) as unknown as Payment
  return (await payload.update({
    id: created.id,
    collection: PAYMENTS,
    data: { status: 'succeeded' } as any,
  })) as unknown as Payment
}

/** Records a refund the provider already made, so no provider call is involved. */
const recordRefund = async (payment: Payment, amount: number) =>
  (await payload.create({
    collection: REFUNDS,
    data: { amount, currency: 'EUR', payment: payment.id, providerId: `re_cleanup_${payment.id}_${amount}`, status: 'succeeded' } as any,
    depth: 0,
  })) as unknown as Refund

describe.runIf(usesMongoDB)('removeStoredPaymentRefunds on MongoDB', () => {
  const db = () => payload.db as any
  const objectId = (id: unknown) => db().collections[PAYMENTS].base.Types.ObjectId.createFromHexString(String(id))

  /** Every stored document of a collection as plain JSON (ids as hex strings, dates as ISO strings). */
  const dump = async (model: any): Promise<Record<string, any>[]> =>
    JSON.parse(JSON.stringify(await model.collection.find({}).sort({ _id: 1 }).toArray()))

  const snapshot = async () => ({
    payments: await dump(db().collections[PAYMENTS]),
    refunds: await dump(db().collections[REFUNDS]),
    versions: await dump(db().versions[PAYMENTS]),
  })

  test('removes the stored list from payments and their versions, changes nothing else, and finds nothing the second time', async () => {
    const withList = await paidPayment()
    const refund = await recordRefund(withList, 100)
    const withEmptyList = await paidPayment()
    const withoutList = await paidPayment()

    // What 0.7.0 left behind; written past Payload, which has no way to store the list any more
    const payments = db().collections[PAYMENTS].collection
    const versions = db().versions[PAYMENTS].collection
    await payments.updateOne({ _id: objectId(withList.id) }, { $set: { refunds: [objectId(refund.id)] } })
    await payments.updateOne({ _id: objectId(withEmptyList.id) }, { $set: { refunds: [] } })
    const { modifiedCount: versionsWithList } = await versions.updateMany(
      { parent: objectId(withList.id) },
      { $set: { 'version.refunds': [objectId(refund.id)] } },
    )
    // Created, paid and partially refunded: one stored version each
    expect(versionsWithList).toBe(3)

    const before = await snapshot()
    expect(before.payments.filter((doc) => 'refunds' in doc)).toHaveLength(2)

    expect(await removeStoredPaymentRefunds(payload)).toBe(2 + versionsWithList)

    // Equal to the documents from before without the list: same fields, same `updatedAt`
    const after = await snapshot()
    expect(after.payments).toEqual(before.payments.map(({ refunds: _removed, ...rest }) => rest))
    expect(after.versions).toEqual(
      before.versions.map((doc) => {
        const { refunds: _removed, ...version } = doc.version
        return { ...doc, version }
      }),
    )
    expect(after.refunds).toEqual(before.refunds)
    expect(after.payments.map((doc) => doc._id)).toContain(String(withoutList.id))

    expect(await removeStoredPaymentRefunds(payload)).toBe(0)
    expect(await snapshot()).toEqual(after)

    // The refund is still the payment's refund: the join never depended on the list
    const read = (await payload.findByID({ id: withList.id, collection: PAYMENTS, depth: 0 })) as unknown as Payment
    expect(read.refunds).toEqual({ docs: [refund.id], hasNextPage: false })
    expect(read.status).toBe('partially_refunded')
  })
})

describe.skipIf(usesMongoDB)('removeStoredPaymentRefunds on a SQL database', () => {
  test('does nothing and returns 0', async () => {
    const payment = await paidPayment()
    const refund = await recordRefund(payment, 100)
    const before = await payload.findByID({ id: payment.id, collection: PAYMENTS, depth: 0 })

    expect(await removeStoredPaymentRefunds(payload)).toBe(0)

    const after = (await payload.findByID({ id: payment.id, collection: PAYMENTS, depth: 0 })) as unknown as Payment
    expect(after).toEqual(before)
    expect(after.refunds).toEqual({ docs: [refund.id], hasNextPage: false })
  })
})
