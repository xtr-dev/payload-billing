// Invoice PDFs with texts that do not fit their place: a URL or key without a space in a line
// description, an invoice number of ninety characters, a tax label that is one long word, a
// company name of a hundred letters, text in a script that has no spaces, figures at the upper
// end of what the collection stores.
//
// Reading the text back from the PDF is not enough here. A word that is wider than its column
// used to push the columns to its right past the edge of the paper: the amounts were still in
// the file, and so in the extracted text, while the page showed `€77.7` for €77.77 or no amount
// at all. So every test in this file looks at where each piece of text was placed (pdf.js gives
// the position and the width of each one) and requires that nothing lies outside the page's
// margins and that no two pieces are printed over each other, besides comparing the printed
// figures, number and dates with the stored document.
import type { Payload } from 'payload'
import type { ContentTable } from 'pdfmake/interfaces'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { mkdir, writeFile } from 'fs/promises'
import path from 'path'
import { buildConfig, getPayload } from 'payload'
import { getDocumentProxy } from 'unpdf'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice } from '../src/plugin/types/index'

import { defineInvoicePdf, renderInvoicePdf } from '../src/exports/pdf'
import { billingPlugin } from '../src/plugin'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload

/** The page margin of the default template on the left and on the right, in points. */
const MARGIN = 40
/** Slack for rounding in the PDF's coordinates, in points. A clipped digit is some five points wide. */
const SLACK = 0.5

