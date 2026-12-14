// Invoice PDFs over REST when the document cannot be rendered truthfully or cheaply: a reader
// who may not read a field the invoice's figures need, an invoice over the size limits, and a
// stored currency that cannot be formatted. Each has to be answered with a 422 that says why,
// never with a PDF that prints a zero in a hidden figure's place and never with a 500.
//
// This is a file of its own because `handleEndpoints` keeps one Payload instance per process,
// and these requests need a configuration with field-level access and small limits. It runs on
// every database, because the endpoint reads the invoice with the collection's access rules.
import type { CollectionConfig, Field, Payload } from 'payload'

import { testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { extractText, getDocumentProxy } from 'unpdf'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice } from '../src/plugin/types/index'

import { defineInvoicePdf } from '../src/exports/pdf'
import { billingPlugin } from '../src/plugin'
import { testEmailAdapter } from './helpers/testEmailAdapter'

/**
 * The field paths (`amount`, `items.description`) that are hidden from customers right now.
 * The field-level `read` access below consults it on every read, so one configuration serves
 * every variant: a test names the fields to hide, requests, and clears the set.
 */
const hiddenFromCustomers = new Set<string>()

/** Gives every field of the collection, at any depth, a `read` access that follows `hiddenFromCustomers`. */
const withSwitchableReadAccess = (fields: Field[], prefix = ''): Field[] =>
  fields.map((field) => {
    if (!('name' in field)) {
      return field
    }
    const fieldPath = `${prefix}${field.name}`
    return {
      ...field,
      access: { ...(field as { access?: object }).access, read: ({ req }) => req.user?.collection === 'users' || !hiddenFromCustomers.has(fieldPath) },
      ...('fields' in field ? { fields: withSwitchableReadAccess(field.fields, `${fieldPath}.`) } : {}),
    } as Field
  })

let payload: Payload
let config: Awaited<ReturnType<typeof buildConfig>>
let adminToken: string
let zoeToken: string
let invoice: Invoice

const get = (url: string, token: string) =>
  handleEndpoints({ config, request: new Request(`http://localhost/api${url}`, { headers: { Authorization: `JWT ${token}` } }) })

/** The PDF's text with runs of white space as one space. */
const read = async (response: Response) => {
  // drizzle-kit, which the SQL adapters load to push the schema in tests, adds an enumerable
  // `random` to `Array.prototype`, and pdf.js refuses to start when it finds one.
  if (Object.prototype.propertyIsEnumerable.call(Array.prototype, 'random')) {
    Object.defineProperty(Array.prototype, 'random', { enumerable: false })
  }
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(await response.arrayBuffer())), { mergePages: true })
  return text.replace(/\s+/g, ' ')
}

const invoiceData = {
  billingAddress: { city: 'Paris', country: 'FR', line1: 'SECRETSTREET 12', postalCode: '75001' },
  currency: 'EUR',
  customerInfo: { company: 'Zoe SARL', email: 'zoe@example.com', name: 'Zoe Example', taxId: 'SECRETTAXID' },
  customerNotes: 'SECRETNOTES',
  items: [{ description: 'SECRETLINE', quantity: 3, taxCategory: 'high', unitAmount: 4321 }],
}

const create = (data: Record<string, unknown>) => payload.create({ collection: 'invoices', data: data as never }) as unknown as Promise<Invoice>

beforeAll(async () => {
  config = await buildConfig({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'customers', auth: true, fields: [] },
    ],
    db: testDatabaseAdapter({ name: 'pdf-refusals' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          invoices: {
            access: {
              read: ({ req }) =>
                req.user?.collection === 'users' ? true : req.user?.collection === 'customers' ? { 'customerInfo.email': { equals: req.user.email } } : false,
            },
            extend: (collection: CollectionConfig) => ({ ...collection, fields: withSwitchableReadAccess(collection.fields) }),
          },
        },
        // Limits small enough to cross with an invoice that every database stores quickly.
        invoicePdf: defineInvoicePdf({ limits: { characters: 2000, charactersPerText: 500, lines: 5 }, seller: { name: 'Seller' } }),
        tax: { categories: { high: { label: 'VAT 21%', rate: 21 } } },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'pdf-refusals' })
  await payload.create({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } as never })
  await payload.create({ collection: 'customers' as never, data: { email: 'zoe@example.com', password: 'test-password' } as never })
  adminToken = (await payload.login({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } } as never)).token!
  zoeToken = (await payload.login({ collection: 'customers', data: { email: 'zoe@example.com', password: 'test-password' } } as never)).token!
  invoice = await create(invoiceData)
})

afterAll(async () => {
  await payload.db.destroy?.()
})

