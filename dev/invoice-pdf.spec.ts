// Invoice PDFs: what the default template prints (read back from the PDF's text), page breaks,
// labels and locale, the tax breakdown, the three ways to customise, the `renderInvoicePdf`
// function and the endpoint's access control. Runs on every database, because the endpoint
// reads the invoice with the collection's access rules.
//
// Set PDF_EVIDENCE_DIR to keep the rendered files for a look.
import type { Payload } from 'payload'
import type { ContentTable } from 'pdfmake/interfaces'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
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

  test('?download=0 and ?download=false show the file; ?download alone saves it', async () => {
    const disposition = async (query: string) => (await get(`/invoices/${mine.id}/pdf${query}`, adminToken)).headers.get('Content-Disposition')

    expect(await disposition('?download=0')).toMatch(/^inline; /)
    expect(await disposition('?download=false')).toMatch(/^inline; /)
    expect(await disposition('?download=FALSE')).toMatch(/^inline; /)
    expect(await disposition('?download')).toMatch(/^attachment; /)
    expect(await disposition('?download=true')).toMatch(/^attachment; /)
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

describe('what the status row says', () => {
  test('a void or uncollectible invoice that still has a paidAt prints its status, never "Paid on"', async () => {
    const paid = await createInvoice({ ...shortInvoice, paidAt: '2026-12-14T09:00:00.000Z', status: 'paid' })
    expect((await read(await renderInvoicePdf({ invoice: paid, payload }))).text).toContain('Status Paid on Dec 14, 2026')

    // The collection keeps `paidAt` when a paid invoice is closed.
    const voided = (await payload.update({ id: paid.id, collection: 'invoices', data: { status: 'void' } as never })) as unknown as Invoice
    expect(voided.paidAt).toBeTruthy()
    const voidText = (await read(await renderInvoicePdf({ invoice: voided, payload }))).text
    expect(voidText).toContain('Status Void')
    expect(voidText).not.toContain('Paid on')

    const uncollectibleText = (await read(await renderInvoicePdf({ invoice: { ...voided, status: 'uncollectible' }, payload }))).text
    expect(uncollectibleText).toContain('Status Uncollectible')
    expect(uncollectibleText).not.toContain('Paid on')
  })
})

describe('tax on an invoice without a breakdown', () => {
  test("a tax total of the host keeps the reason sentence of a zero-rate line", async () => {
    const invoice = await createInvoice({
      ...customerData,
      items: [{ description: 'Service', quantity: 1, taxCategory: 'reverse', unitAmount: 10000 }],
      taxAmount: 0,
    })
    // The host's figure replaces the calculation: no breakdown is stored, the line keeps its reason.
    expect(invoice.taxOverridden).toBe(true)
    expect(invoice.taxBreakdown ?? []).toEqual([])
    const { text } = await read(await renderInvoicePdf({ invoice, payload }))

    expect(text).toContain('VAT reverse-charged to the customer (article 196, Directive 2006/112/EC).')
    // Once, however many lines carry it.
    const twoLines = { ...invoice, items: [invoice.items[0]!, invoice.items[0]!] }
    const twice = (await read(await renderInvoicePdf({ invoice: twoLines, payload }))).text
    expect(twice.split('VAT reverse-charged to the customer').length - 1).toBe(1)
  })

  test('with prices that include tax the subtotal says so', async () => {
    const inclusive = await createInvoice({
      ...customerData,
      items: [{ description: 'Workshop', quantity: 1, taxCategory: 'high', unitAmount: 12100 }],
      pricesIncludeTax: true,
    })
    const inclusiveText = (await read(await renderInvoicePdf({ invoice: inclusive, payload }))).text
    expect(inclusiveText).toContain('Subtotal incl. tax €121.00')

    const translated = (await read(await renderInvoicePdf({ invoice: inclusive, overrides: { labels: { subtotalIncludingTax: 'Subtotaal incl. btw' } }, payload }))).text
    expect(translated).toContain('Subtotaal incl. btw €121.00')

    const exclusive = await createInvoice({ ...customerData, items: [{ description: 'Workshop', quantity: 1, taxCategory: 'high', unitAmount: 10000 }] })
    const exclusiveText = (await read(await renderInvoicePdf({ invoice: exclusive, payload }))).text
    expect(exclusiveText).toContain('Subtotal €100.00')
    expect(exclusiveText).not.toContain('incl. tax')
  })
})

describe('a document that cannot be rendered truthfully is refused', () => {
  let complete: Invoice
  // A seller function that records its calls: a refusal has to come before any option
  // function, hook or template runs.
  const sellerCalls: string[] = []
  const watching = {
    seller: () => {
      sellerCalls.push('called')
      return seller
    },
  }
  const refusal = (invoice: unknown, overrides: Record<string, unknown> = {}) =>
    renderInvoicePdf({ invoice: invoice as Invoice, overrides: { ...watching, ...overrides }, payload }).then(
      () => 'rendered',
      (error: { message: string; status?: number }) => `${error.status}: ${error.message}`,
    )

  beforeAll(async () => {
    complete = await createInvoice(shortInvoice)
  })

  test.each(['number', 'items', 'subtotal', 'amount', 'taxAmount', 'currency'] as const)(
    'without %s, the field a reader was not allowed to see, there is no PDF with a zero in its place',
    async (field) => {
      const { [field]: _hidden, ...incomplete } = complete

      const answer = await refusal(incomplete)
      expect(answer).toMatch(/^422: This invoice cannot be rendered as a PDF: /)
      expect(answer).toContain(`"${field}"`)
    },
  )

  test.each(['description', 'quantity', 'unitAmount'] as const)('without %s on a line', async (field) => {
    const { [field]: _hidden, ...line } = complete.items[1]!

    const answer = await refusal({ ...complete, items: [complete.items[0], line] })
    expect(answer).toMatch(/^422: This invoice cannot be rendered as a PDF: /)
    expect(answer).toContain(`"items.1.${field}"`)
  })

  test('figures that are not numbers are refused, in the totals, the lines and the breakdown', async () => {
    expect(await refusal({ ...complete, amount: '129.63' })).toContain('"amount"')
    expect(await refusal({ ...complete, subtotal: Number.NaN })).toContain('"subtotal"')
    expect(await refusal({ ...complete, discountAmount: {} })).toContain('"discountAmount"')
    expect(await refusal({ ...complete, items: [{ ...complete.items[0], totalAmount: 'x' }] })).toContain('"items.0.totalAmount"')
    expect(await refusal({ ...complete, taxBreakdown: [{ ...complete.taxBreakdown![0], netAmount: null }] })).toContain('"taxBreakdown.0.netAmount"')
  })

  test('a line description that is not text never reaches the renderer as a structure', async () => {
    // Each of these is a pdfmake node: handed on as it is, it would draw a QR code, a link or a table.
    for (const description of [{ qr: 'https://example.com/pay-here' }, { link: 'https://example.com', text: 'click' }, { table: { body: [['x']] } }, ['a', 'b'], 5, null]) {
      const answer = await refusal({ ...complete, items: [{ ...complete.items[0], description }] })
      expect(answer).toMatch(/^422: .*"items.0.description"/)
    }
  })

  test('other values of the document that are not text are left out, not handed to the renderer', async () => {
    const pdf = await renderInvoicePdf({
      invoice: {
        ...complete,
        billingAddress: { city: { qr: 'city' }, line1: '12 Rue de l’Église' },
        customerInfo: { company: { text: 'INJECTED', link: 'https://example.com' }, name: 'Zoë' },
        customerNotes: { qr: 'notes' },
        items: [{ ...complete.items[0], taxLabel: { qr: 'label' } }],
        status: { text: 'INJECTED' },
      } as unknown as Invoice,
      overrides: {
        // What a seller function might build from stored data.
        seller: () => ({ address: ['Keizersgracht 1', { qr: 'address' }], name: 'Voorbeeld', taxId: { text: 'INJECTED' } }) as never,
      },
      payload,
    })
    const { text } = await read(pdf)

    expect(text).toContain('Zoë')
    expect(text).toContain('Keizersgracht 1')
    expect(text).not.toContain('INJECTED')
    // No QR code was drawn: pdfmake draws one as a vector of filled squares.
    expect(pdf.length).toBeLessThan((await renderInvoicePdf({ invoice: complete, payload })).length + 2000)
  })

  test('a currency Intl does not know', async () => {
    for (const currency of ['ZZ', '12', '', 'EURO']) {
      expect(await refusal({ ...complete, currency })).toMatch(/^422: This invoice cannot be rendered as a PDF: .*currency/)
    }
  })

  test('more lines than limits.lines, 1000 by default', async () => {
    const lines = (count: number) => ({ ...complete, items: Array.from({ length: count }, () => complete.items[1]!) })

    expect(await refusal(lines(1001))).toBe(
      '422: This invoice cannot be rendered as a PDF: it has 1001 lines, more than the 1000 that invoicePdf.limits.lines allows.',
    )
    expect(await refusal(lines(4), { limits: { lines: 3 } })).toContain('it has 4 lines, more than the 3 that')
    expect(await refusal(lines(3), { limits: { lines: 3 } })).toBe('rendered')
  })

  test('more text than limits.characters, 200,000 by default', async () => {
    // 11 lines of 19,000 characters: each within the limit for one text, together over the total.
    const wordy = { ...complete, items: Array.from({ length: 11 }, () => ({ ...complete.items[1]!, description: 'lorem ipsum '.repeat(1583) })) }

    expect(await refusal(wordy)).toMatch(/^422: This invoice cannot be rendered as a PDF: its texts have \d+ characters together, more than the 200000 that invoicePdf.limits.characters allows\.$/)
    expect(await refusal(complete, { limits: { characters: 100 } })).toContain('more than the 100 that invoicePdf.limits.characters allows')
  })

  test('one text longer than limits.charactersPerText, 20,000 by default', async () => {
    const answer = await refusal({ ...complete, items: [{ ...complete.items[0], description: 'A'.repeat(20_001) }] })
    expect(answer).toBe(
      '422: This invoice cannot be rendered as a PDF: "items.0.description" has 20001 characters, more than the 20000 that invoicePdf.limits.charactersPerText allows.',
    )
    // The short invoice without its one long description, which is over a limit of 50 itself.
    const brief = { ...complete, items: complete.items.slice(1) }
    expect(await refusal({ ...brief, customerNotes: 'N'.repeat(51) }, { limits: { charactersPerText: 50 } })).toContain('"customerNotes" has 51 characters')
    // The `notes` option's text for this invoice is held to the same limit.
    expect(await refusal(brief, { limits: { charactersPerText: 50 }, notes: () => 'N'.repeat(51) })).toContain('the notes option')
    expect(await refusal({ ...complete, items: [] })).toContain('"items" is missing or is not a list of at least one line')
  })

  test('none of these refusals ran an option function first', () => {
    // Only the one render that succeeded (three lines, within the limit) and the notes
    // option's refusal, which can only be known after the options were resolved.
    expect(sellerCalls.length).toBe(2)
  })
})

describe('the logo', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  let directory: string
  let logoPath: string
  let invoice: Invoice

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'payload-billing-pdf-logo-'))
    logoPath = path.join(directory, 'logo.png')
    await writeFile(logoPath, png)
    await writeFile(path.join(directory, 'not-an-image.txt'), 'SECRET-FILE-CONTENT')
    invoice = await createInvoice(shortInvoice)
  })
  afterAll(async () => {
    await rm(directory, { force: true, recursive: true })
  })

  test('a path that is not absolute, a file: URL and a web URL are refused', async () => {
    const relative = path.relative(process.cwd(), logoPath)
    for (const logo of [relative, `file://${logoPath}`, 'https://example.com/logo.png', 'http://127.0.0.1:9/logo.png']) {
      await expect(renderInvoicePdf({ invoice, overrides: { seller: { ...seller, logo } }, payload })).rejects.toThrow(
        'invoicePdf.seller.logo has to be a data: URL or the absolute path of a PNG or JPEG file',
      )
    }
  })

  test('a data: URL that is not a base64-encoded PNG or JPEG is refused', async () => {
    for (const logo of ['data:text/html,<b>x</b>', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:/../../etc/passwd']) {
      await expect(renderInvoicePdf({ invoice, overrides: { seller: { ...seller, logo } }, payload })).rejects.toThrow(
        'invoicePdf.seller.logo: a data: URL has to be a base64-encoded PNG or JPEG',
      )
    }
  })

  test('a file that is not a PNG or JPEG is refused without showing what is in it', async () => {
    const attempt = renderInvoicePdf({ invoice, overrides: { seller: { ...seller, logo: path.join(directory, 'not-an-image.txt') } }, payload })

    await expect(attempt).rejects.toThrow('is not a PNG or JPEG file')
    await expect(attempt).rejects.not.toThrow('SECRET-FILE-CONTENT')
  })

  test('the logo file of one render cannot be named by the document of another, nor by its own hooks', async () => {
    const image = { image: logoPath, width: 10 }
    const withLogo = await renderInvoicePdf({ invoice, overrides: { seller: { ...seller, logo: logoPath } }, payload })
    expect(withLogo.includes(Buffer.from('/Subtype /Image'))).toBe(true)

    // A later render that names the same path in a hook, without and with the logo configured.
    for (const sellerWith of [seller, { ...seller, logo: logoPath }]) {
      await expect(
        renderInvoicePdf({
          invoice,
          overrides: { hooks: { beforeRender: [({ sections }) => void sections.remarks?.stack.push(image)] }, seller: sellerWith },
          payload,
        }),
      ).rejects.toThrow()
    }
  })

  test('templates and hooks get the logo as a data URL', async () => {
    let seen: string | undefined
    await renderInvoicePdf({
      invoice,
      overrides: { hooks: { beforeRender: [({ view }) => void (seen = view.seller.logo)] }, seller: { ...seller, logo: logoPath } },
      payload,
    })

    expect(seen).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })
})