beforeAll(async () => {
  const config = await buildConfig({
    admin: { user: 'users' },
    collections: [{ slug: 'users', auth: true, fields: [] }],
    db: testDatabaseAdapter({ name: 'pdf-layout' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        invoicePdf: defineInvoicePdf({
          footer: 'Example Studio B.V. · Registration no. 12345678',
          notes: 'Please pay within 30 days and mention the invoice number.',
          seller: {
            address: ['Examplestreet 1', '1000 AA Amsterdam'],
            bank: { bic: 'BANKNL2A', iban: 'NL00 BANK 0000 0000 00' },
            name: 'Example Studio B.V.',
            taxId: 'NL000000000B01',
          },
        }),
        tax: { categories: { high: { label: 'VAT 21%', rate: 21 }, low: { label: 'VAT 9%', rate: 9 } } },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'pdf-layout' })
})

afterAll(async () => {
  await payload.db.destroy?.()
})

/** One piece of text as the PDF places it: its box on the page, in points from the left and from the bottom. */
interface Placed {
  baseline: number
  height: number
  left: number
  right: number
  text: string
}

/** The pieces of text of one page, and the page's size in points. */
interface PlacedPage {
  height: number
  items: Placed[]
  width: number
}

/**
 * What pdf.js gives as the text of a character the font has no glyph for (the default font has
 * no ideographs, and prints a placeholder box for each).
 */
const NO_GLYPH = /^\0+$/

/** Every piece of text of every page with its position, and the pages' sizes. */
const placedText = async (pdf: Buffer): Promise<PlacedPage[]> => {
  // drizzle-kit, which the SQL adapters load to push the schema in tests, adds an enumerable
  // `random` to `Array.prototype`, and pdf.js refuses to start when it finds one.
  if (Object.prototype.propertyIsEnumerable.call(Array.prototype, 'random')) {
    Object.defineProperty(Array.prototype, 'random', { enumerable: false })
  }
  const document = await getDocumentProxy(new Uint8Array(pdf))
  const pages: PlacedPage[] = []
  for (let number = 1; number <= document.numPages; number++) {
    const page = await document.getPage(number)
    const content = await page.getTextContent()
    const items = (content.items as { height: number; str: string; transform: number[]; width: number }[])
      // White space takes room but shows nothing, so it can neither be clipped nor cover anything.
      .filter((item) => item.str.trim() !== '')
      .map((item) => ({
        baseline: item.transform[5]!,
        height: item.height,
        left: item.transform[4]!,
        // pdf.js does not know the width of the placeholder box: it reports 8.2 points for a box
        // that is 4.5 wide in the file (poppler's `pdftotext -bbox` reads the 4.5). So for a
        // run of boxes only the place where it starts is taken as known.
        right: NO_GLYPH.test(item.str) ? item.transform[4]! : item.transform[4]! + item.width,
        text: item.str,
      }))
    pages.push({ height: page.view[3]!, items, width: page.view[2]! })
  }
  return pages
}

/**
 * A text without white space and without the characters the default font has no glyph for
 * (here: ideographs, which read back from the PDF as NUL characters). A text that was broken
 * over lines compares equal to the stored one in this form.
 */
const strip = (value: string) => value.replace(/[\s\0\uFFFD\u4e00-\u9fff]+/g, '')

/** The PDF's text in the form of {@link strip}. */
const squeezed = (pages: { items: Placed[] }[]) => strip(pages.flatMap((page) => page.items.map((item) => item.text)).join(''))

/**
 * Requires that every piece of text lies between the left and the right margin of its page, and
 * that no two pieces on one line of a page share any room: a column that was pushed aside prints
 * over its neighbour or past the margin, and a text that is wider than its cell prints over the
 * next cell.
 */
const expectEverythingInItsPlace = (pages: PlacedPage[]) => {
  pages.forEach((page, pageIndex) => {
    for (const item of page.items) {
      const where = `page ${pageIndex + 1}, "${item.text.slice(0, 40)}"`
      expect(item.left, `left edge of ${where}`).toBeGreaterThanOrEqual(MARGIN - SLACK)
      expect(item.right, `right edge of ${where}`).toBeLessThanOrEqual(page.width - MARGIN + SLACK)
      // Also the footer, however long, stays above the lower edge of the paper and below the upper one.
      expect(item.baseline, `baseline of ${where}`).toBeGreaterThanOrEqual(10)
      expect(item.baseline + item.height, `top of ${where}`).toBeLessThanOrEqual(page.height - 10)
    }
    // Runs of placeholder boxes are left out of this comparison: their width is not known (see
    // `placedText`), and pdf.js also widens the piece before such a run by a space of its own.
    const sorted = page.items.filter((item) => !NO_GLYPH.test(item.text)).sort((a, b) => a.left - b.left)
    sorted.forEach((item, index) => {
      for (const other of sorted.slice(index + 1)) {
        if (other.left >= item.right - SLACK) {
          break
        }
        // Two pieces are on one line when their baselines are closer than most of a letter's height.
        const onOneLine = Math.abs(item.baseline - other.baseline) < Math.min(item.height, other.height) * 0.8
        expect(onOneLine, `page ${pageIndex + 1}: "${item.text.slice(0, 40)}" and "${other.text.slice(0, 40)}" are printed over each other`).toBe(false)
      }
    })
  })
}

/** An amount in cents as the template prints it for EUR and the locale `en`, digit for digit also above 2^53 / 100. */
const euro = (cents: number) => {
  const digits = BigInt(Math.abs(cents)).toString().padStart(3, '0')
  const text = new Intl.NumberFormat('en', { currency: 'EUR', style: 'currency' }).format(`${digits.slice(0, -2)}.${digits.slice(-2)}` as never)
  return cents < 0 ? `-${text}` : text
}
const count = (value: number) => new Intl.NumberFormat('en').format(value)
const day = (value: null | string | undefined) =>
  new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value as string))

/**
 * Requires that the PDF shows the stored invoice: its number, its dates, every line's quantity,
 * unit price, tax label and amount in the order of the lines, and the totals. Each amount of a
 * line and of the totals must also end at the right margin, which is where its column is: a
 * figure that is in the file but in another place fails here.
 */