describe('a customer who may not read a field of the invoice', () => {
  const asCustomerWithout = async (fields: string[]) => {
    fields.forEach((field) => hiddenFromCustomers.add(field))
    try {
      const document = await get(`/invoices/${invoice.id}`, zoeToken)
      const pdf = await get(`/invoices/${invoice.id}/pdf`, zoeToken)
      return { document: (await document.json()) as Record<string, unknown>, documentStatus: document.status, pdf }
    } finally {
      hiddenFromCustomers.clear()
    }
  }

  test.each([
    [['amount', 'subtotal', 'taxAmount', 'taxBreakdown'], '"subtotal"'],
    [['amount'], '"amount"'],
    [['taxAmount'], '"taxAmount"'],
    [['items'], '"items"'],
    [['number'], '"number"'],
    [['currency'], '"currency"'],
    [['items.description'], '"items.0.description"'],
    [['items.unitAmount'], '"items.0.unitAmount"'],
    [['items.quantity'], '"items.0.quantity"'],
  ])('without %j there is no PDF: 422, naming the field', async (fields, named) => {
    const { document, documentStatus, pdf } = await asCustomerWithout(fields)

    // The document itself is readable, without the hidden field.
    expect(documentStatus).toBe(200)
    expect(document.id).toBe(invoice.id)
    expect(pdf.status).toBe(422)
    expect(pdf.headers.get('Content-Type')).toContain('application/json')
    const { errors } = (await pdf.json()) as { errors: { message: string }[] }
    expect(errors[0]!.message).toMatch(/^This invoice cannot be rendered as a PDF: /)
    expect(errors[0]!.message).toContain(named)
    // The refusal says which field, and nothing of what is in it.
    expect(JSON.stringify(errors)).not.toContain('SECRET')
    expect(JSON.stringify(errors)).not.toContain('4321')
  })

  test.each([
    [['customerInfo.taxId'], 'SECRETTAXID'],
    [['billingAddress'], 'SECRETSTREET'],
    [['customerNotes'], 'SECRETNOTES'],
  ])('without %j, which the figures do not need, the PDF is made without it', async (fields, secret) => {
    const { pdf } = await asCustomerWithout(fields)

    expect(pdf.status).toBe(200)
    const text = await read(pdf)
    expect(text).not.toContain(secret)
    expect(text).toContain('SECRETLINE 3 €43.21 VAT 21% €129.63')
    expect(text).toContain('Total €156.85')
  })

  test('staff, and the customer when nothing is hidden, get every field', async () => {
    for (const token of [adminToken, zoeToken]) {
      const text = await read(await get(`/invoices/${invoice.id}/pdf`, token))
      for (const expected of ['SECRETTAXID', 'SECRETSTREET', 'SECRETNOTES', 'SECRETLINE', 'Subtotal €129.63', 'Total €156.85']) {
        expect(text).toContain(expected)
      }
    }
    // Hidden from customers only: staff still get the PDF.
    hiddenFromCustomers.add('amount')
    try {
      expect((await get(`/invoices/${invoice.id}/pdf`, adminToken)).status).toBe(200)
    } finally {
      hiddenFromCustomers.clear()
    }
  })
})

describe('an invoice over the limits of invoicePdf.limits', () => {
  const refusalOf = async (data: Record<string, unknown>) => {
    const stored = await create({ ...invoiceData, ...data })
    const response = await get(`/invoices/${stored.id}/pdf`, adminToken)
    const body = response.status === 200 ? null : ((await response.json()) as { errors: { message: string }[] })
    return { message: body?.errors[0]?.message, status: response.status }
  }
  const line = { description: 'Line', quantity: 1, unitAmount: 100 }

  test('too many lines', async () => {
    expect(await refusalOf({ items: Array.from({ length: 6 }, () => line) })).toEqual({
      message: 'This invoice cannot be rendered as a PDF: it has 6 lines, more than the 5 that invoicePdf.limits.lines allows.',
      status: 422,
    })
    expect((await refusalOf({ items: Array.from({ length: 5 }, () => line) })).status).toBe(200)
  })

  test('one text that is too long', async () => {
    expect(await refusalOf({ items: [{ ...line, description: 'lorem '.repeat(84) }] })).toEqual({
      message:
        'This invoice cannot be rendered as a PDF: "items.0.description" has 504 characters, more than the 500 that invoicePdf.limits.charactersPerText allows.',
      status: 422,
    })
  })

  test('too much text in all', async () => {
    const { message, status } = await refusalOf({ items: Array.from({ length: 5 }, () => ({ ...line, description: 'lorem '.repeat(80) })) })

    expect(status).toBe(422)
    expect(message).toMatch(/its texts have \d+ characters together, more than the 2000 that invoicePdf.limits.characters allows\.$/)
  })
})