describe('locale and time zone', () => {
  test('a locale with digits of its own prints Latin digits with the default font, which has no others', async () => {
    const invoice = await createInvoice(shortInvoice)
    for (const locale of ['ar-EG', 'fa-IR']) {
      const { text } = await read(await renderInvoicePdf({ invoice, overrides: { locale }, payload }))
      // The subtotal of the short invoice, 490.99, in digits the font can print.
      expect(text.replace(/[^\d.,٫٬]/g, '')).toMatch(/490[.,٫]99/)
      expect(text).toMatch(/2026/)
    }
  })

  test('the dates are printed in invoicePdf.timeZone', async () => {
    const invoice = await createInvoice({ ...shortInvoice, dueDate: '2027-01-31', issuedAt: '2026-12-31T23:30:00.000Z' })
    const inZone = async (timeZone: string) => (await read(await renderInvoicePdf({ invoice, overrides: { timeZone }, payload }))).text

    expect(await inZone('UTC')).toContain('Invoice date Dec 31, 2026 Due date Jan 31, 2027')
    expect(await inZone('Europe/Amsterdam')).toContain('Invoice date Jan 1, 2027 Due date Jan 31, 2027')
    // A date sent without a time is stored as midnight UTC, which is the evening before in the Americas.
    expect(await inZone('America/New_York')).toContain('Invoice date Dec 31, 2026 Due date Jan 30, 2027')
  })

  test.each([
    [{ timeZone: 'Mars/Olympus' }, 'invoicePdf.timeZone: "Mars/Olympus" is not a time zone this runtime knows'],
    [{ locale: 'xx-invalid-locale-!!' }, 'invoicePdf.locale: "xx-invalid-locale-!!" is not a locale this runtime knows'],
    [{ limits: { lines: 0 } }, 'invoicePdf.limits.lines has to be a whole number of 1 or more'],
    [{ limits: { characters: '5' } }, 'invoicePdf.limits.characters has to be a whole number of 1 or more'],
  ])('Payload does not start with %j', async (option, message) => {
    await expect(start('pdf-invalid-option', option as InvoicePdfOption)).rejects.toThrow(message)
  })

  test('the same check applies to the overrides of one render', async () => {
    const invoice = await createInvoice(shortInvoice)

    await expect(renderInvoicePdf({ invoice, overrides: { timeZone: 'Mars/Olympus' }, payload })).rejects.toThrow('invoicePdf.timeZone: "Mars/Olympus"')
    await expect(renderInvoicePdf({ invoice, overrides: { locale: 'xx-invalid-locale-!!' }, payload })).rejects.toThrow('invoicePdf.locale')
  })
})