const expectFiguresOf = (invoice: Invoice, pages: PlacedPage[], labels: { subtotal: string; total: string } = { subtotal: 'Subtotal', total: 'Total' }) => {
  const text = squeezed(pages)
  expect(text).toContain(strip(invoice.number))
  expect(text).toContain(strip(`Invoice date ${day(invoice.issuedAt ?? invoice.createdAt)}`))
  if (invoice.dueDate) {
    expect(text).toContain(strip(`Due date ${day(invoice.dueDate)}`))
  }

  let from = 0
  const endsAtTheMargin = (figure: string) =>
    pages.some((page) => page.items.some((item) => strip(item.text) === strip(figure) && Math.abs(item.right - (page.width - MARGIN)) <= SLACK))
  invoice.items.forEach((item, index) => {
    const label = typeof item.taxRate === 'number' ? (item.taxLabel ?? `${count(item.taxRate)}%`) : ''
    const row = strip(`${count(item.quantity)}${euro(item.unitAmount)}${label}${euro(item.totalAmount!)}`)
    const at = text.indexOf(row, from)
    expect(at, `line ${index + 1}: "${row.slice(0, 80)}" after position ${from}`).toBeGreaterThanOrEqual(0)
    from = at + row.length
    expect(endsAtTheMargin(euro(item.totalAmount!)), `line ${index + 1}: its amount ${euro(item.totalAmount!)} ends at the right margin`).toBe(true)
  })

  expect(text).toContain(strip(`${labels.subtotal} ${euro(invoice.subtotal!)}`))
  expect(text).toContain(strip(`${labels.total} ${euro(invoice.amount!)}`))
  expect(endsAtTheMargin(euro(invoice.amount!)), `the total ${euro(invoice.amount!)} ends at the right margin`).toBe(true)
  for (const row of invoice.taxBreakdown ?? []) {
    expect(text).toContain(strip(`on ${euro(row.netAmount)} ${euro(row.taxAmount)}`))
  }
}

const keep = async (name: string, pdf: Buffer) => {
  if (process.env.PDF_EVIDENCE_DIR) {
    await mkdir(process.env.PDF_EVIDENCE_DIR, { recursive: true })
    await writeFile(path.join(process.env.PDF_EVIDENCE_DIR, `layout-${name}.pdf`), pdf)
  }
}

const customer = {
  billingAddress: { city: 'Paris', country: 'FR', line1: '12 Rue Exemple', postalCode: '75001' },
  currency: 'EUR',
  customerInfo: { company: 'Zoe SARL', email: 'zoe@example.com', name: 'Zoe Example', taxId: 'FR40303265045' },
  dueDate: '2027-01-13T12:00:00.000Z',
  issuedAt: '2026-12-14T12:00:00.000Z',
  status: 'open',
}
const ordinaryLines = [
  { description: 'Thing', quantity: 1, taxCategory: 'high', unitAmount: 7777 },
  { description: 'Other', quantity: 1, taxCategory: 'high', unitAmount: 100 },
]
const url = (length: number) => `https://example.com/downloads/${'x'.repeat(400)}`.slice(0, length)
const letters = (length: number) =>
  'Rindfleischetikettierungsueberwachungsaufgabenuebertragungsgesetzgesellschaftmitbeschraenkterhaftungundcompagnie'.repeat(4).slice(0, length)
/** Ideographs, which the default font has no glyphs for and which may be broken after any character. */
const ideographs = (length: number) => Array.from({ length }, (_, index) => String.fromCharCode(0x4e00 + (index % 5000))).join('')
const store = (data: Record<string, unknown>) => payload.create({ collection: 'invoices', data: { ...customer, ...data } as never }) as unknown as Promise<Invoice>

/** Stores the invoice, renders it and checks the positions and the figures. Returns the pages for further checks. */
const renderAndCheck = async (name: string, data: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
  const invoice = await store(data)
  const pdf = await renderInvoicePdf({ id: invoice.id, overrides, payload })
  await keep(name, pdf)
  const pages = await placedText(pdf)
  expectEverythingInItsPlace(pages)
  const labels = overrides.labels as { subtotal?: string; total?: string } | undefined
  expectFiguresOf(invoice, pages, { subtotal: labels?.subtotal ?? 'Subtotal', total: labels?.total ?? 'Total' })
  return { invoice, pages, text: squeezed(pages) }
}

