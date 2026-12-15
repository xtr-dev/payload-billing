// Tax on invoices and refunds, through Payload: what is stored for rated lines in both price
// modes, the snapshot a line keeps of its category, a tax total supplied by the host, updates
// that send only part of the invoice, and the tax split of a refund. The arithmetic itself is
// covered without a database in dev/tax-arithmetic.spec.ts.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'
import type { Invoice, Payment, Refund } from '../src/plugin/types/index'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

// The category names and rates are this test's own; the plugin has none built in.
const categories: NonNullable<BillingPluginConfig['tax']>['categories'] = {
  exempt: { label: 'Exempt', rate: 0, reason: 'Exempt from VAT under article 132' },
  high: { label: 'VAT 21%', rate: 21 },
  low: { label: 'VAT 9%', rate: 9 },
  reverse: { label: 'VAT reverse-charged', rate: 0, reason: 'VAT reverse-charged to the customer' },
}

const start = async (database: string, tax: BillingPluginConfig['tax']): Promise<Payload> => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: database }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ providers: [testProvider({ enabled: true })], tax })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: database })
  instances.push(payload)
  return payload
}

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}

let payload: Payload

const createInvoice = (data: Record<string, unknown>, on: Payload = payload) =>
  on.create({ collection: 'invoices', data: { ...base, ...data } as never }) as unknown as Promise<Invoice>

const updateInvoice = (id: Invoice['id'], data: Record<string, unknown>, on: Payload = payload) =>
  on.update({ id, collection: 'invoices', data: data as never }) as unknown as Promise<Invoice>

/** The breakdown without the row ids the database adds. */
const rows = (invoice: Pick<Invoice, 'taxBreakdown'>) =>
  (invoice.taxBreakdown ?? []).map(({ label, netAmount, rate, reason, taxAmount, taxCategory }) => ({
    label: label ?? null,
    netAmount,
    rate,
    reason: reason ?? null,
    taxAmount,
    taxCategory: taxCategory ?? null,
  }))

beforeAll(async () => {
  payload = await start('tax', { categories })
})

describe('an invoice without rates', () => {
  test('keeps the tax amount it is given, exactly as before', async () => {
    const invoice = await createInvoice({
      discountAmount: 50000,
      items: [{ description: 'Website development', quantity: 40, unitAmount: 15000 }],
      taxAmount: 115500,
    })

    expect(invoice.subtotal).toBe(600000)
    expect(invoice.taxAmount).toBe(115500)
    expect(invoice.amount).toBe(665500)
    expect(invoice.items[0]?.totalAmount).toBe(600000)
    // The new fields say that nothing was calculated.
    expect(rows(invoice)).toEqual([])
    expect(invoice.taxOverridden).toBe(false)
    expect(invoice.pricesIncludeTax).toBe(false)
    expect(invoice.items[0]?.taxRate ?? null).toBeNull()
    expect(invoice.items[0]?.taxCategory ?? null).toBeNull()
  })

  test('stores 0 when no tax amount is given', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Item', quantity: 2, unitAmount: 1000 }] })

    expect(invoice.taxAmount).toBe(0)
    expect(invoice.amount).toBe(2000)
    expect(rows(invoice)).toEqual([])
  })

  test('an update of the tax amount alone moves the total', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Item', quantity: 2, unitAmount: 1000 }], taxAmount: 100 })
    const updated = await updateInvoice(invoice.id, { taxAmount: 420 })

    expect(updated.taxAmount).toBe(420)
    expect(updated.amount).toBe(2420)
    expect(updated.taxOverridden).toBe(false)
  })

  test('an update that touches nothing of the totals leaves them alone', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Item', quantity: 2, unitAmount: 1000 }], taxAmount: 100 })
    const updated = await updateInvoice(invoice.id, { notes: 'paid by bank transfer', status: 'paid' })

    expect([updated.subtotal, updated.taxAmount, updated.amount]).toEqual([2000, 100, 2100])
  })
})

