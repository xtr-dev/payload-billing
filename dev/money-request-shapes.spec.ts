// What a request may send where the plugin expects a number or a list of lines, beyond the
// figure rules of dev/money-validation.spec.ts:
//
// - Text in a number field is accepted only when the whole text is a plain decimal number
//   ("12", "9.975"). Payload itself reads text with `parseFloat`, which stops at the first
//   character it does not understand, so "1,000" would be stored as 1 and "12abc" as 12.
// - `items` must be a list of lines. Payload takes a number there as a row count and stores an
//   invoice without lines.
// - A line's row id must not be used twice in one request, nor belong to another invoice.
//
// Every refusal is HTTP 400 naming the field, and nothing is stored or changed by it.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../src/plugin/types/index'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { usesMongoDB } from './helpers/databaseAdapter'
import { errorPaths, restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'money-request-shapes' }),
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
  payload = await getPayload({ config, key: 'money-request-shapes' })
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
const line = (extra: Record<string, unknown> = {}) => ({ description: 'Line', quantity: 1, unitAmount: 1000, ...extra })

type Collection = 'invoices' | 'payments' | 'refunds'

/** Everything stored in the three collections, to show that a refusal changed nothing. */
const everything = async () => {
  const docs: Record<string, unknown> = {}
  for (const collection of ['invoices', 'payments', 'refunds'] as const) {
    docs[collection] = (await payload.find({ collection, depth: 0, limit: 1000, pagination: false, sort: 'createdAt' })).docs
  }
  return JSON.stringify(docs)
}

/** Runs a request that must be refused with 400 on `path` and must leave every document as it was. */
const expectRefused = async (send: () => Promise<{ body: unknown; status: number }>, path: string) => {
  const before = await everything()
  const response = await send()
  expect(response.status, JSON.stringify(response.body)).toBe(400)
  expect(errorPaths(response as never)).toContain(path)
  expect(await everything()).toBe(before)
}

/** The status and field paths of a refusal thrown by the Local API, in the shape `expectRefused` reads. */
const local = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return { body: { errors: [] }, status: 200 }
  } catch (error) {
    const { data, message, status } = error as { data?: unknown; message: string; status?: number }
    return { body: { errors: [{ data, message }] }, status: status ?? 500 }
  }
}

/** Text that `parseFloat` reads as a number although it is not one, with what it would store. */
const NOT_NUMBERS: [string, number][] = [
  ['1,000', 1],
  ['12,5', 12],
  ['12abc', 12],
  ['0x10', 0],
  ['1e3', 1000],
  [' 12 ', 12],
  ['+12', 12],
  ['12.', 12],
  ['1 000', 1],
  ['12\n', 12],
]

const createInvoice = (data: Record<string, unknown>) =>
  payload.create({ collection: 'invoices', data: { ...base, ...data } as never }) as unknown as Promise<Invoice>

