// Two refunds of one payment that are created at the same moment. Each refund's tax split
// depends on the refunds of the payment that came before it, so the second of the two has to
// see the first: otherwise both are split as the first refund of the payment, and together
// they return more tax than the invoice has.
//
// The overlap is forced here: a hook of the test holds every refund back between the moment
// its split is calculated and the moment it is stored, which is where two requests on two
// servers overlap by chance.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../src/plugin/types/index'

import { refundPayment } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

/** How long the test's hook holds a refund back before it is stored, in milliseconds. */
const HOLD_MS = 150

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'refund-concurrent-split' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites({
          refunds: {
            extend: (collection) => ({
              ...collection,
              hooks: {
                ...collection.hooks,
                // After the plugin's own hook, which has calculated the split by now.
                beforeChange: [
                  ...(collection.hooks?.beforeChange ?? []),
                  async ({ operation }) => {
                    if (operation === 'create') {
                      await new Promise((resolve) => setTimeout(resolve, HOLD_MS))
                    }
                  },
                ],
              },
            }),
          },
        }),
        providers: [testProvider({ defaultDelay: 0, enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'refund-concurrent-split' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload.db.destroy?.()
})

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}

/** A succeeded payment of 6 cents for an invoice of 5 cents at 21%: 1 cent of tax. */
const paidSixCents = async (): Promise<Payment> => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: { ...base, items: [{ description: 'A', quantity: 1, taxRate: 21, unitAmount: 5 }], status: 'open' } as never,
  })) as unknown as Invoice
  expect([invoice.amount, invoice.taxAmount]).toEqual([6, 1])
  return (await payload.create({
    collection: 'payments',
    data: { amount: 6, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'succeeded' } as never,
  })) as unknown as Payment
}

const refundsWithStatus = async (payment: Payment, status: Refund['status']): Promise<Refund[]> =>
  (
    await payload.find({
      collection: 'refunds',
      depth: 0,
      where: { and: [{ payment: { equals: payment.id } }, { status: { equals: status } }] },
    })
  ).docs as unknown as Refund[]

const succeededRefunds = (payment: Payment) => refundsWithStatus(payment, 'succeeded')

describe('two refunds of one payment at the same moment', () => {
  test('one after the other: the first carries the cent of tax, the second none', async () => {
    const payment = await paidSixCents()

    const first = await refundPayment(payload, { amount: 3, paymentId: payment.id })
    const second = await refundPayment(payload, { amount: 3, paymentId: payment.id })

    expect([first.taxAmount, second.taxAmount]).toEqual([1, 0])
  })

  test('through refundPayment: together they return the tax of the invoice, not twice the first split', async () => {
    const payment = await paidSixCents()

    const refunds = await Promise.all([
      refundPayment(payload, { amount: 3, paymentId: payment.id }),
      refundPayment(payload, { amount: 3, paymentId: payment.id }),
    ])

    expect(refunds.map((refund) => refund.status)).toEqual(['succeeded', 'succeeded'])
    const stored = await succeededRefunds(payment)
    expect(stored.map((refund) => refund.amount)).toEqual([3, 3])
    expect(stored.map((refund) => refund.taxAmount ?? 0).sort()).toEqual([0, 1])
  })

  // Over REST a refund cannot be stored as succeeded, so these two are records with a provider
  // id that wait for the provider's report. Their split is settled when they are created.
  test('through REST, as refunds made at the provider: a refund that is stored saw the other one', async () => {
    const payment = await paidSixCents()
    const report = (providerId: string) =>
      rest('POST', '/refunds', { amount: 3, currency: 'EUR', payment: payment.id, providerId })

    const answers = await Promise.all([report(`re_race_${process.pid}_a`), report(`re_race_${process.pid}_b`)])

    // On a database that makes the second request wait, both are stored. Where the database
    // ends one of two overlapping transactions instead, that request is told to try again and
    // nothing of it is stored.
    const statuses = answers.map((answer) => answer.status).sort()
    expect([[201, 201], [201, 503]]).toContainEqual(statuses)
    const stored = await refundsWithStatus(payment, 'pending')
    expect(stored).toHaveLength(statuses[1] === 201 ? 2 : 1)
    expect(stored.reduce((sum, refund) => sum + (refund.taxAmount ?? 0), 0)).toBe(1)

    if (statuses[1] === 503) {
      const again = await report(`re_race_${process.pid}_c`)
      expect(again.status).toBe(201)
      expect(again.body.doc?.taxAmount).toBe(0)
    }
  })
})
