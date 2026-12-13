// Invoice PDFs: what the default template prints (read back from the PDF's text), page breaks,
// labels and locale, the tax breakdown, the three ways to customise, the `renderInvoicePdf`
// function and the endpoint's access control. Runs on every database, because the endpoint
// reads the invoice with the collection's access rules.
//
// Set PDF_EVIDENCE_DIR to keep the rendered files for a look.
import type { Payload } from 'payload'
import type { ContentTable } from 'pdfmake/interfaces'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { extractText, getDocumentProxy } from 'unpdf'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { InvoicePdfOption } from '../src/plugin/config'
import type { Invoice } from '../src/plugin/types/index'

// What a host imports from '@xtr-dev/payload-billing/pdf'.
import { defaultInvoicePdfTemplate, defineInvoicePdf, renderInvoicePdf } from '../src/exports/pdf'
import * as mainEntry from '../src/index'
import { invoicePdfFilename, loadPdfMake } from '../src/pdf/render'
import { billingPlugin } from '../src/plugin'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

const seller = {
  address: ['Keizersgracht 1', '1015 CJ Amsterdam', 'Nederland'],
  bank: { accountHolder: 'Voorbeeld Café B.V.', bic: 'ABNANL2A', iban: 'NL91 ABNA 0417 1643 00', name: 'ABN AMRO' },
  email: 'administratie@voorbeeld.example',
  name: 'Voorbeeld Café B.V.',
  registrationNumber: '12345678',
  taxId: 'NL123456789B01',
}

const start = async (database: string, invoicePdf: boolean | InvoicePdfOption | undefined) => {
  const config = await buildConfig({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'customers', auth: true, fields: [] },
    ],
    db: testDatabaseAdapter({ name: database }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          invoices: {
            access: {
              // Staff read every invoice; a customer reads the invoices sent to their own
              // email address; nobody else reads any.
              read: ({ req }) => {
                if (req.user?.collection === 'users') {
                  return true
                }
                if (req.user?.collection === 'customers') {
                  return { 'customerInfo.email': { equals: req.user.email } }
                }
                return false
              },
            },
          },
        },
        invoicePdf,
        tax: {
          categories: {
            high: { label: 'VAT 21%', rate: 21 },
            low: { label: 'VAT 9%', rate: 9 },
            reverse: { label: 'VAT reverse-charged', rate: 0, reason: 'VAT reverse-charged to the customer (article 196, Directive 2006/112/EC).' },
          },
        },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: database })
  instances.push(payload)
  return { config, payload }
}

const customerData = {
  billingAddress: { city: 'Paris', country: 'FR', line1: '12 Rue de l’Église', postalCode: '75001' },
  currency: 'EUR',
  customerInfo: {
    company: 'Société Générale d’Électricité S.à r.l.',
    email: 'zoe@example.com',
    // Greek and Cyrillic are in the default font; the invoice has to print them.
    name: 'Zoë Brûlée / Αλέξανδρος Παπαδόπουλος / Иван Петров',
    taxId: 'FR40303265045',
  },
}

const longDescription =
  'Consultancy: architecture review of the billing flow, including a written report with findings, a prioritised list of ' +
  'recommendations and a follow-up session with the development team to walk through every item in detail'

const shortInvoice = {
  ...customerData,
  discountAmount: 2500,
  dueDate: '2027-01-12T12:00:00.000Z',
  issuedAt: '2026-12-13T12:00:00.000Z',
  items: [
    { description: longDescription, quantity: 3, taxCategory: 'high', unitAmount: 12500 },
    { description: 'Crème brûlée workshop für Entwickler', quantity: 1, taxCategory: 'high', unitAmount: 4999 },
    { description: 'Hosting — December', quantity: 1, taxCategory: 'high', unitAmount: 2900 },
    { description: 'Handbook, printed', quantity: 2, taxCategory: 'low', unitAmount: 1850 },
  ],
  notes: 'INTERNAL: customer is slow to pay',
  status: 'open',
}

let payload: Payload
let config: Awaited<ReturnType<typeof start>>['config']

const createInvoice = (data: Record<string, unknown>, on: Payload = payload) =>
  on.create({ collection: 'invoices', data: data as never }) as unknown as Promise<Invoice>