describe('the notes of one render', () => {
  test("overrides.notes is printed in place of the invoice's customerNotes", async () => {
    const invoice = await createInvoice({ ...shortInvoice, customerNotes: 'Delivery in week 2.' })
    const { text } = await read(await renderInvoicePdf({ invoice, overrides: { notes: 'Copy for your accountant.' }, payload }))

    expect(text).toContain('Copy for your accountant.')
    expect(text).not.toContain('Delivery in week 2.')
    expect(text).not.toContain('Please pay within 30 days')
  })

  test('an override that gives no text leaves the customerNotes', async () => {
    const invoice = await createInvoice({ ...shortInvoice, customerNotes: 'Delivery in week 2.' })
    const { text } = await read(await renderInvoicePdf({ invoice, overrides: { notes: () => null }, payload }))

    expect(text).toContain('Delivery in week 2.')
  })
})

describe('the examples in docs/invoice-pdf.md', () => {
  // dev/invoice-pdf-docs-examples.ts holds the page's examples and is compiled by
  // `pnpm typecheck` against the demo app's generated types. This test ties the two together:
  // an example that is changed on the page without the compiled copy fails here.
  //
  // Two examples name things that only a host has, which the demo app cannot compile. The
  // compiled copy has a stand-in for each, and these are the only differences allowed.
  const hostSpecific: [onThePage: string, compiled: string][] = [
    ["payload.findGlobal({ slug: 'company', req })", "findCompanyGlobal(payload, { slug: 'company', req })"],
    ["collection: 'deposits', // a collection of your own", "collection: 'payments', // stands in for a collection of your own"],
  ]

  test('every typescript example is, character for character, in the file that the type check compiles', async () => {
    const withoutWhiteSpace = (source: string) => source.replace(/\s+/g, '')
    const page = await readFile(path.resolve(import.meta.dirname, '../docs/invoice-pdf.md'), 'utf8')
    const compiledSource = await readFile(path.resolve(import.meta.dirname, 'invoice-pdf-docs-examples.ts'), 'utf8')
    const compiled = withoutWhiteSpace(compiledSource)
    const examples = [...page.matchAll(/```typescript\n([\s\S]*?)```/g)].map((match) => match[1]!)

    expect(examples.length).toBeGreaterThanOrEqual(13)
    for (const [onThePage] of hostSpecific) {
      expect(page).toContain(onThePage)
    }
    for (const example of examples) {
      const lines = example.split('\n')
      // The compiled file merges the imports of all examples at its top and names the entry
      // points by their source file, so an import line is checked name by name: the file has
      // to import that name from the file behind that entry point.
      for (const line of lines.filter((candidate) => candidate.startsWith('import '))) {
        const [, names, module] = /^import \{ (.+) \} from '(.+)'$/.exec(line)!
        const entryFile = { '@xtr-dev/payload-billing': '../src/index', '@xtr-dev/payload-billing/pdf': '../src/exports/pdf' }[module!]
        const imported = new RegExp(`import \\{ ([^}]+) \\} from '${entryFile}'`).exec(compiledSource)?.[1]?.split(', ') ?? []
        expect(imported, line).toEqual(expect.arrayContaining(names!.split(', ')))
      }
      const body = hostSpecific.reduce(
        (source, [onThePage, inTheCompiledFile]) => source.replace(onThePage, inTheCompiledFile),
        lines.filter((candidate) => !candidate.startsWith('import ')).join('\n'),
      )
      expect(compiled, body).toContain(withoutWhiteSpace(body))
    }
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

  test('is cut to 100 characters before .pdf', () => {
    const long = invoicePdfFilename({}, context('N'.repeat(3000)))
    expect(long).toBe(`invoice-${'N'.repeat(92)}.pdf`)
    // The cut leaves no dash at the end.
    expect(invoicePdfFilename({ filename: () => `${'a'.repeat(99)}/b` }, context('x'))).toBe(`${'a'.repeat(99)}.pdf`)
  })

  test('a filename option that returns something else than text gives the default name', () => {
    for (const result of [undefined, null, 42, {}]) {
      expect(invoicePdfFilename({ filename: (() => result) as never }, context('INV-2026-0042'))).toBe('invoice-INV-2026-0042.pdf')
    }
    // An invoice without a number, which is never rendered, still gets a name without "undefined".
    expect(invoicePdfFilename({}, context(undefined as never))).toBe('invoice.pdf')
  })
})