describe('text where a number belongs', () => {
  describe.each(NOT_NUMBERS)('%j', (text) => {
    test.each([
      ['items.0.unitAmount', { items: [line({ unitAmount: text })] }],
      ['items.0.quantity', { items: [line({ quantity: text })] }],
      ['items.1.taxRate', { items: [line(), line({ taxRate: text })] }],
      ['discountAmount', { discountAmount: text, items: [line()] }],
      ['taxAmount', { items: [line()], taxAmount: text }],
      // Fields the plugin calculates: a value sent for them is overwritten, text is refused all the same.
      ['subtotal', { items: [line()], subtotal: text }],
      ['amount', { amount: text, items: [line()] }],
      ['items.0.totalAmount', { items: [line({ totalAmount: text })] }],
      ['taxBreakdown.0.netAmount', { items: [line()], taxBreakdown: [{ netAmount: text, rate: 21, taxAmount: 0 }] }],
    ])('is refused on %s when an invoice is created', async (path, data) => {
      await expectRefused(() => rest('POST', '/invoices', { ...base, ...data }), path)
      await expectRefused(() => local(() => createInvoice(data)), path)
    })
  })

  test.each([
    ['items.0.unitAmount', (id: string) => ({ items: [{ id, ...line({ unitAmount: '1,000' }) }] })],
    ['items.0.quantity', (id: string) => ({ items: [{ id, ...line({ quantity: '2abc' }) }] })],
    ['items.0.taxRate', (id: string) => ({ items: [{ id, ...line({ taxRate: '21%' }) }] })],
    ['discountAmount', () => ({ discountAmount: '1,5' })],
    ['taxAmount', () => ({ taxAmount: '1.000,00' })],
  ])('is refused on %s when an invoice is updated: by id, in bulk and through the Local API', async (path, change) => {
    const invoice = await createInvoice({ items: [line()], notes: `text-update-${path}` })
    const data = change(String(invoice.items[0].id))

    await expectRefused(() => rest('PATCH', `/invoices/${String(invoice.id)}`, data), path)
    await expectRefused(() => rest('PATCH', `/invoices?where[notes][equals]=text-update-${path}`, data), path)
    await expectRefused(
      () => local(() => payload.update({ id: invoice.id, collection: 'invoices', data: data as never })),
      path,
    )
  })

  test('text that is a plain decimal number is taken as that number', async () => {
    const response = await rest('POST', '/invoices', {
      ...base,
      discountAmount: '100',
      items: [line({ quantity: '2', taxRate: '9.975', unitAmount: '1000' }), line({ unitAmount: '0012' })],
    })

    expect(response.status, JSON.stringify(response.body)).toBe(201)
    expect(response.body.doc).toMatchObject({ discountAmount: 100, subtotal: 2012 })
    expect(response.body.doc?.items).toMatchObject([
      { quantity: 2, taxRate: 9.975, unitAmount: 1000 },
      { quantity: 1, unitAmount: 12 },
    ])
  })

  test('empty text is an empty field, as it always was', async () => {
    const response = await rest('POST', '/invoices', { ...base, discountAmount: '', items: [line()], taxAmount: '' })

    expect(response.status, JSON.stringify(response.body)).toBe(201)
    expect(response.body.doc).toMatchObject({ amount: 1000, taxAmount: 0 })
  })

  test('is refused on the amount of a payment, on create and on update', async () => {
    const body = { amount: '1,000', currency: 'EUR', provider: 'test' }
    await expectRefused(() => rest('POST', '/payments', body), 'amount')
    await expectRefused(() => local(() => payload.create({ collection: 'payments', data: body as never })), 'amount')

    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test' } as never,
    })) as unknown as Payment
    await expectRefused(() => rest('PATCH', `/payments/${String(payment.id)}`, { amount: '2,000' }), 'amount')
    await expectRefused(() => rest('PATCH', `/payments/${String(payment.id)}`, { amount: '1000abc' }), 'amount')
    // The same amount as text that is a number is no change.
    expect((await rest('PATCH', `/payments/${String(payment.id)}`, { amount: '1000' })).status).toBe(200)
  })

  describe('on a refund', () => {
    let payment: Payment
    let sequence = 0
    const refund = (extra: Record<string, unknown>) => ({
      amount: 1000,
      currency: 'EUR',
      payment: payment.id,
      providerId: `re_text_${process.pid}_${++sequence}`,
      ...extra,
    })

    beforeAll(async () => {
      const invoice = await createInvoice({ items: [line({ taxCategory: 'high', unitAmount: 10000 })], status: 'open' })
      payment = (await payload.create({
        collection: 'payments',
        data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'succeeded' } as never,
      })) as unknown as Payment
    })

    test.each([
      ['amount', { amount: '1,000' }],
      ['amount', { amount: '10e2' }],
      ['taxAmount', { taxAmount: '1,5' }],
      ['taxBreakdown.0.rate', { taxBreakdown: [{ netAmount: 826, rate: '21%', taxAmount: 174 }] }],
      ['taxBreakdown.0.netAmount', { taxBreakdown: [{ netAmount: '826 ', rate: 21, taxAmount: 174 }] }],
      ['taxBreakdown.0.taxAmount', { taxBreakdown: [{ netAmount: 826, rate: 21, taxAmount: '174,0' }] }],
    ])('is refused on %s when it is created', async (path, extra) => {
      await expectRefused(() => rest('POST', '/refunds', refund(extra)), path)
      await expectRefused(() => local(() => payload.create({ collection: 'refunds', data: refund(extra) as never })), path)
    })

    test('is refused on its split when it is updated', async () => {
      const stored = (await payload.create({ collection: 'refunds', data: refund({}) as never })) as unknown as Refund

      await expectRefused(() => rest('PATCH', `/refunds/${String(stored.id)}`, { taxAmount: '1,5' }), 'taxAmount')
      await expectRefused(() => rest('PATCH', `/refunds/${String(stored.id)}`, { amount: '1000 ' }), 'amount')
    })

    test.each([[5], ['x'], [{ a: 1 }], [true]])('a taxBreakdown of %j, which is no list of rows, is refused', async (taxBreakdown) => {
      const stored = (await payload.create({ collection: 'refunds', data: refund({}) as never })) as unknown as Refund

      await expectRefused(() => rest('PATCH', `/refunds/${String(stored.id)}`, { taxBreakdown }), 'taxBreakdown')
      await expectRefused(() => rest('POST', '/refunds', refund({ taxBreakdown })), 'taxBreakdown')
    })
  })
})

describe('a tax rate that floating point arithmetic left with more than four decimals', () => {
  test('is refused with the value that was sent and how to avoid it; the rounded rate is accepted', async () => {
    const calculated = 0.07 * 100
    const refused = await rest('POST', '/invoices', { ...base, items: [line({ taxRate: calculated })] })

    expect(refused.status).toBe(400)
    expect(errorPaths(refused)).toEqual(['items.0.taxRate'])
    expect(refused.body.errors?.[0].message).toContain('got 7.000000000000001')
    expect(refused.body.errors?.[0].message).toContain('Number(rate.toFixed(4))')

    const accepted = await rest('POST', '/invoices', { ...base, items: [line({ taxRate: Number(calculated.toFixed(4)) })] })
    expect(accepted.status).toBe(201)
    expect(accepted.body.doc).toMatchObject({ amount: 1070, taxAmount: 70 })
  })
})