/** The text of each page. Runs of white space become one space, which also turns the no-break spaces `Intl` puts in amounts into plain ones. */
const read = async (pdf: Buffer) => {
  // drizzle-kit, which the SQL adapters load to push the schema in tests, adds an enumerable
  // `random` to `Array.prototype`, and pdf.js refuses to start when it finds one. Hiding the
  // property from enumeration leaves it working for drizzle-kit and lets the PDF be read.
  if (Object.prototype.propertyIsEnumerable.call(Array.prototype, 'random')) {
    Object.defineProperty(Array.prototype, 'random', { enumerable: false })
  }
  const document = await getDocumentProxy(new Uint8Array(pdf))
  const { text, totalPages } = await extractText(document, { mergePages: false })
  const firstPage = await document.getPage(1)
  const { info } = (await document.getMetadata()) as { info: { Subject?: string } }
  return {
    subject: info.Subject,
    pages: text.map((page) => page.replace(/\s+/g, ' ')),
    size: firstPage.view.slice(2).map((point) => Math.round(point)),
    text: text.join(' ').replace(/\s+/g, ' '),
    totalPages,
  }
}

const keep = async (name: string, pdf: Buffer) => {
  if (process.env.PDF_EVIDENCE_DIR) {
    await mkdir(process.env.PDF_EVIDENCE_DIR, { recursive: true })
    await writeFile(path.join(process.env.PDF_EVIDENCE_DIR, `${name}.pdf`), pdf)
  }
}

// Hook calls of the plugin-level hook below, to show that it ran.
const pluginHookCalls: string[] = []

// The option as a host writes it: through `defineInvoicePdf`, which types the hook's arguments
// without an annotation.
const baseOptions = defineInvoicePdf({
  footer: 'Voorbeeld Café B.V. · KvK 12345678 · BTW NL123456789B01',
  hooks: {
    beforeRender: [
      ({ sections, view }) => {
        pluginHookCalls.push(`${view.number}: ${sections.lines?.table.body.length} rows`)
      },
    ],
  },
  notes: 'Please pay within 30 days and mention the invoice number.',
  seller,
})

beforeAll(async () => {
  ;({ config, payload } = await start('pdf', baseOptions))
})