describe('a text that is wider than its place is broken, and nothing leaves the page', () => {
  test.each([120, 150, 300])('a URL of %i characters in a line description', async (length) => {
    const description = `See ${url(length)}`
    const { text } = await renderAndCheck(`url-${length}`, { items: [{ ...ordinaryLines[0], description }, ordinaryLines[1]] })

    // The whole URL is printed, over as many lines as it needs.
    expect(text).toContain(url(length))
  })

  test('a key of 100 capital letters and a number of 80 digits in line descriptions', async () => {
    const key = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'.repeat(4).slice(0, 100)
    const digits = '1234567890'.repeat(8)
    const { text } = await renderAndCheck('key-and-digits', {
      items: [
        { ...ordinaryLines[0], description: `Licence ${key}` },
        { ...ordinaryLines[1], description: `Reference ${digits}` },
      ],
    })

    expect(text).toContain(key)
    expect(text).toContain(digits)
  })

  test('a word of 3,000 letters in a line description', async () => {
    const { pages, text } = await renderAndCheck('word-3000', { items: [{ ...ordinaryLines[0], description: 'a'.repeat(3000) }, ordinaryLines[1]] })

    expect(text).toContain('a'.repeat(3000))
    // Broken into lines of the column's width: none of them reaches past the columns to its right.
    const widest = Math.max(...pages.flatMap((page) => page.items.filter((item) => /^a+$/.test(item.text)).map((item) => item.right)))
    expect(widest).toBeLessThan(pages[0]!.width - MARGIN - 100)
  })

  test('an invoice number of 90 characters', async () => {
    const number = 'NUMBERMARK90'.padEnd(90, '-2026-AMSTERDAM')
    const { invoice, text } = await renderAndCheck('number-90', { items: ordinaryLines, number })

    expect(invoice.number).toBe(number)
    expect(text).toContain(number)
  })

  test('a tax label of 100 characters, as one word and as a sentence', async () => {
    const sentence = 'VAT reverse-charged to the customer under articles 44 and 196 of Council Directive 2006/112/EC on the common system'.slice(0, 100)
    const word = letters(100)
    const { text } = await renderAndCheck('tax-label-100', {
      items: [
        { description: 'A description of ordinary length for a product', quantity: 1, taxLabel: sentence, taxRate: 21, unitAmount: 7777 },
        { description: 'Another product', quantity: 2, taxLabel: word, taxRate: 9, unitAmount: 100 },
      ],
    })

    expect(text).toContain(word)
    expect(text).toContain(sentence.replace(/\s+/g, ''))
  })

  test('a company name of 100 letters, and a customer name and address lines without a space', async () => {
    const { text } = await renderAndCheck('customer-block', {
      billingAddress: {
        city: letters(60),
        country: 'FR',
        line1: 'Apartment-12B/Building-C/Industrial-Estate-North/Zone-4/Sector-17/Block-22/Unit-9/Floor-3/Wing-East/Wing-East/Wing-East'.slice(0, 120),
        line2: letters(120),
        postalCode: '75001',
      },
      customerInfo: { company: letters(100), email: 'zoe@example.com', name: letters(100).toUpperCase(), taxId: 'FR'.padEnd(100, '0123456789') },
      items: ordinaryLines,
    })

    expect(text).toContain(letters(100))
    expect(text).toContain(letters(100).toUpperCase())
    expect(text).toContain(letters(120))
  })

  test('text without spaces in a script the font lacks, in a description, a name and the notes', async () => {
    await renderAndCheck('ideographs', {
      customerInfo: { ...customer.customerInfo, company: ideographs(120) },
      customerNotes: ideographs(900),
      items: [{ ...ordinaryLines[0], description: ideographs(1500) }, ordinaryLines[1]],
    })
  })

  test('the largest figures the collection stores, next to a long tax label and a long word', async () => {
    // 800,000 × 9,999,999,999 cents is close to the largest amount an invoice may have (2^53 - 1).
    const { invoice } = await renderAndCheck('largest-figures', {
      items: [
        { description: `Licence ${'W'.repeat(60)}`, quantity: 800_000, taxLabel: 'Value added tax at the standard rate (Netherlands)', taxRate: 0, unitAmount: 9_999_999_999 },
        { description: 'Second line', quantity: 1_234_567, taxLabel: letters(40), taxRate: 0, unitAmount: 99_999_999 },
      ],
      number: 'INVOICE/2026/AMSTERDAM/DEPARTMENT-OF-LONG-NUMBERS/000000000000000000000000000000000000001',
    })

    expect(invoice.amount).toBe(800_000 * 9_999_999_999 + 1_234_567 * 99_999_999)
  })

  test('notes and a tax reason with a URL of 200 characters', async () => {
    const { text } = await renderAndCheck('notes-url', {
      customerNotes: `Pay at ${url(200)} before the due date`,
      items: [{ description: 'Export', quantity: 1, taxLabel: 'Exempt', taxRate: 0, taxReason: `Exempt, see ${url(180)}`, unitAmount: 5000 }],
    })

    expect(text).toContain(url(200))
    expect(text).toContain(url(180))
  })

  test('long words in what the host configures: seller, footer, status and column labels', async () => {
    const { text } = await renderAndCheck(
      'host-texts',
      { items: ordinaryLines },
      {
        footer: `${letters(200)} · ${url(150)}`,
        labels: { invoice: letters(60), number: letters(30), statuses: { open: letters(70) }, subtotal: letters(50), total: letters(45) },
        seller: {
          address: [letters(110), 'Examplestreet 1'],
          bank: { accountHolder: letters(130), iban: 'NL00BANK0000000000'.repeat(6) },
          email: `${letters(70)}@example.com`,
          name: letters(100).toUpperCase(),
          registrationNumber: '1234567890'.repeat(9),
          taxId: 'NL000000000B01',
          website: url(140),
        },
      },
    )

    expect(text).toContain(letters(100).toUpperCase())
    expect(text).toContain(letters(70))
    expect(text).toContain(url(150))
  })

  test('everything at once, on A4 and on Letter', async () => {
    const data = {
      billingAddress: { city: letters(50), country: 'FR', line1: url(110), postalCode: '75001' },
      customerInfo: { company: letters(100), email: 'zoe@example.com', name: ideographs(80), taxId: 'FR'.padEnd(60, '0123456789') },
      customerNotes: `Pay at ${url(200)}`,
      items: [
        { description: `See ${url(300)}`, quantity: 3, taxLabel: letters(100), taxRate: 21, unitAmount: 7777 },
        { description: ideographs(400), quantity: 120_000, taxLabel: 'VAT 9%', taxRate: 9, unitAmount: 999_999_999 },
        { description: '1234567890'.repeat(12), quantity: 1, taxCategory: 'high', unitAmount: 100 },
      ],
    }
    await renderAndCheck('everything-a4', { ...data, number: 'NUMBERMARK-A4'.padEnd(90, '-2026-AMSTERDAM') })
    const { pages } = await renderAndCheck('everything-letter', { ...data, number: 'NUMBERMARK-LETTER'.padEnd(90, '-2026-AMSTERDAM') }, { pageSize: 'LETTER' })

    expect(Math.round(pages[0]!.width)).toBe(612)
  })

  test('an ordinary invoice keeps its words whole', async () => {
    const description = 'Consultancy: architecture review of the billing flow, including a written report with findings and recommendations'
    const { pages } = await renderAndCheck('ordinary', { items: [{ ...ordinaryLines[0], description }, ordinaryLines[1]] })

    // Every piece of the description that was placed is made of whole words of it.
    const words = new Set(description.split(' '))
    const placed = pages[0]!.items.filter((item) => description.includes(item.text.trim()) && item.text.trim().length > 3)
    expect(placed.length).toBeGreaterThan(0)
    for (const item of placed) {
      for (const word of item.text.trim().split(/\s+/)) {
        expect(words.has(word), `"${word}" is a whole word of the description`).toBe(true)
      }
    }
  })
})

