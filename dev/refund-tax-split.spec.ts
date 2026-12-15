// The tax split of refunds, through Payload: the refunds of a payment together return exactly
// what the payment paid of the invoice's tax, per rate, in however many parts the payment is
// refunded; a refund above what the payment has left carries no tax for the excess; a split
// the caller supplies is checked; and a refund's amount cannot be changed afterwards. The
// arithmetic on its own is in dev/tax-arithmetic.spec.ts.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../src/plugin/types/index'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { errorPaths, restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'refund-tax-split' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites(),
        providers: [testProvider({ enabled: true })],
        tax: { categories: { high: { label: 'VAT 21%', rate: 21 }, low: { label: 'VAT 9%', rate: 9 } } },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'refund-tax-split' })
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

/** An invoice and a succeeded payment for it, of the invoice's amount unless another is given. */
const paid = async (data: Record<string, unknown>, paymentAmount?: number) => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: { ...base, status: 'open', ...data } as never,
  })) as unknown as Invoice
  const payment = (await payload.create({
    collection: 'payments',
    data: {
      amount: paymentAmount ?? invoice.amount,
      currency: 'EUR',
      invoice: invoice.id,
      provider: 'test',
      status: 'succeeded',
    } as never,
  })) as unknown as Payment
  return { invoice, payment }
}

let sequence = 0
/** Records a refund the provider reported, the way a webhook or a sync stores it. */
const record = (payment: Payment, amount: number, extra: Record<string, unknown> = {}) =>
  payload.create({
    collection: 'refunds',
    data: {
      amount,
      currency: 'EUR',
      payment: payment.id,
      providerId: `re_split_${process.pid}_${++sequence}`,
      status: 'succeeded',
      ...extra,
    } as never,
  }) as unknown as Promise<Refund>

/** `amount` in `count` parts, equal but for the last one, which takes what is left. */
const parts = (amount: number, count: number): number[] => {
  const each = Math.floor(amount / count)
  return Array.from({ length: count }, (_, index) => (index === count - 1 ? amount - each * (count - 1) : each))
}

/** Refunds the amounts one after another and adds up what the refunds recorded. */
const refundAll = async (payment: Payment, amounts: number[]) => {
  let taxAmount = 0
  const rowNet: number[] = []
  const rowTax: number[] = []
  for (const amount of amounts) {
    const refund = await record(payment, amount)
    taxAmount += refund.taxAmount ?? 0
    const rows = refund.taxBreakdown ?? []
    // Every refund's rows add up to what it refunded, and none is negative.
    if (rows.length > 0) {
      expect(rows.reduce((sum, row) => sum + row.netAmount + row.taxAmount, 0)).toBe(amount)
    }
    rows.forEach((row, index) => {
      expect(row.netAmount).toBeGreaterThanOrEqual(0)
      expect(row.taxAmount).toBeGreaterThanOrEqual(0)
      rowNet[index] = (rowNet[index] ?? 0) + row.netAmount
      rowTax[index] = (rowTax[index] ?? 0) + row.taxAmount
    })
  }
  return { rowNet, rowTax, taxAmount }
}

// 100.00 at 21%, 50.00 at 9% and 25.00 at 0% with a discount of 10.00: rows of
// 9429 + 1980, 4714 + 424 and 2357 + 0, an amount of 18904 with 2404 tax.
const threeRates = {
  discountAmount: 1000,
  items: [
    { description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 10000 },
    { description: 'B', quantity: 1, taxCategory: 'low', unitAmount: 5000 },
    { description: 'C', quantity: 1, taxRate: 0, unitAmount: 2500 },
  ],
}

