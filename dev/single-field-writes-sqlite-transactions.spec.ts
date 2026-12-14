// A refund's request writes the `updatedAt` of its payment before it sums the payment's refunds,
// so that it is the only one deriving the payment's status. It does so inside a transaction
// only. Postgres and MongoDB run single-field-writes.spec.ts in transactions; SQLite has them
// when the adapter is given `transactionOptions`, which is what this file adds.
//
// A file of its own, because it needs a second Payload instance with another database adapter,
// and the oldest supported Payload (3.37) keeps one instance per process.
import type { Payload } from 'payload'

import { expectTransactions, testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import { refundPayment } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload | undefined

afterAll(async () => {
  await payload?.db.destroy?.()
})

describe.runIf(testAdapterName() === 'sqlite')('SQLite with transactionOptions', () => {
  test('a payment that a refund makes partially refunded keeps the rest of its fields', async () => {
    const config = await buildConfig({
      collections: [],
      db: testDatabaseAdapter({ name: 'single-field-writes-tx', transactions: true }),
      email: testEmailAdapter,
      graphQL: { disable: true },
      plugins: [billingPlugin({ providers: [testProvider({ enabled: true })] })],
      secret: 'test-secret_key',
      typescript: { autoGenerate: false },
    })
    payload = await getPayload({ config, key: 'single-field-writes-tx' })
    await expectTransactions(payload, { transactions: true })
    const read = (id: number | string) => payload!.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

    const created = (await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', description: 'Order 1001', metadata: { order: '1001' }, provider: 'test' } as never,
    })) as unknown as Doc
    await payload.update({ id: created.id, collection: 'payments', data: { status: 'succeeded' } as never })
    const payment = await read(created.id)
    expect(payment).toMatchObject({ amount: 5000, currency: 'EUR', description: 'Order 1001', provider: 'test', status: 'succeeded' })

    await refundPayment(payload, { amount: 2000, paymentId: payment.id })

    const stored = await read(payment.id)
    expect(stored.status).toBe('partially_refunded')
    // `version` counts the status changes and `refunds` lists the refund that was just made.
    const { refunds: _refunds, status: _status, updatedAt: _updatedAt, version: _version, ...kept } = stored
    const { refunds: _before, status: _was, updatedAt: _at, version: _counted, ...expected } = payment
    expect(kept).toEqual(expected)
  })
})