describe('a word that is too long to be worth printing is refused', () => {
  test('a word of 20,000 letters: 422, naming the limit', async () => {
    const invoice = await store({ items: [{ ...ordinaryLines[0], description: 'a'.repeat(20_000) }] })

    await expect(renderInvoicePdf({ id: invoice.id, payload })).rejects.toMatchObject({
      message: expect.stringMatching(/^This invoice cannot be rendered as a PDF: "items\.0\.description" .* invoicePdf\.limits\.wordsPerText allows\./) as unknown,
      status: 422,
    })
  })
})

describe('a document that still does not fit is refused, not printed with a column cut off', () => {
  test('a hook that adds a column wider than the page gets a 422', async () => {
    const invoice = await store({ items: ordinaryLines })
    const widen = defineInvoicePdf({
      hooks: {
        beforeRender: [
          ({ sections }) => {
            const table = (sections.lines as ContentTable).table
            ;(table.widths as string[]).push('auto')
            table.body.forEach((row) => row.push({ noWrap: true, text: 'W'.repeat(120) }))
          },
        ],
      },
    })

    await expect(renderInvoicePdf({ id: invoice.id, overrides: widen as never, payload })).rejects.toMatchObject({
      message: expect.stringMatching(/^This invoice cannot be rendered as a PDF: .*wider than the page/) as unknown,
      status: 422,
    })
  })

  test('random hostile invoices are either refused or printed with everything in its place', async () => {
    // A small linear congruential generator: the same invoices on every run.
    let seed = 20261214
    const random = (below: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * below)
    }
    const pieces = [
      () => 'W'.repeat(1 + random(90)),
      () => 'i'.repeat(1 + random(200)),
      () => url(40 + random(200)),
      () => letters(5 + random(100)),
      () => ideographs(1 + random(120)),
      () => '1234567890'.repeat(1 + random(8)),
      () => 'word',
      () => '@@@@@@@@@@'.repeat(1 + random(6)),
    ]
    const hostile = () => Array.from({ length: 1 + random(3) }, () => pieces[random(pieces.length)]!()).join(random(3) === 0 ? '' : ' ')
    const amounts = [1, 100, 7777, 99_999_999, 9_999_999_999]

    let rendered = 0
    for (let round = 0; round < 25; round++) {
      const invoice = await store({
        billingAddress: { city: hostile(), country: 'FR', line1: hostile(), postalCode: '75001' },
        customerInfo: { company: hostile(), email: 'zoe@example.com', name: hostile(), taxId: hostile() },
        customerNotes: hostile(),
        items: Array.from({ length: 1 + random(3) }, () => ({
          description: hostile(),
          quantity: [1, 3, 900, 200_000][random(4)]!,
          taxLabel: hostile(),
          taxRate: [0, 9, 21][random(3)]!,
          unitAmount: amounts[random(amounts.length)]!,
        })),
        number: random(2) === 0 ? `R${round}-${hostile()}`.replace(/\s+/g, '-') : `INV-2026-9${String(round).padStart(3, '0')}`,
      })
      const outcome = await renderInvoicePdf({ id: invoice.id, payload }).catch((error: { message: string; status?: number }) => error)
      if (Buffer.isBuffer(outcome)) {
        rendered++
        await keep(`random-${round}`, outcome)
        const pages = await placedText(outcome)
        expectEverythingInItsPlace(pages)
        expectFiguresOf(invoice, pages)
      } else {
        if (process.env.PDF_EVIDENCE_DIR) console.log('REFUSED', round, outcome.message)
        expect(outcome.status, outcome.message).toBe(422)
      }
    }
    // The refusal is the exception: nearly all of these are printed.
    expect(rendered).toBeGreaterThanOrEqual(20)
  })
})