describe('a stored currency that cannot be formatted', () => {
  test('is answered with 422, while the document itself stays readable', async () => {
    const stored = await create(invoiceData)
    // Written past the collection's validation, as a document from an import or an older
    // version may be: the PDF must not depend on what the collection refuses today.
    await payload.db.updateOne({ id: stored.id, collection: 'invoices', data: { currency: 'ZZ' } })

    const document = await get(`/invoices/${stored.id}`, adminToken)
    expect(document.status).toBe(200)
    expect(((await document.json()) as Invoice).currency).toBe('ZZ')
    const pdf = await get(`/invoices/${stored.id}/pdf`, adminToken)
    expect(pdf.status).toBe(422)
    expect(((await pdf.json()) as { errors: { message: string }[] }).errors[0]!.message).toBe(
      'This invoice cannot be rendered as a PDF: "currency" is "ZZ", which is not a currency code that Intl.NumberFormat knows.',
    )
  })
})

describe('an invoice that 0.16.0 stored with taxAmount: null', () => {
  // 0.16.0 answered 201 to a create or update with `taxAmount: null` and stored the null. The
  // row is written here past the collection's hooks, which store 0 today.
  const storedWithoutTax = async () => {
    const stored = await create({ ...invoiceData, items: [{ description: 'Old line', quantity: 2, unitAmount: 2800 }] })
    await payload.db.updateOne({ id: stored.id, collection: 'invoices', data: { taxAmount: null } })
    return stored
  }

  test('is rendered for whoever may read it, as an invoice without a tax figure', async () => {
    const stored = await storedWithoutTax()

    const document = await get(`/invoices/${stored.id}`, adminToken)
    expect(((await document.json()) as Invoice).taxAmount ?? null).toBeNull()
    for (const token of [adminToken, zoeToken]) {
      const pdf = await get(`/invoices/${stored.id}/pdf`, token)
      expect(pdf.status).toBe(200)
      const text = await read(pdf)
      expect(text).toContain('Old line 2 €28.00 €56.00')
      expect(text).toContain('Subtotal €56.00 Total €56.00')
    }
  })

  test('a customer from whom taxAmount is hidden still gets no PDF', async () => {
    const stored = await storedWithoutTax()
    hiddenFromCustomers.add('taxAmount')
    try {
      const pdf = await get(`/invoices/${stored.id}/pdf`, zoeToken)
      expect(pdf.status).toBe(422)
      expect(((await pdf.json()) as { errors: { message: string }[] }).errors[0]!.message).toBe(
        'This invoice cannot be rendered as a PDF: "taxAmount" is missing. The PDF needs this field; a field that the requesting user may not read is left out of the document.',
      )
    } finally {
      hiddenFromCustomers.clear()
    }
  })
})

describe('an invoice whose stored figures are fractions', () => {
  test('is answered with 422 by the endpoint, while the document itself stays readable', async () => {
    const stored = await create({ ...invoiceData, items: [{ description: 'Old line', quantity: 2, unitAmount: 2800 }] })
    // What 0.16.0 stored for `taxAmount: 0.5`: the fraction, in the tax and in the total.
    await payload.db.updateOne({ id: stored.id, collection: 'invoices', data: { amount: 5600.5, taxAmount: 0.5 } })

    const document = await get(`/invoices/${stored.id}`, adminToken)
    expect(document.status).toBe(200)
    expect(((await document.json()) as Invoice).amount).toBe(5600.5)
    const pdf = await get(`/invoices/${stored.id}/pdf`, adminToken)
    expect(pdf.status).toBe(422)
    expect(((await pdf.json()) as { errors: { message: string }[] }).errors[0]!.message).toMatch(
      /^This invoice cannot be rendered as a PDF: "taxAmount" is 0\.5, which is not a whole number of the currency's smallest unit\./,
    )
  })
})

// MongoDB cannot hold NaN in a number field, and 0.16.0 refused these requests there.
describe.skipIf(testAdapterName() === 'mongodb')('an invoice that 0.16.0 stored with a figure that is not a number', () => {
  test('gets a 422 that says so, not a PDF that prints NaN and not a 500', async () => {
    const stored = await create({ ...invoiceData, items: [{ description: 'Old line', quantity: 2, unitAmount: 2800 }] })
    // What 0.16.0 stored for `taxAmount: 'abc'` on SQLite and Postgres: "not a number" in the column.
    await payload.db.updateOne({ id: stored.id, collection: 'invoices', data: { taxAmount: Number.NaN } })

    const pdf = await get(`/invoices/${stored.id}/pdf`, adminToken)

    expect(pdf.status).toBe(422)
    expect(((await pdf.json()) as { errors: { message: string }[] }).errors[0]!.message).toBe(
      'This invoice cannot be rendered as a PDF: "taxAmount" is NaN (not a number), and the PDF needs a number there.',
    )
  })
})
