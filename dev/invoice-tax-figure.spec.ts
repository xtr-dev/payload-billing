// Whose figure an invoice's `taxAmount` is, the host's or the plugin's calculation, and what
// follows from it:
// - a figure the plugin calculated is never kept once the lines it came from are gone;
// - a figure the host supplied on an invoice without rates behaves as it did before tax rates
//   existed, and `taxAmount: null` withdraws it;
// - a copy made with Payload's duplicate has its tax calculated from its own lines;
// - an update that changes no figure leaves an invoice from an older version as it is stored,
//   also when that version stored figures that are refused now;
// - trashing and restoring an invoice changes nothing.
// REST is used where the finding was about REST (the admin panel sends the same requests).
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'
import type { Invoice } from '../src/plugin/types/index'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { errorPaths, restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []
let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

const tax: BillingPluginConfig['tax'] = {
  categories: { high: { label: 'VAT 21%', rate: 21 }, low: { label: 'VAT 9%', rate: 9 } },
}

const start = async (name: string, collections?: BillingPluginConfig['collections']): Promise<Payload> => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(collections), providers: [testProvider({ enabled: true })], tax })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const instance = await getPayload({ config, key: name })
  instances.push(instance)
  return instance
}

beforeAll(async () => {
  payload = await start('tax-figure')
  rest = await restClient(payload)
})

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}

type Doc = Record<string, any>

const create = async (data: Doc): Promise<Doc> => {
  const response = await rest('POST', '/invoices', { ...base, ...data })
  expect(response.status, JSON.stringify(response.body)).toBe(201)
  return response.body.doc as Doc
}
const patch = async (id: unknown, data: Doc): Promise<Doc> => {
  const response = await rest('PATCH', `/invoices/${String(id)}`, data)
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  return response.body.doc as Doc
}
/** The figures that say whose tax it is and what the customer pays. */
const figures = (invoice: Doc) => ({
  amount: invoice.amount,
  rows: (invoice.taxBreakdown ?? []).map((row: Doc) => [row.taxCategory ?? null, row.rate, row.netAmount, row.taxAmount]),
  taxAmount: invoice.taxAmount,
  taxOverridden: invoice.taxOverridden,
})

const ratedLine = { description: 'Taxed service', quantity: 1, taxRate: 21, unitAmount: 10000 }
const unratedLine = { description: 'Untaxed thing', quantity: 1, unitAmount: 5000 }