describe('the default template', () => {
  test('prints a complete invoice on one A4 page', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({ id: invoice.id, payload })
    await keep('default-a4-one-page', pdf)

    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    const { size, text, totalPages } = await read(pdf)
    expect(totalPages).toBe(1)
    // A4 in points.
    expect(size).toEqual([595, 842])

    // Seller, customer and the document's own details.
    for (const expected of [
      'Invoice',
      'Voorbeeld Café B.V.',
      'Keizersgracht 1',
      'Registration no. 12345678',
      'Tax ID NL123456789B01',
      'Bill to',
      'Société Générale d’Électricité S.à r.l.',
      'Zoë Brûlée / Αλέξανδρος Παπαδόπουλος / Иван Петров',
      '12 Rue de l’Église',
      '75001 Paris',
      'Tax ID FR40303265045',
      `Invoice number ${invoice.number}`,
      'Invoice date Dec 13, 2026',
      'Due date Jan 12, 2027',
      'Status Open',
      'Description',
      'Qty',
      'Unit price',
      'Amount',
      'Crème brûlée workshop für Entwickler',
      'Hosting — December',
      'IBAN NL91 ABNA 0417 1643 00',
      'BIC ABNANL2A',
      'Please pay within 30 days and mention the invoice number.',
      'Page 1 of 1',
      'Voorbeeld Café B.V. · KvK 12345678 · BTW NL123456789B01',
    ]) {
      expect(text).toContain(expected)
    }

    // The figures. Lines: 375.00 + 49.99 + 29.00 at 21% and 37.00 at 9%; discount 25.00.
    expect(invoice.subtotal).toBe(49099)
    for (const expected of ['€125.00', '€375.00', '€49.99', '€37.00', 'Subtotal €490.99', 'Discount -€25.00']) {
      expect(text).toContain(expected)
    }
    const [high, low] = invoice.taxBreakdown!
    const euro = (cents: number) => `€${(cents / 100).toFixed(2)}`
    expect(text).toContain(`VAT 21% on ${euro(high!.netAmount)} ${euro(high!.taxAmount)}`)
    expect(text).toContain(`VAT 9% on ${euro(low!.netAmount)} ${euro(low!.taxAmount)}`)
    expect(text).toContain(`Total ${euro(invoice.amount!)}`)

    // The invoice's own notes are internal and stay out of the PDF.
    expect(text).not.toContain('INTERNAL')
  })

  test('breaks a long invoice over pages, repeats the table header and numbers the pages', async () => {
    const items = Array.from({ length: 70 }, (_, index) => ({
      description: index === 0 ? longDescription : `Support hours, week ${index + 1}`,
      quantity: 1 + (index % 7),
      taxCategory: index % 5 === 0 ? 'low' : 'high',
      unitAmount: 9500,
    }))
    const invoice = await createInvoice({ ...shortInvoice, items })
    const pdf = await renderInvoicePdf({ id: invoice.id, payload })
    await keep('default-a4-multi-page', pdf)

    const { pages, totalPages } = await read(pdf)
    // 70 lines at about 30 to a page, and the totals block, which is never split.
    expect(totalPages).toBeGreaterThanOrEqual(3)
    expect(totalPages).toBeLessThanOrEqual(4)
    pages.forEach((page, index) => {
      expect(page).toContain(`Page ${index + 1} of ${totalPages}`)
      // The header row of the lines table is on every page that has lines.
      if (page.includes('Support hours, week')) {
        expect(page).toContain('Description Qty Unit price Tax Amount')
      }
    })
    expect(pages.filter((page) => page.includes('Support hours, week')).length).toBeGreaterThanOrEqual(3)
    // Every line is printed exactly once, and the totals are on the last page only.
    const all = pages.join(' ')
    for (let week = 2; week <= 70; week += 1) {
      expect(all.split(`Support hours, week ${week} `).length - 1).toBe(1)
    }
    expect(pages[totalPages - 1]).toContain('Total €31,517.95')
    expect(pages[0]).not.toContain('Subtotal')
  })

  test('paid date, prices including tax and a reason for a zero rate', async () => {
    const invoice = await createInvoice({
      ...customerData,
      issuedAt: '2026-12-13T12:00:00.000Z',
      items: [
        { description: 'Workshop', quantity: 1, taxCategory: 'high', unitAmount: 12100 },
        { description: 'Licence for a German company', quantity: 1, taxCategory: 'reverse', unitAmount: 50000 },
      ],
      paidAt: '2026-12-14T09:00:00.000Z',
      pricesIncludeTax: true,
      status: 'paid',
    })
    const pdf = await renderInvoicePdf({ invoice, payload })
    await keep('default-inclusive-paid-reverse-charge', pdf)
    const { text } = await read(pdf)

    expect(text).toContain('Status Paid on Dec 14, 2026')
    expect(text).toContain('Total €621.00')
    expect(text).toContain('Includes VAT 21% on €100.00 €21.00')
    expect(text).toContain('Includes VAT reverse-charged on €500.00 €0.00')
    expect(text).toContain('VAT reverse-charged to the customer (article 196, Directive 2006/112/EC).')
  })

  test('an invoice without rates prints its tax as one figure, and none when there is none', async () => {
    const withTax = await createInvoice({ ...customerData, items: [{ description: 'Item', quantity: 1, unitAmount: 5500 }], taxAmount: 1155 })
    const withTaxText = (await read(await renderInvoicePdf({ invoice: withTax, payload }))).text
    expect(withTaxText).toContain('Tax €11.55')
    expect(withTaxText).toContain('Total €66.55')
    // No tax column in the lines table.
    expect(withTaxText).toContain('Description Qty Unit price Amount')

    const without = await createInvoice({ ...customerData, items: [{ description: 'Item', quantity: 1, unitAmount: 5500 }] })
    const withoutText = (await read(await renderInvoicePdf({ invoice: without, payload }))).text
    expect(withoutText).not.toContain('Tax €')
    expect(withoutText).toContain('Total €55.00')
  })

  test('formats amounts by currency and locale, exactly', async () => {
    const yen = await createInvoice({ ...customerData, currency: 'JPY', items: [{ description: 'Item', quantity: 1, unitAmount: 1234567 }] })
    expect((await read(await renderInvoicePdf({ invoice: yen, payload }))).text).toContain('Total ¥1,234,567')

    // Larger than a double can hold with cents once divided by 100: 90 071 992 547 409.91
    const large = await createInvoice({ ...customerData, items: [{ description: 'Item', quantity: 1, unitAmount: 9007199254740991 }] })
    const largeText = (await read(await renderInvoicePdf({ invoice: large, overrides: { locale: 'nl-NL' }, payload }))).text
    expect(largeText).toContain('€ 90.071.992.547.409,91')
  })
})