describe('rates on lines', () => {
  test('prices excluding tax: categories, a plain rate and a discount', async () => {
    const invoice = await createInvoice({
      discountAmount: 1000,
      items: [
        { description: 'Consultancy', quantity: 1, taxCategory: 'high', unitAmount: 10000 },
        { description: 'Books', quantity: 2, taxCategory: 'low', unitAmount: 2500 },
        { description: 'Export goods', quantity: 1, taxLabel: 'Zero rate', taxRate: 0, taxReason: 'Export', unitAmount: 2500 },
      ],
    })

    expect(invoice.items.map((item) => [item.taxCategory ?? null, item.taxRate, item.taxLabel ?? null, item.taxReason ?? null])).toEqual([
      ['high', 21, 'VAT 21%', null],
      ['low', 9, 'VAT 9%', null],
      [null, 0, 'Zero rate', 'Export'],
    ])
    expect(rows(invoice)).toEqual([
      { label: 'VAT 21%', netAmount: 9429, rate: 21, reason: null, taxAmount: 1980, taxCategory: 'high' },
      { label: 'VAT 9%', netAmount: 4714, rate: 9, reason: null, taxAmount: 424, taxCategory: 'low' },
      { label: 'Zero rate', netAmount: 2357, rate: 0, reason: 'Export', taxAmount: 0, taxCategory: null },
    ])
    expect(invoice.subtotal).toBe(17500)
    expect(invoice.taxAmount).toBe(2404)
    expect(invoice.amount).toBe(18904)
    expect(invoice.taxOverridden).toBe(false)

    // What was stored is what was returned, on every database.
    const stored = (await payload.findByID({ id: invoice.id, collection: 'invoices' })) as unknown as Invoice
    expect(rows(stored)).toEqual(rows(invoice))
    expect(stored.amount).toBe(18904)
  })

  test('prices including tax: the net is derived and the total is what was quoted', async () => {
    const invoice = await createInvoice({
      items: [
        { description: 'Workshop', quantity: 1, taxCategory: 'high', unitAmount: 999 },
        { description: 'Book', quantity: 1, taxCategory: 'low', unitAmount: 1090 },
      ],
      pricesIncludeTax: true,
    })

    expect(invoice.subtotal).toBe(2089)
    expect(invoice.amount).toBe(2089)
    expect(invoice.taxAmount).toBe(263)
    expect(rows(invoice).map((row) => [row.rate, row.netAmount, row.taxAmount])).toEqual([
      [21, 826, 173],
      [9, 1000, 90],
    ])
  })

  test('a rate with three decimals is stored and read back exactly', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Service', quantity: 1, taxRate: 9.975, unitAmount: 10000 }] })
    const stored = (await payload.findByID({ id: invoice.id, collection: 'invoices' })) as unknown as Invoice

    expect(stored.items[0]?.taxRate).toBe(9.975)
    expect(stored.taxBreakdown?.[0]?.rate).toBe(9.975)
    // 10000 × 9.975% = 997.5
    expect(stored.taxAmount).toBe(998)
  })

  test('the reason of a zero-rate category is stored on the line and in the breakdown', async () => {
    const invoice = await createInvoice({
      items: [
        { description: 'Licence for a German company', quantity: 1, taxCategory: 'reverse', unitAmount: 50000 },
        { description: 'Training', quantity: 1, taxCategory: 'exempt', unitAmount: 20000 },
      ],
    })

    expect(invoice.items[0]?.taxReason).toBe('VAT reverse-charged to the customer')
    expect(rows(invoice)).toEqual([
      { label: 'VAT reverse-charged', netAmount: 50000, rate: 0, reason: 'VAT reverse-charged to the customer', taxAmount: 0, taxCategory: 'reverse' },
      { label: 'Exempt', netAmount: 20000, rate: 0, reason: 'Exempt from VAT under article 132', taxAmount: 0, taxCategory: 'exempt' },
    ])
    expect(invoice.amount).toBe(70000)
  })

  test('refuses an unknown category and a rate it cannot calculate with, naming the line', async () => {
    const item = { description: 'Item', quantity: 1, unitAmount: 1000 }

    await expect(createInvoice({ items: [item, { ...item, taxCategory: 'hihg' }] })).rejects.toMatchObject({
      data: { errors: [{ path: 'items.1.taxCategory' }] },
      message: 'Unknown tax category "hihg"',
      status: 400,
    })
    await expect(createInvoice({ items: [{ ...item, taxCategory: 'constructor' }] })).rejects.toThrow('Unknown tax category')
    await expect(createInvoice({ items: [{ ...item, taxRate: 21.00001 }] })).rejects.toMatchObject({
      data: { errors: [{ path: 'items.0.taxRate' }] },
      status: 400,
    })
  })
})