describe('words joined by no-break spaces', () => {
  const joined = (count: number, joiner = '\u00A0') =>
    Array.from({ length: count }, (_, index) => ['alpha', 'bravo', 'delta', 'gamma', 'omega'][index % 5]).join(joiner)

  test('a customer name, company and address line of 14 such words (83 characters) are printed, not refused as wider than the page', async () => {
    const { text } = await renderAndCheck('nbsp-customer', {
      billingAddress: { city: 'Paris', country: 'FR', line1: joined(14), line2: joined(20, '\u202F'), postalCode: '75001' },
      customerInfo: { company: joined(14), email: 'zoe@example.com', name: joined(14, '\u2007'), taxId: 'FR40303265045' },
      items: ordinaryLines,
    })

    expect(text).toContain(strip(joined(14)))
  })

  test('names of up to 200 characters, a description of 40 such words and a tax label of 8', async () => {
    for (const length of [83, 95, 120, 200]) {
      const name = joined(40).slice(0, length)
      await renderAndCheck(`nbsp-name-${length}`, {
        customerInfo: { company: name, email: 'zoe@example.com', name },
        items: [
          { description: joined(40), quantity: 1, taxLabel: joined(8), taxRate: 21, unitAmount: 7777 },
          { description: 'Other', quantity: 2, taxLabel: 'VAT 9%', taxRate: 9, unitAmount: 100 },
        ],
      })
    }
  })

  test('a sentence pasted from a web page, with a no-break space between all its words, as company name and address line', async () => {
    const sentence = 'Stichting ter bevordering van de samenwerking tussen de gemeenten in het noorden van het land'.replace(/ /g, '\u00A0')

    const { text } = await renderAndCheck('nbsp-pasted', {
      billingAddress: { city: 'Paris', country: 'FR', line1: sentence, postalCode: '75001' },
      customerInfo: { company: sentence, email: 'zoe@example.com', name: 'Zoe Example' },
      items: ordinaryLines,
    })

    expect(text).toContain(strip(sentence))
  })

  test('notes, a tax reason, bank details and the footer made of such words stay between the margins', async () => {
    await renderAndCheck(
      'nbsp-remarks',
      {
        customerNotes: joined(120),
        items: [{ description: 'Export', quantity: 1, taxLabel: 'Exempt', taxRate: 0, taxReason: joined(90, '\u202F'), unitAmount: 5000 }],
      },
      { footer: joined(60), seller: { bank: { accountHolder: joined(40), iban: 'NL00 BANK 0000 0000 00' }, name: 'Example Studio B.V.' } },
    )
  })

  test('20,000 characters of them in the notes take about as long as the same words with ordinary spaces', async () => {
    const render = async (customerNotes: string) => {
      const invoice = await store({ customerNotes, items: ordinaryLines })
      const startedAt = performance.now()
      await renderInvoicePdf({ id: invoice.id, payload })
      return performance.now() - startedAt
    }
    await render('warm up')
    const ordinary = await render(joined(3334, ' ').slice(0, 20_000))
    const noBreak = await render(joined(3334).slice(0, 20_000))

    // As one piece of 20,000 characters this text took 4 to 9 seconds, forty times the ordinary one.
    expect(noBreak).toBeLessThan(ordinary * 5 + 500)
  })
})