describe('the text for the customer under the totals', () => {
  test("the invoice's customerNotes are printed, in place of the notes option", async () => {
    const invoice = await createInvoice({ ...shortInvoice, customerNotes: 'Thank you for the workshop, Zoë.\nDelivery in week 2.' })
    const { text } = await read(await renderInvoicePdf({ invoice, payload }))

    expect(text).toContain('Thank you for the workshop, Zoë. Delivery in week 2.')
    expect(text).not.toContain('Please pay within 30 days')
    expect(text).not.toContain('INTERNAL')
  })

  test('an invoice with empty customerNotes prints the notes option', async () => {
    const invoice = await createInvoice({ ...shortInvoice, customerNotes: '  ' })
    const { text } = await read(await renderInvoicePdf({ invoice, payload }))

    expect(text).toContain('Please pay within 30 days and mention the invoice number.')
  })

  test('printing both texts is the work of a hook', async () => {
    const invoice = await createInvoice({ ...shortInvoice, customerNotes: 'Delivery in week 2.' })
    // The option is not asked when the invoice has its own text, so printing both is the
    // work of a hook.
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: { hooks: { beforeRender: [({ sections }) => void sections.remarks?.stack.push('Please pay within 30 days.')] } },
      payload,
    })
    const { text } = await read(pdf)

    expect(text).toContain('Delivery in week 2.')
    expect(text).toContain('Please pay within 30 days.')
  })
})

describe('the entry points', () => {
  test('the main entry exports nothing of the PDF API', () => {
    expect(Object.keys(mainEntry).filter((name) => /pdf/i.test(name))).toEqual([])
  })

  test('a hook in the plugin option, written with defineInvoicePdf, runs', async () => {
    const invoice = await createInvoice(shortInvoice)
    await renderInvoicePdf({ invoice, payload })

    // Four lines and the header row.
    expect(pluginHookCalls).toContain(`${invoice.number}: 5 rows`)
  })

  test('defineInvoicePdf returns the object it was given', () => {
    const options = { locale: 'nl-NL' }
    expect(defineInvoicePdf(options)).toBe(options)
  })
})

describe('customising with options', () => {
  test('labels, locale, page size, colours and footer', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: {
        colors: { accent: '#007FFF' },
        footer: ({ invoice: rendered }) => `Factuur ${rendered.number}`,
        labels: {
          billTo: 'Factuuradres',
          dueDate: 'Vervaldatum',
          invoice: 'Factuur',
          issueDate: 'Factuurdatum',
          number: 'Factuurnummer',
          page: 'Pagina {page} van {pages}',
          statuses: { open: 'Openstaand' },
          subtotal: 'Subtotaal',
          taxOn: '{label} over {net}',
          total: 'Totaal',
        },
        locale: 'nl-NL',
        pageSize: 'LETTER',
        timeZone: 'Europe/Amsterdam',
      },
      payload,
    })
    await keep('options-dutch-letter', pdf)
    const { size, text } = await read(pdf)

    expect(size).toEqual([612, 792])
    for (const expected of [
      'Factuur',
      'Factuuradres',
      `Factuurnummer ${invoice.number}`,
      'Factuurdatum 13 dec 2026',
      'Vervaldatum 12 jan 2027',
      'Status Openstaand',
      'Subtotaal € 490,99',
      'VAT 21% over € ',
      'Totaal € ',
      'Pagina 1 van 1',
      `Factuur ${invoice.number}`,
      // A label that was not overridden keeps its English default.
      'Description',
    ]) {
      expect(text).toContain(expected)
    }
  })

  test('the seller can come from a function that gets the request', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: { seller: ({ invoice: rendered, req }) => ({ name: `Seller for ${rendered.currency} via ${typeof req.payload.find}` }) },
      payload,
    })

    expect((await read(pdf)).text).toContain('Seller for EUR via function')
  })

  test('a logo given as a data URL is embedded', async () => {
    const invoice = await createInvoice(shortInvoice)
    // A 1×1 PNG.
    const logo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const withLogo = await renderInvoicePdf({ invoice, overrides: { seller: { ...seller, logo } }, payload })

    expect(withLogo.includes(Buffer.from('/Subtype /Image'))).toBe(true)
    expect((await renderInvoicePdf({ invoice, payload })).includes(Buffer.from('/Subtype /Image'))).toBe(false)
  })

  test('a logo given as a file path is embedded, and no other file can be pulled in by a hook', async () => {
    const invoice = await createInvoice(shortInvoice)
    const directory = await mkdtemp(path.join(tmpdir(), 'payload-billing-pdf-'))
    const logoPath = path.join(directory, 'logo.png')
    const otherPath = path.join(directory, 'other.png')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    await writeFile(logoPath, png)
    await writeFile(otherPath, png)

    const withLogo = await renderInvoicePdf({ invoice, overrides: { seller: { ...seller, logo: logoPath } }, payload })
    expect(withLogo.includes(Buffer.from('/Subtype /Image'))).toBe(true)

    // A file the configuration did not name is refused by the renderer, and so is a URL.
    for (const image of [otherPath, 'https://example.com/logo.png']) {
      await expect(
        renderInvoicePdf({
          invoice,
          overrides: { hooks: { beforeRender: [({ sections }) => void sections.remarks?.stack.push({ image, width: 10 })] } },
          payload,
        }),
      ).rejects.toThrow()
    }
    await rm(directory, { force: true, recursive: true })
  })
})