describe('a calculated tax figure does not outlive the rates it came from', () => {
  test('REST: lines with a rate replaced by lines without one', async () => {
    const invoice = await create({ items: [ratedLine] })
    expect(figures(invoice)).toEqual({ amount: 12100, rows: [[null, 21, 10000, 2100]], taxAmount: 2100, taxOverridden: false })

    const updated = await patch(invoice.id, { items: [unratedLine] })

    expect(updated.items.map((item: Doc) => [item.taxCategory ?? null, item.taxRate ?? null])).toEqual([[null, null]])
    expect(figures(updated)).toEqual({ amount: 5000, rows: [], taxAmount: 0, taxOverridden: false })
  })

  test('Local API, and an explicit taxRate: null', async () => {
    const first = await create({ items: [ratedLine] })
    const viaLocal = (await payload.update({
      id: first.id,
      collection: 'invoices',
      data: { items: [unratedLine] } as never,
    })) as unknown as Invoice
    expect(figures(viaLocal)).toEqual({ amount: 5000, rows: [], taxAmount: 0, taxOverridden: false })

    const second = await create({ items: [ratedLine] })
    const viaNull = await patch(second.id, { items: [{ ...unratedLine, taxRate: null }] })
    expect(figures(viaNull)).toEqual({ amount: 5000, rows: [], taxAmount: 0, taxOverridden: false })
  })

  test('the admin panel form: the whole invoice sent back with row ids, category and rate cleared on the line', async () => {
    const invoice = await create({ items: [{ description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 10000 }] })

    const updated = await patch(invoice.id, {
      ...invoice,
      items: invoice.items.map((item: Doc) => ({ ...item, taxCategory: null, taxLabel: null, taxRate: null })),
    })

    expect(figures(updated)).toEqual({ amount: 10000, rows: [], taxAmount: 0, taxOverridden: false })
  })

  test('a category cleared on a reverse-charge style line of 0% leaves no tax either', async () => {
    const invoice = await create({ items: [{ description: 'A', quantity: 1, taxCategory: 'low', unitAmount: 10000 }] })
    expect(invoice.taxAmount).toBe(900)

    const updated = await patch(invoice.id, { items: [{ description: 'Domestic sale', quantity: 1, unitAmount: 10000 }] })

    expect(figures(updated)).toEqual({ amount: 10000, rows: [], taxAmount: 0, taxOverridden: false })
  })

  test('a new figure sent together with the unrated lines is the host figure and is kept', async () => {
    const invoice = await create({ items: [ratedLine] })

    const updated = await patch(invoice.id, { items: [unratedLine], taxAmount: 450 })

    expect(figures(updated)).toEqual({ amount: 5450, rows: [], taxAmount: 450, taxOverridden: false })
    // It is the host's now, so the next save keeps it.
    expect(figures(await patch(invoice.id, { notes: 'saved again' }))).toMatchObject({ amount: 5450, taxAmount: 450 })
  })

  test('a host figure that replaced the calculated tax survives the rates being removed', async () => {
    const invoice = await create({ items: [ratedLine], taxAmount: 1999 })
    expect(figures(invoice)).toEqual({ amount: 11999, rows: [], taxAmount: 1999, taxOverridden: true })

    const updated = await patch(invoice.id, { items: [unratedLine] })

    expect(figures(updated)).toEqual({ amount: 6999, rows: [], taxAmount: 1999, taxOverridden: false })
  })
})

describe('a host figure on an invoice without rates, as in 0.16.0', () => {
  const items = [
    { description: 'A', quantity: 2, unitAmount: 1500 },
    { description: 'B', quantity: 1, unitAmount: 2600 },
  ]

  test('is kept by updates that do not send it, and by the whole invoice sent back', async () => {
    const invoice = await create({ items, taxAmount: 1176 })
    expect(figures(invoice)).toEqual({ amount: 6776, rows: [], taxAmount: 1176, taxOverridden: false })

    expect(figures(await patch(invoice.id, { notes: 'hello' }))).toMatchObject({ amount: 6776, taxAmount: 1176 })
    expect(figures(await patch(invoice.id, { discountAmount: 100 }))).toMatchObject({ amount: 6676, taxAmount: 1176 })
    expect(figures(await patch(invoice.id, { status: 'paid' }))).toMatchObject({ amount: 6676, taxAmount: 1176 })
    const stored = (await rest('GET', `/invoices/${String(invoice.id)}`)).body
    expect(figures(await patch(invoice.id, stored))).toMatchObject({ amount: 6676, taxAmount: 1176 })
    expect(figures(await patch(invoice.id, { items: [{ description: 'C', quantity: 1, unitAmount: 300 }], discountAmount: 0 }))).toMatchObject({
      amount: 1476,
      taxAmount: 1176,
    })
  })

  test('taxAmount: null withdraws it: no tax, and the total without it', async () => {
    const invoice = await create({ items, taxAmount: 1176 })

    const updated = await patch(invoice.id, { taxAmount: null })

    expect(figures(updated)).toEqual({ amount: 5600, rows: [], taxAmount: 0, taxOverridden: false })
  })

  test('a 0 is a figure like any other, and a client cannot set the totals', async () => {
    const invoice = await create({ amount: 1, items, subtotal: 2, taxAmount: 0 })
    expect(invoice).toMatchObject({ amount: 5600, subtotal: 5600, taxAmount: 0 })

    expect(await patch(invoice.id, { amount: 1, subtotal: 5 })).toMatchObject({ amount: 5600, subtotal: 5600 })
  })

  test('once a line gets a rate the plugin calculates, unless a new figure comes with it', async () => {
    const invoice = await create({ items, taxAmount: 1176 })
    const rated = await patch(invoice.id, { items: [ratedLine] })
    expect(figures(rated)).toEqual({ amount: 12100, rows: [[null, 21, 10000, 2100]], taxAmount: 2100, taxOverridden: false })

    const other = await create({ items, taxAmount: 1176 })
    const overridden = await patch(other.id, { items: [ratedLine], taxAmount: 2000 })
    expect(figures(overridden)).toEqual({ amount: 12000, rows: [], taxAmount: 2000, taxOverridden: true })
  })
})

