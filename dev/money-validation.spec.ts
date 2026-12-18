// Every figure of money the plugin stores is a whole number of cents that a JavaScript number
// holds exactly (at most Number.MAX_SAFE_INTEGER). Anything else is refused with HTTP 400 and
// the field's path before anything is written: a fraction, a string or object where a number
// belongs, a negative tax amount, and an amount of 2^53 cents or more.
//
// The last one matters most on SQLite: its driver refuses to return an integer above the
// maximum, so one stored invoice with such an amount made every list of invoices fail. These
// tests go through REST, where such values arrive, and check after every refusal that nothing
// was stored and the list still answers.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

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
    db: testDatabaseAdapter({ name: 'money-validation' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites(),
        providers: [testProvider({ enabled: true })],
        tax: { categories: { high: { label: 'VAT 21%', rate: 21 } } },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'money-validation' })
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
const invoiceWith = (items: unknown[], extra: Record<string, unknown> = {}) => ({ ...base, items, ...extra })
const line = (extra: Record<string, unknown> = {}) => ({ description: 'Line', quantity: 1, unitAmount: 1000, ...extra })

const count = async (collection: 'invoices' | 'payments' | 'refunds') => (await payload.count({ collection })).totalDocs

/**
 * Sends a create that must be refused: HTTP 400 naming `path`, no document stored, and the
 * collection's list still answers 200 afterwards.
 */
const expectRefusedCreate = async (collection: 'invoices' | 'payments' | 'refunds', body: unknown, path: string) => {
  const before = await count(collection)
  const response = await rest('POST', `/${collection}`, body)

  expect(response.status, JSON.stringify(response.body)).toBe(400)
  expect(errorPaths(response)).toContain(path)
  expect(await count(collection)).toBe(before)
  const list = await rest('GET', `/${collection}?limit=1000`)
  expect(list.status).toBe(200)
  expect(list.body.totalDocs).toBe(before)
}

const MAX = Number.MAX_SAFE_INTEGER