describe('customising with a beforeRender hook', () => {
  test('example 1: add a paragraph', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: {
        hooks: {
          beforeRender: [
            ({ sections, view }) => {
              sections.remarks?.stack.push({
                margin: [0, 0, 0, 10],
                text: `Questions about invoice ${view.number}? Mail billing@voorbeeld.example.`,
              })
            },
          ],
        },
      },
      payload,
    })
    await keep('hook-1-paragraph', pdf)

    expect((await read(pdf)).text).toContain(`Questions about invoice ${invoice.number}? Mail billing@voorbeeld.example.`)
  })

  test('example 2: add a column to the lines', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: {
        hooks: {
          beforeRender: [
            ({ sections }) => {
              const table = (sections.lines as ContentTable).table
              // A position column in front: a width, a header cell, and a cell per line.
              ;(table.widths as string[]).unshift('auto')
              table.body.forEach((row, index) => row.unshift(index === 0 ? { bold: true, fontSize: 8, text: 'Pos.' } : String(index)))
            },
          ],
        },
      },
      payload,
    })
    await keep('hook-2-column', pdf)
    const { text } = await read(pdf)

    expect(text).toContain('Pos. Description Qty')
    expect(text).toContain('2 Crème brûlée workshop für Entwickler')
    expect(text).toContain('4 Handbook, printed')
  })

  test('example 3: add a line to the totals, from an async hook that reads the database', async () => {
    const invoice = await createInvoice({
      ...shortInvoice,
      customerInfo: { ...customerData.customerInfo, email: 'deposit@example.com' },
      metadata: { depositCents: 10000 },
    })
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: {
        hooks: {
          beforeRender: [
            async ({ definition, format, invoice: rendered, req, sections }) => {
              // Any lookup the document needs; here, how many invoices this customer has.
              const { totalDocs } = await req.payload.count({
                collection: 'invoices',
                req,
                where: { 'customerInfo.email': { equals: rendered.customerInfo?.email } },
              })
              const deposit = (rendered.metadata as { depositCents: number }).depositCents
              const rows = (sections.totals as ContentTable).table.body
              rows.push(
                ['Deposit received', { alignment: 'right', text: format.money(-deposit) }],
                [
                  { bold: true, text: 'Still to pay' },
                  { alignment: 'right', bold: true, text: format.money((rendered.amount ?? 0) - deposit) },
                ],
              )
              return { ...definition, info: { ...definition.info, subject: `Invoice ${totalDocs} for this customer` } }
            },
          ],
        },
      },
      payload,
    })
    await keep('hook-3-totals-line', pdf)
    const { subject, text } = await read(pdf)

    expect(text).toContain('Deposit received -€100.00')
    expect(text).toContain(`Still to pay €${(((invoice.amount ?? 0) - 10000) / 100).toFixed(2)}`)
    // The definition the hook returned was the one that was rendered.
    expect(subject).toBe('Invoice 1 for this customer')
  })

  test('hooks run in order, each on the result of the one before', async () => {
    const invoice = await createInvoice(shortInvoice)
    const calls: string[] = []
    await renderInvoicePdf({
      invoice,
      overrides: {
        hooks: {
          beforeRender: [
            ({ definition }) => {
              calls.push('first')
              return { ...definition, info: { title: 'From the first hook' } }
            },
            ({ definition }) => {
              calls.push(`second saw "${definition.info?.title}"`)
            },
          ],
        },
      },
      payload,
    })

    expect(calls).toEqual(['first', 'second saw "From the first hook"'])
  })
})