describe('refunding a payment completely, in parts', () => {
  test.each([1, 3, 7, 40])('three rates in %i part(s): the refunds add up to the rows of the invoice', async (count) => {
    const { invoice, payment } = await paid(threeRates)
    expect(invoice.amount).toBe(18904)

    const sums = await refundAll(payment, parts(invoice.amount ?? 0, count))

    expect(sums).toEqual({ rowNet: [9429, 4714, 2357], rowTax: [1980, 424, 0], taxAmount: 2404 })
  })

  test('prices including tax, in 7 parts', async () => {
    const { invoice, payment } = await paid({
      items: [
        { description: 'W', quantity: 1, taxCategory: 'high', unitAmount: 999 },
        { description: 'B', quantity: 1, taxCategory: 'low', unitAmount: 1090 },
      ],
      pricesIncludeTax: true,
    })
    expect([invoice.amount, invoice.taxAmount]).toEqual([2089, 263])

    expect(await refundAll(payment, parts(2089, 7))).toEqual({ rowNet: [826, 1000], rowTax: [173, 90], taxAmount: 263 })
  })

  test('a tax total the host supplied, and an invoice without rates, in 7 parts: the one figure, exactly', async () => {
    const overridden = await paid({ items: [{ description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 10000 }], taxAmount: 1999 })
    expect(await refundAll(overridden.payment, parts(11999, 7))).toEqual({ rowNet: [], rowTax: [], taxAmount: 1999 })

    const unrated = await paid({ items: [{ description: 'A', quantity: 1, unitAmount: 10000 }], taxAmount: 2100 })
    expect(await refundAll(unrated.payment, parts(12100, 7))).toEqual({ rowNet: [], rowTax: [], taxAmount: 2100 })
  })

  test('a refund that failed took nothing: the next refunds still add up', async () => {
    const { payment } = await paid(threeRates)

    await record(payment, 6000)
    const failed = await record(payment, 5000, { status: 'failed' })
    const sums = await refundAll(payment, [5000, 7904])

    // 6000 + 5000 + 7904 is the whole payment; the failed 5000 is not part of it.
    const first = (await payload.find({ collection: 'refunds', sort: 'createdAt', where: { payment: { equals: payment.id } } })).docs[0] as unknown as Refund
    expect((first.taxAmount ?? 0) + sums.taxAmount).toBe(2404)
    expect(failed.status).toBe('failed')
  })
})

describe('a payment that is not for the amount of the invoice', () => {
  test('half the invoice paid and refunded: half the tax, and exactly what that payment paid', async () => {
    const { payment } = await paid(threeRates, 9452)

    // Of 18904 the payment paid 9452: 5705 / 2569 / 1178 including 990 / 212 / 0 tax.
    expect(await refundAll(payment, [9452])).toEqual({ rowNet: [4715, 2357, 1178], rowTax: [990, 212, 0], taxAmount: 1202 })

    const inParts = await paid(threeRates, 9452)
    expect(await refundAll(inParts.payment, parts(9452, 7))).toEqual({ rowNet: [4715, 2357, 1178], rowTax: [990, 212, 0], taxAmount: 1202 })
  })

  test('more than the invoice paid: what was paid on top carries no tax, and a full refund returns the tax of the invoice', async () => {
    const { payment } = await paid(threeRates, 20000)

    const half = await record(payment, 10000)
    // Half of everything the payment paid: half the rows (5705 / 2569 / 1178 with 990 / 212
    // tax) and 548 of the 1096 paid on top, which is in no row.
    expect(half.taxAmount).toBe(1202)
    expect((half.taxBreakdown ?? []).reduce((sum, row) => sum + row.netAmount + row.taxAmount, 0)).toBe(9452)

    const remainder = await record(payment, 10000)
    expect((half.taxAmount ?? 0) + (remainder.taxAmount ?? 0)).toBe(2404)
  })
})

describe('an invoice that was lowered after it was paid', () => {
  // Nothing locks a paid invoice, so the payment can end up above the invoice's amount. What
  // it paid on top carries no tax, and the refunds together still return the invoice's tax.
  test.each([
    ['one tax figure of the host, no rates', { items: [{ description: 'A', quantity: 1, unitAmount: 10000 }], taxAmount: 2100 }, { items: [{ description: 'A', quantity: 1, unitAmount: 5000 }], taxAmount: 1050 }],
    ['a tax figure of the host over rated lines', { items: [{ description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 10000 }], taxAmount: 2100 }, { items: [{ description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 5000 }], taxAmount: 1050 }],
    ['rated lines', { items: [{ description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 10000 }] }, { items: [{ description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 5000 }] }],
  ])('%s: two refunds of half the payment each return the tax of the invoice', async (_name, before, after) => {
    const { invoice, payment } = await paid(before)
    expect(payment.amount).toBe(12100)
    const lowered = (await payload.update({ id: invoice.id, collection: 'invoices', data: after as never })) as unknown as Invoice
    expect([lowered.amount, lowered.taxAmount]).toEqual([6050, 1050])

    const first = await record(payment, 6050)
    const second = await record(payment, 6050)

    expect([first.taxAmount, second.taxAmount]).toEqual([525, 525])
  })
})

describe('a refund the provider reports beyond what is left', () => {
  test('is stored, and carries the tax that is left and no more', async () => {
    const { payment } = await paid(threeRates)

    // Twice the payment in one refund. What a provider reports is recorded, not judged.
    const refund = await record(payment, 37808)

    expect(refund.amount).toBe(37808)
    expect(refund.taxAmount).toBe(2404)
    expect((refund.taxBreakdown ?? []).map((row) => [row.netAmount, row.taxAmount])).toEqual([
      [9429, 1980],
      [4714, 424],
      [2357, 0],
    ])
    // Nothing is left for a later one.
    const later = await record(payment, 1000)
    expect(later.taxAmount).toBe(0)
    expect((later.taxBreakdown ?? []).every((row) => row.netAmount === 0 && row.taxAmount === 0)).toBe(true)
  })

  test('a refund without a provider id is still held to what is refundable', async () => {
    const { payment } = await paid(threeRates)
    const manual = (amount: number) =>
      payload.create({ collection: 'refunds', data: { amount, currency: 'EUR', manual: true, payment: payment.id } as never })

    await manual(10000)
    await expect(manual(10000)).rejects.toThrow('Refund amount 10000 exceeds the 8904 still refundable')
  })
})