describe('creating an invoice', () => {
  test.each([
    ['a unit amount of 2^53 cents', invoiceWith([line({ unitAmount: 2 ** 53 })]), 'items.0.unitAmount'],
    ['a unit amount of 1e21 cents', invoiceWith([line({ unitAmount: 1e21 })]), 'items.0.unitAmount'],
    ['a unit amount of 1e308 cents', invoiceWith([line({ unitAmount: 1e308 })]), 'items.0.unitAmount'],
    ['a quantity of 2^53', invoiceWith([line({ quantity: 2 ** 53, unitAmount: 1 })]), 'items.0.quantity'],
    ['a line total above the maximum', invoiceWith([line({ quantity: 3, unitAmount: 4e15 })]), 'items.0.totalAmount'],
    ['a subtotal above the maximum', invoiceWith([line({ unitAmount: 5e15 }), line({ unitAmount: 5e15 })]), 'subtotal'],
    ['tax that pushes the total above the maximum', invoiceWith([line({ taxRate: 21, unitAmount: MAX })]), 'amount'],
    ['a total of 1.6e16 from 8e15 at 100%', invoiceWith([line({ quantity: 2, taxRate: 100, unitAmount: 4e15 })]), 'amount'],
    ['a host tax figure that pushes the total above the maximum', invoiceWith([line({ unitAmount: MAX })], { taxAmount: 1 }), 'amount'],
    ['a tax figure above the maximum', invoiceWith([line()], { taxAmount: 1e30 }), 'taxAmount'],
  ])('refuses %s', async (_name, body, path) => {
    await expectRefusedCreate('invoices', body, path)
  })

  test.each([
    ['a fractional quantity with a rate', invoiceWith([line({ quantity: 1.5, taxRate: 21, unitAmount: 333 })]), 'items.0.quantity'],
    ['a fractional quantity without a rate', invoiceWith([line({ quantity: 1.5, unitAmount: 333 })]), 'items.0.quantity'],
    ['a fractional unit amount with a rate', invoiceWith([line({ taxRate: 21, unitAmount: 0.5 })]), 'items.0.unitAmount'],
    ['a fractional unit amount without a rate', invoiceWith([line({ unitAmount: 0.5 })]), 'items.0.unitAmount'],
    ['a fractional credit line, on that line', invoiceWith([line(), line({ unitAmount: -0.5 })]), 'items.1.unitAmount'],
    ['a quantity of 0', invoiceWith([line({ quantity: 0 })]), 'items.0.quantity'],
    ['a fractional discount with a rate', invoiceWith([line({ taxRate: 21 })], { discountAmount: 0.5 }), 'discountAmount'],
    ['a fractional discount without a rate', invoiceWith([line()], { discountAmount: 0.5 }), 'discountAmount'],
    ['a discount that is text', invoiceWith([line()], { discountAmount: 'abc' }), 'discountAmount'],
    ['a discount that is an object', invoiceWith([line({ taxRate: 21 })], { discountAmount: {} }), 'discountAmount'],
    ['a negative discount', invoiceWith([line()], { discountAmount: -5 }), 'discountAmount'],
    ['a fractional tax amount', invoiceWith([line()], { taxAmount: 0.5 }), 'taxAmount'],
    ['a negative tax amount', invoiceWith([line()], { taxAmount: -5000 }), 'taxAmount'],
    ['a tax amount that is text', invoiceWith([line()], { taxAmount: 'abc' }), 'taxAmount'],
    ['a tax amount that is text, with a rate', invoiceWith([line({ taxRate: 21 })], { taxAmount: 'abc' }), 'taxAmount'],
    ['more tax than the total when the prices include tax', invoiceWith([line()], { pricesIncludeTax: true, taxAmount: 5000 }), 'taxAmount'],
  ])('refuses %s', async (_name, body, path) => {
    await expectRefusedCreate('invoices', body, path)
  })

  test.each([
    ['a tax category that is a number', invoiceWith([line({ taxCategory: 123 })]), 'items.0.taxCategory'],
    ['a tax category that is an object', invoiceWith([line({ taxCategory: { a: 1 } })]), 'items.0.taxCategory'],
    ['a rate that is not exactly a number with four decimals (0.1 + 0.2)', invoiceWith([line({ taxRate: 0.1 + 0.2 })]), 'items.0.taxRate'],
    ['a rate of 21.00000000001', invoiceWith([line({ taxRate: 21.00000000001 })]), 'items.0.taxRate'],
    ['a rate of 20.99999999999', invoiceWith([line({ taxRate: 20.99999999999 })]), 'items.0.taxRate'],
    ['a rate of 1e-9', invoiceWith([line({ taxRate: 1e-9 })]), 'items.0.taxRate'],
    ['a currency that is a number', invoiceWith([line()], { currency: 123 }), 'currency'],
    ['a currency that is an object', invoiceWith([line()], { currency: { code: 'EUR' } }), 'currency'],
  ])('refuses %s', async (_name, body, path) => {
    await expectRefusedCreate('invoices', body, path)
  })

  test('the Local API refuses NaN as a tax amount, which a host calculation on a missing value produces', async () => {
    const before = await count('invoices')

    await expect(
      payload.create({ collection: 'invoices', data: invoiceWith([line()], { taxAmount: Number.NaN }) as never }),
    ).rejects.toMatchObject({ status: 400 })
    expect(await count('invoices')).toBe(before)
  })

  test('accepts large amounts below the maximum, and the largest amount itself', async () => {
    const large = await rest('POST', '/invoices', invoiceWith([line({ taxRate: 21, unitAmount: 1e12 })]))
    expect(large.status).toBe(201)
    expect(large.body.doc).toMatchObject({ amount: 1_210_000_000_000, subtotal: 1e12, taxAmount: 210_000_000_000 })

    const largest = await rest('POST', '/invoices', invoiceWith([line({ unitAmount: MAX })]))
    expect(largest.status).toBe(201)
    expect(largest.body.doc).toMatchObject({ amount: MAX, subtotal: MAX, taxAmount: 0 })

    // Both are read back as the numbers they are, on every database.
    const list = await rest('GET', '/invoices?limit=1000')
    expect(list.status).toBe(200)
    expect(list.body.docs?.map((doc) => doc.amount)).toEqual(expect.arrayContaining([1_210_000_000_000, MAX]))
  })
})