describe("Payload's duplicate", () => {
  const items = [
    { description: 'A', quantity: 1, taxCategory: 'high', unitAmount: 10000 },
    { description: 'B', quantity: 1, taxCategory: 'low', unitAmount: 5000 },
  ]
  const calculated = {
    amount: 17550,
    rows: [
      ['high', 21, 10000, 2100],
      ['low', 9, 5000, 450],
    ],
    taxAmount: 2550,
    taxOverridden: false,
  }

  test('REST: the copy of a calculated invoice is calculated, and an edit of the copy recalculates', async () => {
    const source = await create({ items, status: 'open' })
    expect(figures(source)).toEqual(calculated)

    const response = await rest('POST', `/invoices/${String(source.id)}/duplicate`, {})
    expect(response.status, JSON.stringify(response.body)).toBeLessThan(300)
    const copy = response.body.doc as Doc
    expect(figures(copy)).toEqual(calculated)

    // The whole copy sent back with the first line's quantity changed, as the admin panel does.
    const stored = (await rest('GET', `/invoices/${String(copy.id)}`)).body
    const edited = await patch(copy.id, {
      ...stored,
      items: stored.items.map((item: Doc, index: number) => (index === 0 ? { ...item, quantity: 10 } : item)),
    })

    expect(figures(edited)).toEqual({
      amount: 126450,
      rows: [
        ['high', 21, 100000, 21000],
        ['low', 9, 5000, 450],
      ],
      taxAmount: 21450,
      taxOverridden: false,
    })
  })

  test('Local API: payload.duplicate gives a calculated copy too', async () => {
    const source = await create({ items })

    const copy = (await payload.duplicate({ id: source.id, collection: 'invoices' })) as unknown as Invoice

    expect(figures(copy)).toEqual(calculated)
  })

  test("the host's own figure is carried over: an override, and the tax of an invoice without rates", async () => {
    const overridden = await create({ items, taxAmount: 1999 })
    const overriddenCopy = (await payload.duplicate({ id: overridden.id, collection: 'invoices' })) as unknown as Invoice
    expect(figures(overriddenCopy)).toEqual({ amount: 16999, rows: [], taxAmount: 1999, taxOverridden: true })

    const unrated = await create({ items: [unratedLine], taxAmount: 1050 })
    const unratedCopy = (await payload.duplicate({ id: unrated.id, collection: 'invoices' })) as unknown as Invoice
    expect(figures(unratedCopy)).toEqual({ amount: 6050, rows: [], taxAmount: 1050, taxOverridden: false })
  })
})

