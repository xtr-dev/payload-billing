// An invoice made and edited in the admin panel. The panel's form submits every field it
// shows, the ones the user never touched included, with the field's default or the stored
// value. The bodies below are the ones a browser sent from the form of the demo app (Payload
// 3.96), as `multipart/form-data` with the JSON in a part named `_payload`:
// - on create: `taxAmount: 0` (the field's default), `taxOverridden: false`, `discountAmount: 0`,
//   `taxBreakdown: 0` (the row count of an empty array), and each line with a row id;
// - on update: the whole stored invoice, the calculated `subtotal`, `taxAmount`, `amount` and
//   `taxBreakdown` included, and each line with the `totalAmount` and tax fields it was read with.
// The tax of an invoice with rates on its lines is calculated for both, unless the user says
// the tax figure is their own. The same rule is checked for a JSON body over REST, for GraphQL
// and for the Local API, which cannot be told apart from the form.
import type { Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice } from '../src/plugin/types/index'

import { createInvoicesCollection } from '../src/collections/invoices'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>
let graphqlHandler: (request: Request) => Promise<Response>
let staffToken: string

beforeAll(async () => {
  const config = buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'admin-form' }),
    email: testEmailAdapter,
    plugins: [
      billingPlugin({
        collections: withStaffWrites(),
        providers: [testProvider({ enabled: true })],
        tax: { categories: { reduced: { label: 'VAT 9%', rate: 9 }, standard: { label: 'VAT 21%', rate: 21 } } },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
  graphqlHandler = GRAPHQL_POST(config)
  rest = await restClient(payload)
  const email = `graphql-${process.pid}-${Date.now()}@example.com`
  await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as never })
  staffToken = String((await payload.login({ collection: 'users', data: { email, password: 'test-password' } })).token)
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

type Doc = Record<string, any>

/** A row id as the form makes one for a new array row: 24 hexadecimal digits. */
const rowId = (): string => Array.from({ length: 24 }, () => Math.floor(Math.random() * 16).toString(16)).join('')

/**
 * The body the create form sent for an invoice with one line of 100.00 in the category
 * `standard`, with every other field left as the form showed it.
 */
const createFormBody = (): Doc => ({
  status: 'draft',
  currency: 'EUR',
  taxAmount: 0,
  items: [{ id: rowId(), quantity: 1, unitAmount: 10000, description: 'Wheel throwing course', taxCategory: 'standard' }],
  taxBreakdown: 0,
  taxOverridden: false,
  discountAmount: 0,
  pricesIncludeTax: false,
  customerInfo: { name: 'Ada Example', email: 'ada@example.com' },
  billingAddress: { city: 'Example City', line1: '1 Example Street', country: 'NL', postalCode: '1234AB' },
})

/**
 * The body the edit form sends for a stored invoice: every field as it was read, without the
 * document id, and an empty `taxBreakdown` as the number 0. `change` is what the user edited.
 */
const editFormBody = (stored: Doc, change: (body: Doc) => void): Doc => {
  const { id: _id, ...body } = structuredClone(stored)
  if (Array.isArray(body.taxBreakdown) && body.taxBreakdown.length === 0) {
    body.taxBreakdown = 0
  }
  change(body)
  return body
}

const createFromForm = async (change: (body: Doc) => void = () => undefined): Promise<Doc> => {
  const body = createFormBody()
  change(body)
  const response = await rest('POST', '/invoices?depth=0&fallback-locale=null', body, 'adminForm')
  expect(response.status, JSON.stringify(response.body)).toBe(201)
  return response.body.doc as Doc
}

const saveFromForm = async (stored: Doc, change: (body: Doc) => void): Promise<Doc> => {
  const response = await rest('PATCH', `/invoices/${String(stored.id)}?depth=0&fallback-locale=null`, editFormBody(stored, change), 'adminForm')
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  return response.body.doc as Doc
}

const read = async (id: unknown): Promise<Doc> => (await rest('GET', `/invoices/${String(id)}?depth=0`)).body

/** The figures that say whose tax it is and what the customer pays. */
const figures = (invoice: Doc) => ({
  amount: invoice.amount,
  rows: (invoice.taxBreakdown ?? []).map((row: Doc) => [row.taxCategory ?? null, row.rate, row.netAmount, row.taxAmount]),
  subtotal: invoice.subtotal,
  taxAmount: invoice.taxAmount,
  taxOverridden: invoice.taxOverridden,
})

const calculated = { amount: 12100, rows: [['standard', 21, 10000, 2100]], subtotal: 10000, taxAmount: 2100, taxOverridden: false }

describe('an invoice created with the admin form', () => {
  test('a line with a tax category gets its tax calculated, although the form sends taxAmount 0', async () => {
    const invoice = await createFromForm()

    expect(figures(invoice)).toEqual(calculated)
    expect(invoice.items[0]).toMatchObject({ taxCategory: 'standard', taxLabel: 'VAT 21%', taxRate: 21, totalAmount: 10000 })
    expect(figures(await read(invoice.id))).toEqual(calculated)
  })

  test('a line with a plain tax rate is calculated the same way', async () => {
    const invoice = await createFromForm((body) => {
      body.items[0] = { ...body.items[0], taxCategory: undefined, taxRate: 9 }
    })

    expect(figures(invoice)).toEqual({ amount: 10900, rows: [[null, 9, 10000, 900]], subtotal: 10000, taxAmount: 900, taxOverridden: false })
  })

  test('with prices that include tax the tax inside the total is calculated', async () => {
    const invoice = await createFromForm((body) => {
      body.pricesIncludeTax = true
      body.items[0].unitAmount = 12100
    })

    expect(figures(invoice)).toEqual({ amount: 12100, rows: [['standard', 21, 10000, 2100]], subtotal: 12100, taxAmount: 2100, taxOverridden: false })
  })

  test('a tax amount typed into the form replaces the calculated tax', async () => {
    const invoice = await createFromForm((body) => {
      body.taxAmount = 1999
    })

    expect(figures(invoice)).toEqual({ amount: 11999, rows: [], subtotal: 10000, taxAmount: 1999, taxOverridden: true })
  })

  test('"Tax Overridden" ticked with the tax amount left at 0 stores no tax on taxed lines', async () => {
    const invoice = await createFromForm((body) => {
      body.taxOverridden = true
    })

    expect(figures(invoice)).toEqual({ amount: 10000, rows: [], subtotal: 10000, taxAmount: 0, taxOverridden: true })
    expect(invoice.items[0]).toMatchObject({ taxCategory: 'standard', taxRate: 21 })
  })

  test('without a rate on any line the 0 of the form is stored, and a typed figure too', async () => {
    const untaxed = await createFromForm((body) => {
      delete body.items[0].taxCategory
    })
    expect(figures(untaxed)).toEqual({ amount: 10000, rows: [], subtotal: 10000, taxAmount: 0, taxOverridden: false })

    const typed = await createFromForm((body) => {
      delete body.items[0].taxCategory
      body.taxAmount = 2100
    })
    expect(figures(typed)).toEqual({ amount: 12100, rows: [], subtotal: 10000, taxAmount: 2100, taxOverridden: false })
  })

  test('the totals and line figures the form could send are not taken from it', async () => {
    const invoice = await createFromForm((body) => {
      body.subtotal = 1
      body.amount = 2
      body.items[0].totalAmount = 3
      body.taxBreakdown = [{ id: rowId(), netAmount: 4, rate: 5, taxAmount: 6 }]
    })

    expect(figures(invoice)).toEqual(calculated)
    expect(invoice.items[0].totalAmount).toBe(10000)
  })
})

describe('the same rule for other callers', () => {
  const data = () => {
    const { taxBreakdown: _rows, ...body } = createFormBody()
    return { ...body, items: body.items.map(({ id: _id, ...item }: Doc) => item) }
  }
  const zeroOnPurpose = { amount: 10000, rows: [], subtotal: 10000, taxAmount: 0, taxOverridden: true }

  test('REST with a JSON body: taxAmount 0 alone is calculated, with taxOverridden: true it is the tax', async () => {
    const left = await rest('POST', '/invoices', data())
    expect(left.status, JSON.stringify(left.body)).toBe(201)
    expect(figures(left.body.doc!)).toEqual(calculated)

    const meant = await rest('POST', '/invoices', { ...data(), taxOverridden: true })
    expect(meant.status, JSON.stringify(meant.body)).toBe(201)
    expect(figures(meant.body.doc!)).toEqual(zeroOnPurpose)
  })

  test('the Local API', async () => {
    const left = (await payload.create({ collection: 'invoices', data: data() as never })) as unknown as Invoice
    expect(figures(left)).toEqual(calculated)

    const meant = (await payload.create({ collection: 'invoices', data: { ...data(), taxOverridden: true } as never })) as unknown as Invoice
    expect(figures(meant)).toEqual(zeroOnPurpose)

    // A figure other than 0 needs no flag, as before.
    const own = (await payload.create({ collection: 'invoices', data: { ...data(), taxAmount: 500 } as never })) as unknown as Invoice
    expect(figures(own)).toEqual({ amount: 10500, rows: [], subtotal: 10000, taxAmount: 500, taxOverridden: true })
  })

  test('GraphQL', async () => {
    const create = async (extra: string): Promise<Doc> => {
      const response = await graphqlHandler(
        new Request('http://localhost:3000/api/graphql', {
          body: JSON.stringify({
            query: `mutation { createInvoice(data: {
              status: draft, currency: "EUR", taxAmount: 0, discountAmount: 0, pricesIncludeTax: false, ${extra}
              items: [{ quantity: 1, unitAmount: 10000, description: "Wheel throwing course", taxCategory: "standard" }],
              customerInfo: { name: "Ada Example", email: "ada@example.com" },
              billingAddress: { city: "Example City", line1: "1 Example Street", country: "NL", postalCode: "1234AB" }
            }) { amount subtotal taxAmount taxOverridden taxBreakdown { taxCategory rate netAmount taxAmount } } }`,
          }),
          headers: { Authorization: `JWT ${staffToken}`, 'Content-Type': 'application/json' },
          method: 'POST',
        }),
      )
      const answer = (await response.json()) as { data?: { createInvoice?: Doc }; errors?: unknown }
      expect(answer.errors, JSON.stringify(answer.errors)).toBeUndefined()
      return answer.data!.createInvoice!
    }

    expect(figures(await create('taxOverridden: false,'))).toEqual(calculated)
    expect(figures(await create('taxOverridden: true,'))).toEqual(zeroOnPurpose)
  })
})

describe('an invoice edited with the admin form', () => {
  test('a changed line recalculates the tax: the stored figure the form sends back is not kept', async () => {
    const invoice = await createFromForm()

    const saved = await saveFromForm(await read(invoice.id), (body) => {
      // The form sends the line's old `totalAmount` along with the new unit amount.
      body.items[0].unitAmount = 20000
    })

    expect(figures(saved)).toEqual({ amount: 24200, rows: [['standard', 21, 20000, 4200]], subtotal: 20000, taxAmount: 4200, taxOverridden: false })
    expect(saved.items[0].totalAmount).toBe(20000)
  })

  test('the same for an invoice that code created without a tax amount', async () => {
    const { taxAmount: _tax, taxBreakdown: _rows, ...body } = createFormBody()
    const created = await rest('POST', '/invoices', body)
    expect(figures(created.body.doc!)).toEqual(calculated)

    const saved = await saveFromForm(await read(created.body.doc!.id), (form) => {
      form.items[0].quantity = 3
    })

    expect(figures(saved)).toEqual({ amount: 36300, rows: [['standard', 21, 30000, 6300]], subtotal: 30000, taxAmount: 6300, taxOverridden: false })
  })

  test('a line added in the form, and another category chosen for a stored line', async () => {
    const invoice = await createFromForm()

    const added = await saveFromForm(await read(invoice.id), (body) => {
      body.items.push({ id: rowId(), quantity: 2, unitAmount: 2500, description: 'Clay', taxCategory: 'reduced' })
    })
    expect(figures(added)).toEqual({
      amount: 17550,
      rows: [
        ['standard', 21, 10000, 2100],
        ['reduced', 9, 5000, 450],
      ],
      subtotal: 15000,
      taxAmount: 2550,
      taxOverridden: false,
    })

    // The form sends the line's stored rate and label back next to the new category.
    const moved = await saveFromForm(await read(invoice.id), (body) => {
      body.items[0].taxCategory = 'reduced'
    })
    expect(moved.items[0]).toMatchObject({ taxCategory: 'reduced', taxLabel: 'VAT 9%', taxRate: 9 })
    expect(figures(moved)).toEqual({ amount: 16350, rows: [['reduced', 9, 15000, 1350]], subtotal: 15000, taxAmount: 1350, taxOverridden: false })
  })

  test('a save that changes no figure leaves them as they are', async () => {
    const invoice = await createFromForm()

    const saved = await saveFromForm(await read(invoice.id), (body) => {
      body.notes = 'Called the customer'
    })

    expect(figures(saved)).toEqual(calculated)
    expect(saved.notes).toBe('Called the customer')
  })

  test('a tax category given to a line of an invoice that had no rates calculates the tax', async () => {
    const invoice = await createFromForm((body) => {
      delete body.items[0].taxCategory
    })

    const saved = await saveFromForm(await read(invoice.id), (body) => {
      body.items[0].taxCategory = 'standard'
    })

    expect(figures(saved)).toEqual(calculated)
  })

  test('a tax amount typed over the calculated one is kept when a line changes, until the box is unticked', async () => {
    const invoice = await createFromForm()

    const typed = await saveFromForm(await read(invoice.id), (body) => {
      body.taxAmount = 1500
    })
    expect(figures(typed)).toEqual({ amount: 11500, rows: [], subtotal: 10000, taxAmount: 1500, taxOverridden: true })

    const edited = await saveFromForm(await read(invoice.id), (body) => {
      body.items[0].unitAmount = 20000
    })
    expect(figures(edited)).toEqual({ amount: 21500, rows: [], subtotal: 20000, taxAmount: 1500, taxOverridden: true })

    const unticked = await saveFromForm(await read(invoice.id), (body) => {
      body.taxOverridden = false
    })
    expect(figures(unticked)).toEqual({ amount: 24200, rows: [['standard', 21, 20000, 4200]], subtotal: 20000, taxAmount: 4200, taxOverridden: false })
  })

  test('a tax of 0 on purpose survives a save of the form, and its copy keeps it', async () => {
    const invoice = await createFromForm((body) => {
      body.taxOverridden = true
    })

    const saved = await saveFromForm(await read(invoice.id), (body) => {
      body.items[0].unitAmount = 20000
    })
    expect(figures(saved)).toEqual({ amount: 20000, rows: [], subtotal: 20000, taxAmount: 0, taxOverridden: true })

    const copy = await rest('POST', `/invoices/${String(invoice.id)}/duplicate`, {})
    expect(copy.status, JSON.stringify(copy.body)).toBeLessThan(300)
    expect(figures(copy.body.doc!)).toEqual({ amount: 20000, rows: [], subtotal: 20000, taxAmount: 0, taxOverridden: true })
  })

  test('the copy of an invoice the form created is calculated from its own lines', async () => {
    const invoice = await createFromForm()

    const copy = await rest('POST', `/invoices/${String(invoice.id)}/duplicate`, {})

    expect(copy.status, JSON.stringify(copy.body)).toBeLessThan(300)
    expect(figures(copy.body.doc!)).toEqual(calculated)
  })
})

describe('what the form shows agrees with what is accepted', () => {
  type FieldAdmin = { description?: string; readOnly?: boolean }
  const admin = (config: Parameters<typeof createInvoicesCollection>[0], path: string[]): FieldAdmin => {
    let fields = createInvoicesCollection(config).fields as { admin?: FieldAdmin; fields?: unknown; name?: string }[]
    let found: { admin?: FieldAdmin; fields?: unknown } | undefined
    for (const name of path) {
      found = fields.find((field) => field.name === name)
      fields = (found?.fields ?? []) as typeof fields
    }
    return found?.admin ?? {}
  }

  test('with numbers from a series the number cannot be typed in, and the field is read-only and says so', async () => {
    const response = await rest('POST', '/invoices', { ...createFormBody(), number: 'MY-1' }, 'adminForm')
    expect(response.status).toBe(400)
    expect(JSON.stringify(response.body)).toContain('assigned from the series and cannot be chosen')

    for (const invoiceNumbers of [undefined, { assign: 'finalize' as const }]) {
      const number = admin({ invoiceNumbers }, ['number'])
      expect(number.readOnly).toBe(true)
      expect(number.description).toContain('It cannot be filled in or changed here')
      expect(number.description).not.toContain('unless set explicitly')
    }
    expect(admin({ invoiceNumbers: { assign: 'finalize' } }, ['number']).description).toContain('leaves the draft status')
  })

  test('with timestamp numbers the number can be filled in', () => {
    const number = admin({ invoiceNumbers: 'timestamp' }, ['number'])
    expect(number.readOnly).toBe(false)
    expect(number.description).toContain('Leave empty to have one generated')
  })

  test('the tax category of a line names the configured categories, and stays a text field', () => {
    const config = { tax: { categories: { reduced: { rate: 9 }, standard: { label: 'VAT 21%', rate: 21 } } } }
    expect(admin(config, ['items', 'taxCategory']).description).toContain('reduced (9%), standard (21%)')
    const items = createInvoicesCollection(config).fields.find((field) => 'name' in field && field.name === 'items') as { fields: { name: string; type: string }[] }
    expect(items.fields.find((field) => field.name === 'taxCategory')?.type).toBe('text')

    expect(admin({}, ['items', 'taxCategory']).description).toContain('None are configured')
  })
})