describe('replacing the template', () => {
  test('a template of the host builds the whole document from the view', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: {
        template: ({ format, view }) => ({
          content: [
            { fontSize: 18, text: `Receipt ${view.number}` },
            ...view.lines.map((line) => `${line.quantity} × ${line.description}: ${format.money(line.totalAmount)}`),
            { bold: true, text: `Paid by ${view.customer.name}: ${format.money(view.amount)}` },
          ],
          defaultStyle: { font: 'Roboto' },
        }),
      },
      payload,
    })
    await keep('template-replaced', pdf)
    const { text } = await read(pdf)

    expect(text).toContain(`Receipt ${invoice.number}`)
    expect(text).toContain('2 × Handbook, printed: €37.00')
    expect(text).not.toContain('Bill to')
  })

  test('a template can start from the default one', async () => {
    const invoice = await createInvoice(shortInvoice)
    const pdf = await renderInvoicePdf({
      invoice,
      overrides: {
        template: (args) => {
          const { definition, sections } = defaultInvoicePdfTemplate(args)
          sections.header.columns.reverse()
          return { ...definition, watermark: { opacity: 0.08, text: 'COPY' } }
        },
      },
      payload,
    })

    const { text } = await read(pdf)
    expect(text).toContain('Bill to')
    expect(text).toContain('COPY')
  })
})

describe('renderInvoicePdf', () => {
  test('reads the invoice with access control when asked to', async () => {
    const mine = await createInvoice(shortInvoice)
    const theirs = await createInvoice({ ...shortInvoice, customerInfo: { ...customerData.customerInfo, email: 'other@example.com' } })
    const zoe = { id: 1, collection: 'customers', email: 'zoe@example.com' } as never

    expect((await renderInvoicePdf({ id: mine.id, overrideAccess: false, payload, user: zoe })).subarray(0, 5).toString()).toBe('%PDF-')
    await expect(renderInvoicePdf({ id: theirs.id, overrideAccess: false, payload, user: zoe })).rejects.toMatchObject({ status: 404 })
    await expect(renderInvoicePdf({ id: mine.id, overrideAccess: false, payload })).rejects.toMatchObject({ status: 403 })
    // Without `overrideAccess: false` it reads like the Local API: everything.
    expect((await renderInvoicePdf({ id: theirs.id, payload })).length).toBeGreaterThan(1000)
  })

  test('says so when the option is off', async () => {
    const { payload: off } = await start('pdf-off', undefined)
    const invoice = await createInvoice(shortInvoice, off)

    await expect(renderInvoicePdf({ invoice, payload: off })).rejects.toThrow('Invoice PDFs are off. Set the invoicePdf option of billingPlugin to turn them on.')
  })
})