describe('a text that pdfmake keeps together although it has spaces', () => {
  test('30 em dashes as postal code and 30 as city are two words, each within the customer block', async () => {
    await renderAndCheck('em-dashes', {
      billingAddress: { city: '—'.repeat(30), country: 'FR', line1: '12 Rue Exemple', postalCode: '—'.repeat(30) },
      items: ordinaryLines,
    })
  })

  test('a description of a letter, 19,990 spaces and a letter is refused by the word limit for one text', async () => {
    const invoice = await store({ items: [{ ...ordinaryLines[0], description: `a${' '.repeat(19_990)}b` }] })

    await expect(renderInvoicePdf({ id: invoice.id, payload })).rejects.toMatchObject({
      message: expect.stringMatching(/^This invoice cannot be rendered as a PDF: "items\.0\.description" is laid out in \d+ words/) as unknown,
      status: 422,
    })
  })
})

describe('an invoice whose widest words and largest figures do not fit next to each other', () => {
  test('a word of 30 capital W next to a tax label of 21 and figures of 19 digits is printed with the words broken', async () => {
    const { invoice } = await renderAndCheck('tight-wide-words', {
      items: [
        { description: 'W'.repeat(30), quantity: 100_000_000, taxLabel: 'W'.repeat(21), taxRate: 0, unitAmount: 90_000_000 },
        { description: `${'M'.repeat(30)} ${'W'.repeat(30)}`, quantity: 1, taxLabel: 'M'.repeat(24), taxRate: 0, unitAmount: 7_199_254_740_991 },
      ],
    })

    expect(invoice.amount).toBe(Number.MAX_SAFE_INTEGER)
  })

  test('totals of hundreds of billions of yen with several tax rows', async () => {
    const invoice = await store({
      currency: 'JPY',
      items: [
        { description: 'Thing', quantity: 3, taxLabel: 'Consumption tax 10%', taxRate: 10, unitAmount: 311_111_111_111 },
        { description: 'Other', quantity: 7, taxLabel: 'Reduced rate 8%', taxRate: 8, unitAmount: 123_456_789_012 },
      ],
    })
    const pdf = await renderInvoicePdf({ id: invoice.id, payload })
    await keep('tight-totals', pdf)
    const pages = await placedText(pdf)

    expectEverythingInItsPlace(pages)
    const yen = new Intl.NumberFormat('en', { currency: 'JPY', style: 'currency' })
    expect(squeezed(pages)).toContain(strip(`Total ${yen.format(invoice.amount!)}`))
  })

  test('a number of 24 wide letters next to a name of 30 leaves both on the page', async () => {
    await renderAndCheck('tight-number', {
      customerInfo: { company: 'W'.repeat(30), email: 'zoe@example.com', name: 'M'.repeat(30) },
      items: ordinaryLines,
      number: 'W'.repeat(24),
    })
  })

  test('what cannot fit however the words are broken is refused with the part of the invoice and its fields in the message', async () => {
    const invoice = await store({ items: ordinaryLines })

    // Column headings are printed on one line, so headings wider than the page leave no way to fit the lines.
    await expect(
      renderInvoicePdf({ id: invoice.id, overrides: { labels: { quantity: 'W'.repeat(40), unitPrice: 'W'.repeat(40) } }, payload }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /^This invoice cannot be rendered as a PDF: the lines of the invoice would be wider than the page.*"items\.\d+\.quantity".*"items\.\d+\.unitAmount".*"items\.\d+\.totalAmount"/,
      ) as unknown,
      status: 422,
    })
  })
})