describe('a tax total supplied by the host', () => {
  const items = [
    { description: 'Consultancy', quantity: 1, taxCategory: 'high', unitAmount: 10000 },
    { description: 'Books', quantity: 1, taxCategory: 'low', unitAmount: 5000 },
  ]

  test('on create it replaces the calculated tax and there is no breakdown', async () => {
    const invoice = await createInvoice({ items, taxAmount: 2500 })

    expect(invoice.taxAmount).toBe(2500)
    expect(invoice.taxOverridden).toBe(true)
    expect(rows(invoice)).toEqual([])
    expect(invoice.amount).toBe(17500)
    // The lines still say which rate they were sold at.
    expect(invoice.items.map((item) => item.taxRate)).toEqual([21, 9])
  })

  test('a supplied 0 is a figure too, when taxOverridden says so', async () => {
    const invoice = await createInvoice({ items, taxAmount: 0, taxOverridden: true })

    expect([invoice.taxAmount, invoice.taxOverridden, invoice.amount]).toEqual([0, true, 15000])
    expect(rows(invoice)).toEqual([])
  })

  test('a 0 alone on a new invoice is the default the admin form sends, and the tax is calculated', async () => {
    const invoice = await createInvoice({ items, taxAmount: 0 })

    expect([invoice.taxAmount, invoice.taxOverridden, invoice.amount]).toEqual([2550, false, 17550])
  })

  test('it survives an update that sends the whole invoice back, as the admin panel does', async () => {
    const invoice = await createInvoice({ items, taxAmount: 2500 })
    const { createdAt: _createdAt, id: _id, updatedAt: _updatedAt, ...everything } = invoice
    const updated = await updateInvoice(invoice.id, { ...everything, notes: 'edited' })

    expect([updated.taxAmount, updated.taxOverridden, updated.amount]).toEqual([2500, true, 17500])
  })

  test('sending taxAmount: null, or unticking taxOverridden, returns to the calculated tax', async () => {
    const first = await createInvoice({ items, taxAmount: 2500 })
    const cleared = await updateInvoice(first.id, { taxAmount: null })
    // 10000 × 21% + 5000 × 9% = 2100 + 450
    expect([cleared.taxAmount, cleared.taxOverridden, cleared.amount]).toEqual([2550, false, 17550])
    expect(rows(cleared)).toHaveLength(2)

    const second = await createInvoice({ items, taxAmount: 2500 })
    const unticked = await updateInvoice(second.id, { taxOverridden: false })
    expect([unticked.taxAmount, unticked.taxOverridden, unticked.amount]).toEqual([2550, false, 17550])
  })

  test('a changed tax amount on a calculated invoice becomes the host figure', async () => {
    const invoice = await createInvoice({ items })
    expect(invoice.taxAmount).toBe(2550)

    // The admin panel sends the calculated figure back unchanged: still calculated.
    const same = await updateInvoice(invoice.id, { notes: 'edited', taxAmount: 2550 })
    expect(same.taxOverridden).toBe(false)

    const changed = await updateInvoice(invoice.id, { taxAmount: 2600 })
    expect([changed.taxAmount, changed.taxOverridden, changed.amount]).toEqual([2600, true, 17600])
    expect(rows(changed)).toEqual([])
  })
})