describe('the amount of a refund', () => {
  test('cannot be changed after the refund is created', async () => {
    const { payment } = await paid(threeRates)
    const refund = await record(payment, 1000)

    const response = await rest('PATCH', `/refunds/${String(refund.id)}`, { amount: 5000 })

    expect(response.status).toBe(400)
    expect(errorPaths(response)).toEqual(['amount'])
    const stored = (await payload.findByID({ id: refund.id, collection: 'refunds' })) as unknown as Refund
    expect([stored.amount, stored.taxAmount]).toEqual([1000, refund.taxAmount])
  })

  test('sent back unchanged, as the admin panel does, is no change', async () => {
    const { payment } = await paid(threeRates)
    const refund = await record(payment, 1000, { status: 'processing' })
    const whole = (await rest('GET', `/refunds/${String(refund.id)}?depth=0`)).body

    const response = await rest('PATCH', `/refunds/${String(refund.id)}`, { ...whole, status: 'failed' })

    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.doc).toMatchObject({ amount: 1000, status: 'failed', taxAmount: refund.taxAmount })
  })
})

describe('a split the caller supplies', () => {
  let payment: Payment
  const refundWith = (extra: Record<string, unknown>) =>
    rest('POST', '/refunds', {
      amount: 1000,
      currency: 'EUR',
      payment: payment.id,
      providerId: `re_supplied_${process.pid}_${++sequence}`,
      ...extra,
    })

  beforeAll(async () => {
    payment = (await paid(threeRates)).payment
  })

  test.each([
    ['more tax than was refunded', { taxAmount: 999999 }, 'taxAmount'],
    ['a negative tax amount', { taxAmount: -1 }, 'taxAmount'],
    ['a fractional tax amount', { taxAmount: 10.5 }, 'taxAmount'],
    ['a tax amount that is text', { taxAmount: 'abc' }, 'taxAmount'],
    ['a negative net amount in a row', { taxAmount: 100, taxBreakdown: [{ netAmount: -5, rate: 21, taxAmount: 100 }] }, 'taxBreakdown.0.netAmount'],
    ['a fractional tax amount in a row', { taxBreakdown: [{ netAmount: 500, rate: 21, taxAmount: 10.5 }] }, 'taxBreakdown.0.taxAmount'],
    ['a rate the plugin cannot read', { taxBreakdown: [{ netAmount: 500, rate: 150, taxAmount: 10 }] }, 'taxBreakdown.0.rate'],
    ['rows whose tax is not the tax amount', { taxAmount: 174, taxBreakdown: [{ netAmount: 826, rate: 21, taxAmount: 173 }] }, 'taxAmount'],
    ['rows that add up to more than was refunded', { taxBreakdown: [{ netAmount: 900, rate: 21, taxAmount: 189 }] }, 'taxBreakdown'],
  ])('is refused with %s', async (_name, extra, path) => {
    const before = (await payload.count({ collection: 'refunds' })).totalDocs

    const response = await refundWith(extra)

    expect(response.status, JSON.stringify(response.body)).toBe(400)
    expect(errorPaths(response)).toContain(path)
    expect((await payload.count({ collection: 'refunds' })).totalDocs).toBe(before)
  })

  test('is stored when it holds together; rows without a total get their sum', async () => {
    const withTotal = await refundWith({ taxAmount: 0 })
    expect(withTotal.status).toBe(201)
    expect(withTotal.body.doc).toMatchObject({ taxAmount: 0, taxBreakdown: [] })

    const withRows = await refundWith({ taxBreakdown: [{ netAmount: 826, rate: 21, taxAmount: 174 }] })
    expect(withRows.status).toBe(201)
    expect(withRows.body.doc?.taxAmount).toBe(174)
  })

  test('a changed split on an update is checked the same way', async () => {
    const refund = (await refundWith({ taxAmount: 100 })).body.doc as Record<string, any>

    const refused = await rest('PATCH', `/refunds/${String(refund.id)}`, { taxAmount: 5000 })
    expect(refused.status).toBe(400)
    expect(errorPaths(refused)).toEqual(['taxAmount'])

    const accepted = await rest('PATCH', `/refunds/${String(refund.id)}`, { taxAmount: 150 })
    expect(accepted.status).toBe(200)
    expect(accepted.body.doc?.taxAmount).toBe(150)
  })
})