describe('characters the default font has no glyph for', () => {
  /** The pieces pdf.js reads as NUL characters: glyphs the font does not have, which a viewer draws wider than they were measured. */
  const withoutGlyph = (pages: PlacedPage[]) => pages.flatMap((page) => page.items).filter((item) => item.text.includes('\0'))

  /** Renders the stored invoice and requires every piece of text in its place and every line's amount at the right margin. */
  const renderWithAmounts = async (name: string, data: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
    const invoice = await store(data)
    const pdf = await renderInvoicePdf({ id: invoice.id, overrides, payload })
    await keep(name, pdf)
    const pages = await placedText(pdf)
    expectEverythingInItsPlace(pages)
    for (const item of invoice.items) {
      const amount = euro(item.totalAmount!)
      expect(
        pages.some((page) => page.items.some((placed) => placed.text === amount && Math.abs(placed.right - (page.width - MARGIN)) <= SLACK)),
        `the amount ${amount} stands alone at the right margin`,
      ).toBe(true)
    }
    return { pages, text: pages.flatMap((page) => page.items.map((item) => item.text)).join('').replace(/\s+/g, '') }
  }

  test('a tax label, number and status in Japanese print a replacement character each, and nothing is printed over the amounts', async () => {
    const { pages, text } = await renderWithAmounts(
      'glyphs-japanese',
      {
        items: [
          { description: 'ウェブサイト制作', quantity: 1, taxLabel: '消費税 10%', taxRate: 10, unitAmount: 233_31 },
          { description: 'Hosting', quantity: 1, taxLabel: '軽減税率 8%', taxRate: 8, unitAmount: 42_42 },
        ],
        number: '請求書-2026-0001',
      },
      { labels: { statuses: { open: '未払い' } } },
    )

    expect(withoutGlyph(pages)).toEqual([])
    expect(text).toContain('\uFFFD\uFFFD\uFFFD10%')
    expect(text).toContain('\uFFFD\uFFFD\uFFFD-2026-0001')
  })

  test.each([
    ['emoji', `VAT ${'\u{1F600}'.repeat(10)}`],
    ['Hebrew', 'מע"מ 17%'],
    ['Arabic', 'ضريبة القيمة المضافة'],
    ['Thai', 'ภาษีมูลค่าเพิ่ม 7%'],
    ['symbols', '\u2713\u2714\u2605\u2606 21%'],
    ['24 ideographs', '消'.repeat(24)],
    ['control characters', 'VAT\u0001\u0002 21%'],
  ])('a tax label, a description and a note with %s', async (name, taxLabel) => {
    const { pages } = await renderWithAmounts(`glyphs-${name.replace(/\W+/g, '-')}`, {
      customerNotes: `Note ${taxLabel}`,
      items: [{ description: `Thing ${taxLabel}`, quantity: 1, taxLabel, taxRate: 21, unitAmount: 233_31 }],
    })

    expect(withoutGlyph(pages)).toEqual([])
  })
})

describe('a footer that cannot fit at the foot of a page', () => {
  test('is refused with a 422 that names the option, not with an error of the renderer', async () => {
    const invoice = await store({ items: ordinaryLines })

    await expect(renderInvoicePdf({ id: invoice.id, overrides: { footer: 'footer text '.repeat(1666) }, payload })).rejects.toMatchObject({
      message: expect.stringMatching(/^This invoice cannot be rendered as a PDF: the text of the footer option /) as unknown,
      status: 422,
    })
  })

  test('a footer of 30 lines is printed whole, above the edge of the paper', async () => {
    await renderAndCheck('footer-30-lines', { items: ordinaryLines }, { footer: Array.from({ length: 30 }, (_, index) => `Footer line ${index + 1}`).join('\n') })
  })
})