describe('the tax amount column that exists since before tax was calculated', () => {
  // A changed default on an existing column makes Drizzle rebuild the `invoices` table on
  // SQLite, and that rebuild fails on a database upgraded from 0.16.0 (`pnpm test:upgrade`
  // runs that upgrade). So the field keeps the default 0.16.0 gave it, and a field hook keeps
  // Payload from mistaking that default for a tax figure of the host's.
  test('keeps its default of 0 in the schema', () => {
    const field = payload.collections.invoices.config.fields.find(
      (candidate) => 'name' in candidate && candidate.name === 'taxAmount',
    )
    expect(field && 'defaultValue' in field ? field.defaultValue : undefined).toBe(0)
  })

  test('the default is not a host figure: without taxAmount the tax is calculated', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Hosting', quantity: 1, taxRate: 21, unitAmount: 10000 }] })

    expect(invoice.taxAmount).toBe(2100)
    expect(invoice.taxOverridden).toBe(false)
    expect(rows(invoice)).toHaveLength(1)
  })

  // The admin panel's create form sends the default for a tax amount the user left alone, so
  // a 0 on a new invoice with rates is told from the default by `taxOverridden` alone.
  test('a 0 the caller sends is a host figure when taxOverridden is sent with it, and the default otherwise', async () => {
    const items = [{ description: 'Hosting', quantity: 1, taxRate: 21, unitAmount: 10000 }]

    const own = await createInvoice({ items, taxAmount: 0, taxOverridden: true })
    expect([own.taxAmount, own.taxOverridden, own.amount]).toEqual([0, true, 10000])

    const left = await createInvoice({ items, taxAmount: 0 })
    expect([left.taxAmount, left.taxOverridden, left.amount]).toEqual([2100, false, 12100])
  })
})

describe('updates', () => {
  test('a new discount alone recalculates the tax from the stored lines', async () => {
    const invoice = await createInvoice({
      items: [
        { description: 'Consultancy', quantity: 1, taxCategory: 'high', unitAmount: 10000 },
        { description: 'Books', quantity: 1, taxCategory: 'low', unitAmount: 5000 },
      ],
    })
    const updated = await updateInvoice(invoice.id, { discountAmount: 1500 })

    // The discount splits 1000 / 500: 9000 × 21% = 1890, 4500 × 9% = 405.
    expect(rows(updated).map((row) => [row.netAmount, row.taxAmount])).toEqual([
      [9000, 1890],
      [4500, 405],
    ])
    expect(updated.amount).toBe(15000 - 1500 + 2295)
  })

  test('switching an invoice to prices including tax keeps the total at the quoted prices', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Workshop', quantity: 1, taxCategory: 'high', unitAmount: 12100 }] })
    expect(invoice.amount).toBe(14641)

    const updated = await updateInvoice(invoice.id, { pricesIncludeTax: true })
    expect([updated.amount, updated.taxAmount]).toEqual([12100, 2100])
    expect(rows(updated)[0]?.netAmount).toBe(10000)
  })

  test('a discount above the subtotal is still refused when it is sent alone', async () => {
    const invoice = await createInvoice({ items: [{ description: 'Item', quantity: 1, unitAmount: 1000 }] })

    await expect(updateInvoice(invoice.id, { discountAmount: 1001 })).rejects.toThrow('Discount cannot exceed the invoice subtotal')
  })
})

describe('a category whose rate changes in the plugin options', () => {
  test('does not change the lines of invoices that exist, and applies to new lines', async () => {
    // Two Payload instances on one database: the second is the same site after the options
    // were edited and it was started again.
    const before = await start('tax-rate-change', { categories: { high: { label: 'VAT 21%', rate: 21 } } })
    const invoice = await createInvoice({ items: [{ description: 'Consultancy', quantity: 1, taxCategory: 'high', unitAmount: 10000 }] }, before)
    expect(invoice.taxAmount).toBe(2100)
    await before.db.destroy?.()
    instances.splice(instances.indexOf(before), 1)

    const config = await buildConfig({
      collections: [],
      db: testDatabaseAdapter({ name: 'tax-rate-change' }),
      email: testEmailAdapter,
      graphQL: { disable: true },
      plugins: [billingPlugin({ tax: { categories: { high: { label: 'VAT 23%', rate: 23 } } } })],
      secret: 'test-secret_key',
      typescript: { autoGenerate: false },
    })
    const after = await getPayload({ config, key: 'tax-rate-change-after' })
    instances.push(after)

    // The whole invoice is sent back with one more line, as the admin panel would.
    const stored = (await after.findByID({ id: invoice.id, collection: 'invoices' })) as unknown as Invoice
    const updated = await updateInvoice(
      invoice.id,
      { items: [...stored.items, { description: 'Extra hour', quantity: 1, taxCategory: 'high', unitAmount: 1000 }] },
      after,
    )

    expect(updated.items.map((item) => [item.taxRate, item.taxLabel])).toEqual([
      [21, 'VAT 21%'],
      [23, 'VAT 23%'],
    ])
    // Each rate is calculated on its own lines, so the category has two rows now.
    expect(rows(updated).map((row) => [row.taxCategory, row.rate, row.netAmount, row.taxAmount])).toEqual([
      ['high', 21, 10000, 2100],
      ['high', 23, 1000, 230],
    ])

    // An update that does not send the lines leaves them as they are.
    const untouched = await updateInvoice(invoice.id, { notes: 'still fine' }, after)
    expect(untouched.items[0]?.taxRate).toBe(21)
  })
})