describe('items that is not a list of lines', () => {
  test.each([[5], [1], [1.5], [0], ['abc'], [true], [{ description: 'A', quantity: 1, unitAmount: 1 }]])(
    '%j is refused when an invoice is created, and no number is used up',
    async (items) => {
      const numberBefore = (await createInvoice({ items: [line()] })).number

      await expectRefused(() => rest('POST', '/invoices', { ...base, items }), 'items')
      await expectRefused(() => local(() => createInvoice({ items })), 'items')

      const numberAfter = (await createInvoice({ items: [line()] })).number
      expect(Number(numberAfter?.slice(-4))).toBe(Number(numberBefore?.slice(-4)) + 1)
    },
  )

  test.each([[5], [1], ['abc'], [true]])(
    '%j is refused when an invoice is updated: its lines and totals stay',
    async (items) => {
      const invoice = await createInvoice({ items: [line({ taxCategory: 'high', unitAmount: 1500 })], notes: `shape-${JSON.stringify(items)}` })
      expect([invoice.subtotal, invoice.taxAmount, invoice.amount]).toEqual([1500, 315, 1815])

      await expectRefused(() => rest('PATCH', `/invoices/${String(invoice.id)}`, { items }), 'items')
      await expectRefused(
        () => rest('PATCH', `/invoices?where[notes][equals]=${encodeURIComponent(`shape-${JSON.stringify(items)}`)}`, { items }),
        'items',
      )
      await expectRefused(
        () => local(() => payload.update({ id: invoice.id, collection: 'invoices', data: { items } as never })),
        'items',
      )
    },
  )
})

describe('the row id of a line', () => {
  test('used twice in one request is refused', async () => {
    const invoice = await createInvoice({ items: [line(), line({ unitAmount: 9 })] })
    const id = invoice.items[0].id

    await expectRefused(
      () => rest('PATCH', `/invoices/${String(invoice.id)}`, { items: [{ id, ...line() }, { id, ...line({ unitAmount: 9 }) }] }),
      'items.1.id',
    )
    await expectRefused(
      () => rest('POST', '/invoices', { ...base, items: [{ id: 'a1b2c3d4e5f6a7b8c9d0e1f2', ...line() }, { id: 'a1b2c3d4e5f6a7b8c9d0e1f2', ...line() }] }),
      'items.1.id',
    )
  })

  // On MongoDB a row id only has to be unique within its invoice, and a line that carries the
  // id of another invoice's line is stored without touching that invoice. On Postgres and
  // SQLite row ids are unique over all invoices.
  test.skipIf(usesMongoDB)('that belongs to a line of another invoice is refused, and both invoices stay as they are', async () => {
    const mine = await createInvoice({ items: [line({ taxCategory: 'high' }), line({ unitAmount: 500 })] })
    const other = await createInvoice({ items: [line({ unitAmount: 7000 })] })
    const foreign = other.items[0].id

    await expectRefused(
      () => rest('PATCH', `/invoices/${String(mine.id)}`, { items: [{ id: foreign, ...line({ taxCategory: 'high' }) }] }),
      'items.0.id',
    )
    await expectRefused(() => rest('POST', '/invoices', { ...base, items: [{ id: foreign, ...line() }] }), 'items.0.id')
    await expectRefused(
      () => local(() => payload.update({ id: mine.id, collection: 'invoices', data: { items: [line(), { id: foreign, ...line() }] } as never })),
      'items.1.id',
    )
  })

  test.runIf(usesMongoDB)('of another invoice is stored on MongoDB, and the other invoice is untouched', async () => {
    const mine = await createInvoice({ items: [line()] })
    const other = await createInvoice({ items: [line({ unitAmount: 7000 })] })

    const response = await rest('PATCH', `/invoices/${String(mine.id)}`, { items: [{ id: other.items[0].id, ...line({ unitAmount: 3 }) }] })

    expect(response.status).toBe(200)
    expect(response.body.doc).toMatchObject({ amount: 3, subtotal: 3 })
    expect(await payload.findByID({ id: other.id, collection: 'invoices' })).toMatchObject({ amount: 7000, items: [{ unitAmount: 7000 }] })
  })

  test('sent back unchanged, next to a new line with an id of its own, is stored', async () => {
    const invoice = await createInvoice({ items: [line()] })

    const response = await rest('PATCH', `/invoices/${String(invoice.id)}`, {
      items: [{ id: invoice.items[0].id, ...line() }, { id: 'f0e1d2c3b4a5f6e7d8c9b0a1', ...line({ unitAmount: 250 }) }],
    })

    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.doc).toMatchObject({ amount: 1250, subtotal: 1250 })
    expect(response.body.doc?.items).toHaveLength(2)
  })
})