describe('GET /api/invoices/:id/pdf', () => {
  let adminToken: string
  let zoeToken: string
  let mine: Invoice
  let theirs: Invoice

  const get = (url: string, token?: string, on = config) =>
    handleEndpoints({
      config: on,
      request: new Request(`http://localhost/api${url}`, { headers: token ? { Authorization: `JWT ${token}` } : {} }),
    })

  beforeAll(async () => {
    await payload.create({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } as never })
    await payload.create({ collection: 'customers' as never, data: { email: 'zoe@example.com', password: 'test-password' } as never })
    adminToken = (await payload.login({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } } as never)).token!
    zoeToken = (await payload.login({ collection: 'customers', data: { email: 'zoe@example.com', password: 'test-password' } } as never)).token!
    mine = await createInvoice(shortInvoice)
    theirs = await createInvoice({ ...shortInvoice, customerInfo: { ...customerData.customerInfo, email: 'other@example.com' } })
  })

  test('an admin gets the PDF, with its type, a file name and no caching', async () => {
    const response = await get(`/invoices/${theirs.id}/pdf`, adminToken)

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
    expect(response.headers.get('Content-Disposition')).toBe(`inline; filename="invoice-${theirs.number}.pdf"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const pdf = Buffer.from(await response.arrayBuffer())
    expect(response.headers.get('Content-Length')).toBe(String(pdf.length))
    expect((await read(pdf)).text).toContain(`Invoice number ${theirs.number}`)
  })

  test('?download=1 asks the browser to save the file', async () => {
    const response = await get(`/invoices/${mine.id}/pdf?download=1`, adminToken)

    expect(response.headers.get('Content-Disposition')).toBe(`attachment; filename="invoice-${mine.number}.pdf"`)
  })

  test('a customer gets their own invoice', async () => {
    const response = await get(`/invoices/${mine.id}/pdf`, zoeToken)

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
  })

  test("a customer gets, for someone else's invoice, the answer the collection's own endpoint gives", async () => {
    const pdf = await get(`/invoices/${theirs.id}/pdf`, zoeToken)
    const document = await get(`/invoices/${theirs.id}`, zoeToken)

    expect(document.status).toBe(404)
    expect(pdf.status).toBe(document.status)
    expect(pdf.headers.get('Content-Type')).toBe(document.headers.get('Content-Type'))
    expect(await pdf.json()).toEqual(await document.json())
  })

  test('the same answer for an invoice that does not exist', async () => {
    // An id of the right kind for the database that no invoice has.
    const missing = typeof mine.id === 'number' ? 999999 : '0123456789abcdef01234567'
    const pdf = await get(`/invoices/${missing}/pdf`, zoeToken)
    const forbiddenOne = await get(`/invoices/${theirs.id}/pdf`, zoeToken)

    expect(pdf.status).toBe(404)
    expect(await pdf.json()).toEqual(await forbiddenOne.json())
  })

  test('an anonymous request gets the answer the collection gives anonymous readers', async () => {
    const pdf = await get(`/invoices/${mine.id}/pdf`)
    const document = await get(`/invoices/${mine.id}`)

    expect(document.status).toBe(403)
    expect(pdf.status).toBe(403)
    expect(await pdf.json()).toEqual(await document.json())
  })

  test('there is no endpoint with endpoint: false, and none without the option', async () => {
    // Looked up in the built config: `handleEndpoints` keeps one Payload instance per process,
    // so a second configuration cannot be requested through it in this file.
    const paths = (instance: Payload) => {
      const endpoints = instance.collections.invoices.config.endpoints
      return endpoints ? endpoints.map((endpoint) => endpoint.path) : []
    }
    const { payload: withoutEndpoint } = await start('pdf-no-endpoint', defineInvoicePdf({ endpoint: false, seller }))
    const { payload: off } = await start('pdf-off-2', undefined)

    expect(paths(payload)).toContain('/:id/pdf')
    expect(paths(withoutEndpoint)).not.toContain('/:id/pdf')
    expect(paths(off)).not.toContain('/:id/pdf')
    // With `endpoint: false` the function still renders.
    const invoice = await createInvoice(shortInvoice, withoutEndpoint)
    expect((await renderInvoicePdf({ invoice, payload: withoutEndpoint })).subarray(0, 5).toString()).toBe('%PDF-')
  })
})

describe('loading pdfmake', () => {
  // The case of a host without the package is checked by `pnpm test:pack`, in a project
  // that does not have pdfmake installed.
  test('finds the package and the font it ships', async () => {
    const { pdfmake, roboto } = await loadPdfMake()

    expect(typeof pdfmake.constructor).toBe('function')
    expect(Object.keys(roboto)).toEqual(['Roboto'])
  })
})

describe('the file name of the download', () => {
  const context = (number: string) => ({ invoice: { number } as Invoice, payload, req: {} as never })

  test('is invoice-<number>.pdf by default', () => {
    expect(invoicePdfFilename({}, context('INV-2026-0042'))).toBe('invoice-INV-2026-0042.pdf')
  })

  test('comes from the filename option and is made safe for a header', () => {
    const filename = invoicePdfFilename(
      { filename: ({ invoice }) => `Factuur "${invoice.number}"\r\nX-Injected: 1/../../etc` },
      context('INV-2026-0042'),
    )

    expect(filename).toBe('Factuur-INV-2026-0042-X-Injected-1-..-..-etc.pdf')
  })

  test('falls back to invoice.pdf when nothing usable is left', () => {
    expect(invoicePdfFilename({ filename: () => '///' }, context('x'))).toBe('invoice.pdf')
  })
})