describe('the tax split of a refund', () => {
  const paidInvoice = async (data: Record<string, unknown>) => {
    const invoice = await createInvoice({ status: 'open', ...data })
    const payment = (await payload.create({
      collection: 'payments',
      data: {
        amount: invoice.amount!,
        currency: 'EUR',
        invoice: invoice.id,
        provider: 'test',
        status: 'succeeded',
      } as never,
    })) as unknown as Payment
    return { invoice, payment }
  }

  const recordRefund = (payment: Payment, amount: number, extra: Record<string, unknown> = {}) =>
    payload.create({
      collection: 'refunds',
      // A provider id makes this a record of a refund that was made, so no provider is called.
      data: { amount, currency: 'EUR', payment: payment.id, providerId: `re_tax_${payment.id}_${amount}`, status: 'succeeded', ...extra } as never,
    }) as unknown as Promise<Refund>

  test('follows the proportions of the invoice, per rate', async () => {
    const { payment } = await paidInvoice({
      discountAmount: 1000,
      items: [
        { description: 'Consultancy', quantity: 1, taxCategory: 'high', unitAmount: 10000 },
        { description: 'Books', quantity: 1, taxCategory: 'low', unitAmount: 5000 },
        { description: 'Export goods', quantity: 1, taxRate: 0, unitAmount: 2500 },
      ],
    })
    const refund = await recordRefund(payment, 9452)

    expect(refund.taxAmount).toBe(1202)
    expect(rows(refund).map((row) => [row.taxCategory, row.rate, row.netAmount, row.taxAmount])).toEqual([
      ['high', 21, 4715, 990],
      ['low', 9, 2357, 212],
      [null, 0, 1178, 0],
    ])
  })

  test('an invoice with one tax figure gives the refund its share of it and no rows', async () => {
    const { payment } = await paidInvoice({ items: [{ description: 'Item', quantity: 1, unitAmount: 5500 }], taxAmount: 1155 })
    const refund = await recordRefund(payment, 2218)

    expect(refund.taxAmount).toBe(385)
    expect(rows(refund)).toEqual([])
  })

  test('a split the host passes is kept', async () => {
    const { payment } = await paidInvoice({ items: [{ description: 'Consultancy', quantity: 1, taxCategory: 'high', unitAmount: 10000 }] })
    const refund = await recordRefund(payment, 1210, {
      taxAmount: 0,
      taxBreakdown: [{ netAmount: 1210, rate: 0, taxAmount: 0, taxCategory: 'reverse' }],
    })

    expect(refund.taxAmount).toBe(0)
    expect(rows(refund)).toEqual([{ label: null, netAmount: 1210, rate: 0, reason: null, taxAmount: 0, taxCategory: 'reverse' }])
  })

  test('a payment without an invoice leaves the split empty', async () => {
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', provider: 'test', status: 'succeeded' } as never,
    })) as unknown as Payment
    const refund = await recordRefund(payment, 1000)

    expect(refund.taxAmount ?? null).toBeNull()
    expect(rows(refund)).toEqual([])
  })
})