describe('updating an invoice', () => {
  let invoice: Record<string, any>
  let unrated: Record<string, any>

  beforeAll(async () => {
    invoice = (await rest('POST', '/invoices', invoiceWith([line({ taxRate: 21 })]))).body.doc as Record<string, any>
    unrated = (await rest('POST', '/invoices', invoiceWith([line()], { taxAmount: 210 }))).body.doc as Record<string, any>
  })

  /** An update that must be refused with 400 on `path` and leave the stored invoice as it was. */
  const expectRefusedUpdate = async (id: unknown, body: unknown, path: string) => {
    const before = (await rest('GET', `/invoices/${String(id)}`)).body
    const response = await rest('PATCH', `/invoices/${String(id)}`, body)

    expect(response.status, JSON.stringify(response.body)).toBe(400)
    expect(errorPaths(response)).toContain(path)
    expect((await rest('GET', `/invoices/${String(id)}`)).body).toEqual(before)
  }

  test('a line without a unit amount is reported on that line, not as a discount above the subtotal', async () => {
    const discounted = (await rest('POST', '/invoices', invoiceWith([line()], { discountAmount: 100 }))).body.doc as Record<string, any>

    const response = await rest('PATCH', `/invoices/${String(discounted.id)}`, { items: [{ description: 'No price' }] })

    expect(response.status, JSON.stringify(response.body)).toBe(400)
    expect(errorPaths(response)).toEqual(['items.0.unitAmount'])
  })

  test.each([
    ['a discount that is text', { discountAmount: 'abc' }, 'discountAmount'],
    ['a discount that is an object', { discountAmount: {} }, 'discountAmount'],
    ['a fractional discount', { discountAmount: 0.5 }, 'discountAmount'],
    ['a negative discount', { discountAmount: -5 }, 'discountAmount'],
    ['a tax amount that is text', { taxAmount: 'abc' }, 'taxAmount'],
    ['a fractional tax amount', { taxAmount: 0.1 }, 'taxAmount'],
    ['a negative tax amount', { taxAmount: -1 }, 'taxAmount'],
    ['a tax amount of 1e30', { taxAmount: 1e30 }, 'taxAmount'],
    ['a fractional quantity', { items: [line({ quantity: 1.5, taxRate: 21 })] }, 'items.0.quantity'],
    ['a unit amount of 2^53', { items: [line({ unitAmount: 2 ** 53 })] }, 'items.0.unitAmount'],
    ['a tax category that is a number', { items: [line({ taxCategory: 123 })] }, 'items.0.taxCategory'],
    ['a currency that is not a code', { currency: 'XXQ' }, 'currency'],
    ['a currency that is a number', { currency: 123 }, 'currency'],
  ])('refuses %s on an invoice with a rate, and on one without', async (_name, body, path) => {
    await expectRefusedUpdate(invoice.id, body, path)
    await expectRefusedUpdate(unrated.id, body, path)
  })

  test('refuses them in a bulk update too, and changes no invoice', async () => {
    const before = (await rest('GET', '/invoices?limit=1000&sort=createdAt')).body.docs
    const response = await rest('PATCH', '/invoices?where[amount][greater_than]=0', { discountAmount: 0.5 })

    // Payload reports a bulk update per document: 200 with the errors, or 400 when all fail.
    expect(JSON.stringify(response.body)).toContain('discountAmount')
    expect((await rest('GET', '/invoices?limit=1000&sort=createdAt')).body.docs).toEqual(before)
  })

  test('a valid currency in another capitalisation is accepted', async () => {
    const response = await rest('PATCH', `/invoices/${String(unrated.id)}`, { currency: 'usd' })

    expect(response.status).toBe(200)
    expect(response.body.doc?.currency).toBe('usd')
  })
})

describe('payments and refunds', () => {
  const paymentWith = (amount: unknown) => ({ amount, currency: 'EUR', provider: 'test', status: 'succeeded' })

  test.each([
    ['2^53 cents', 2 ** 53],
    ['a fraction of a cent', 10.5],
    ['text', 'abc'],
  ])('a payment of %s is refused', async (_name, amount) => {
    await expectRefusedCreate('payments', paymentWith(amount), 'amount')
  })

  test('the amount of a payment cannot be changed to 2^53 either', async () => {
    const payment = await payload.create({ collection: 'payments', data: paymentWith(5000) as never })

    const response = await rest('PATCH', `/payments/${String(payment.id)}`, { amount: 2 ** 53 })
    expect(response.status).toBe(400)
    expect(errorPaths(response)).toContain('amount')
    expect((await payload.findByID({ id: payment.id, collection: 'payments' })).amount).toBe(5000)
    expect((await rest('GET', '/payments')).status).toBe(200)
  })

  test.each([
    ['2^53 cents', 2 ** 53],
    ['a fraction of a cent', 10.5],
    ['text', 'abc'],
  ])('a recorded refund of %s is refused', async (_name, amount) => {
    const payment = await payload.create({ collection: 'payments', data: paymentWith(5000) as never })

    await expectRefusedCreate(
      'refunds',
      { amount, currency: 'EUR', payment: payment.id, providerId: `re_validation_${String(amount)}` },
      'amount',
    )
  })
})