describe('an invoice with figures an older version stored', () => {
  // 0.16.0 accepted a negative tax amount and fractions of a cent on an invoice without rates.
  // Such an invoice is put in the database here the way that version left it, past the hooks.
  const legacyInvoice = async (): Promise<Doc> => {
    const invoice = await create({ items: [{ description: 'A', quantity: 1, unitAmount: 1000 }], status: 'open' })
    await payload.db.updateOne({
      id: invoice.id,
      collection: 'invoices',
      data: { amount: 500.5, discountAmount: 0.5, taxAmount: -499 },
    })
    return invoice
  }
  const stored = { amount: 500.5, discountAmount: 0.5, subtotal: 1000, taxAmount: -499 }

  test('is read as stored, and an update that changes no figure keeps it and succeeds', async () => {
    const invoice = await legacyInvoice()
    expect((await rest('GET', `/invoices/${String(invoice.id)}`)).body).toMatchObject(stored)

    // What the payment hooks do when a payment arrives, and what an admin does with a note.
    expect(await patch(invoice.id, { status: 'paid' })).toMatchObject({ ...stored, status: 'paid' })
    expect(await patch(invoice.id, { notes: 'still readable' })).toMatchObject(stored)
    // A total the client sends is still not taken.
    expect(await patch(invoice.id, { amount: 1, subtotal: 2 })).toMatchObject(stored)
    const whole = (await rest('GET', `/invoices/${String(invoice.id)}`)).body
    expect(await patch(invoice.id, whole)).toMatchObject(stored)
  })

  test('a change to the text of a line is stored, and the figures stay as they are', async () => {
    const invoice = await legacyInvoice()
    const [line] = (await rest('GET', `/invoices/${String(invoice.id)}`)).body.items as Doc[]

    const renamed = await patch(invoice.id, { items: [{ ...line, description: 'A, renamed' }] })

    expect(renamed).toMatchObject(stored)
    expect(renamed.items).toMatchObject([{ description: 'A, renamed', id: line.id, quantity: 1, totalAmount: 1000, unitAmount: 1000 }])
    expect((await rest('GET', `/invoices/${String(invoice.id)}`)).body.items).toMatchObject([{ description: 'A, renamed' }])
  })

  test('the first update that changes a figure has to correct the old ones', async () => {
    const invoice = await legacyInvoice()

    const refused = await rest('PATCH', `/invoices/${String(invoice.id)}`, { taxAmount: 210 })
    expect(refused.status).toBe(400)
    expect(errorPaths(refused)).toEqual(['discountAmount'])
    expect((await rest('GET', `/invoices/${String(invoice.id)}`)).body).toMatchObject(stored)

    expect(await patch(invoice.id, { discountAmount: 0, taxAmount: 210 })).toMatchObject({
      amount: 1210,
      discountAmount: 0,
      subtotal: 1000,
      taxAmount: 210,
    })
  })
})

describe('with trash enabled on the invoices collection', () => {
  test('trashing and restoring an invoice keeps its tax, whoever calculated it', async () => {
    const withTrash = await start('tax-figure-trash', {
      invoices: { extend: (collection) => ({ ...collection, trash: true }) },
    })
    const make = (data: Doc) =>
      withTrash.create({ collection: 'invoices', data: { ...base, ...data } as never }) as unknown as Promise<Invoice>
    const invoices = await Promise.all([
      make({ items: [ratedLine, { description: 'B', quantity: 2, taxCategory: 'low', unitAmount: 2500 }] }),
      make({ items: [ratedLine], taxAmount: 1999 }),
      make({ items: [unratedLine], taxAmount: 1050 }),
    ])

    for (const invoice of invoices) {
      const before = figures(invoice)
      const trashed = (await withTrash.update({
        id: invoice.id,
        collection: 'invoices',
        data: { deletedAt: new Date().toISOString() } as never,
      })) as unknown as Invoice
      expect(figures(trashed)).toEqual(before)
      expect((await withTrash.find({ collection: 'invoices', where: { id: { equals: invoice.id } } })).totalDocs).toBe(0)

      const restored = (await withTrash.update({
        id: invoice.id,
        collection: 'invoices',
        data: { deletedAt: null } as never,
        trash: true,
      })) as unknown as Invoice
      expect(figures(restored)).toEqual(before)
      // And it is an ordinary invoice again: an edit recalculates.
      const edited = (await withTrash.update({
        id: invoice.id,
        collection: 'invoices',
        data: { discountAmount: 100 } as never,
      })) as unknown as Invoice
      expect(edited.taxOverridden).toBe(before.taxOverridden)
      expect(edited.amount).toBeLessThan(before.amount)
    }
  })
})
