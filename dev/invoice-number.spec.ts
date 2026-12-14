// The timestamp numbers of `invoiceNumbers: 'timestamp'` (the only numbers before consecutive
// numbering became the default), and what holds for the `number` field whatever the numbering.
// dev/invoice-number-series.spec.ts covers the numbers drawn from a counter.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, configToJSONSchema, getPayload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { assertIssuableDate, generateInvoiceNumber, resolveInvoiceNumbering } from '../src/utils/invoiceNumber'
import { testEmailAdapter } from './helpers/testEmailAdapter'

vi.mock('../src/utils/invoiceNumber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/invoiceNumber')>()

  return {
    ...actual,
    generateInvoiceNumber: vi.fn(actual.generateInvoiceNumber),
  }
})

let payload: Payload

afterAll(async () => {
  await payload.db.destroy?.()
})

beforeAll(async () => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: 'timestamp-numbers' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ invoiceNumbers: 'timestamp' })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'timestamp-numbers' })
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe("Invoice number generation with invoiceNumbers: 'timestamp'", () => {
  test('auto-generates a number in the INV-<unix-ms-timestamp>-<three digits> form when none is provided', async () => {
    const before = Date.now()

    // number, status and currency are omitted on purpose: this test asserts that the
    // beforeValidate hook fills `number` in. The cast is for status and currency, which the
    // generated `Invoice` type still marks required.
    const invoice = await payload.create({
      collection: 'invoices',
      data: {
        customerInfo: {
          name: 'Jane Doe',
          email: 'jane@example.com',
        },
        billingAddress: {
          line1: '1 Example Street',
          city: 'Example City',
          postalCode: '1234AB',
          country: 'NL',
        },
        items: [
          {
            description: 'Test item',
            quantity: 1,
            unitAmount: 1000,
          },
        ],
      } as any,
    })

    const after = Date.now()

    expect(generateInvoiceNumber).toHaveBeenCalledTimes(1)
    expect(invoice.number).toBe(vi.mocked(generateInvoiceNumber).mock.results[0]?.value)
    expect(invoice.number).toMatch(/^INV-\d+-\d{3}$/)

    const timestamp = Number(invoice.number!.split('-')[1])
    expect(timestamp).toBeGreaterThanOrEqual(before)
    expect(timestamp).toBeLessThanOrEqual(after)
  })

  const invoiceData = {
    customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
    billingAddress: {
      line1: '1 Example Street',
      city: 'Example City',
      postalCode: '1234AB',
      country: 'NL',
    },
    items: [{ description: 'Test item', quantity: 1, unitAmount: 1000 }],
  }

  test('keeps number out of the required fields of the generated Invoice type', () => {
    const schema = configToJSONSchema(payload.config)
    const invoiceSchema = schema.definitions?.invoices as { required?: string[] } | undefined

    expect(invoiceSchema).toBeDefined()
    expect(invoiceSchema?.required ?? []).not.toContain('number')
  })

  test('keeps the generated number when an update leaves it out', async () => {
    const invoice = await payload.create({ collection: 'invoices', data: invoiceData as any })

    const updated = await payload.update({
      collection: 'invoices',
      id: invoice.id,
      data: { notes: 'updated' } as any,
    })

    expect(updated.number).toBe(invoice.number)
  })

  test('generates a number when create passes a blank one', async () => {
    const invoice = await payload.create({ collection: 'invoices', data: { ...invoiceData, number: '  ' } as any })

    expect(invoice.number).toMatch(/^INV-\d+-\d{3}$/)
  })

  test('rejects an update that clears the number', async () => {
    const invoice = await payload.create({ collection: 'invoices', data: invoiceData as any })

    await expect(
      payload.update({ collection: 'invoices', id: invoice.id, data: { number: '' } as any }),
    ).rejects.toThrow()
  })

  test('gives invoices created at the same moment different numbers', async () => {
    // One process creates these faster than the clock ticks, so with a number made of the
    // millisecond alone several of them shared a number and all but one failed on the unique
    // index.
    const invoices = await Promise.all(
      Array.from({ length: 25 }, () => payload.create({ collection: 'invoices', data: invoiceData as any })),
    )

    expect(new Set(invoices.map((invoice) => invoice.number)).size).toBe(25)
  })

  test('draws another number when a stored invoice already has the generated one', async () => {
    const taken = await payload.create({ collection: 'invoices', data: invoiceData as any })
    // What another server that drew the same number a moment earlier looks like from here.
    vi.mocked(generateInvoiceNumber).mockReturnValueOnce(taken.number!)

    const invoice = await payload.create({ collection: 'invoices', data: invoiceData as any })

    expect(invoice.number).not.toBe(taken.number)
    expect(invoice.number).toMatch(/^INV-\d+-\d{3}$/)
  })

  test('leaves a number the caller passed alone, also when it is in use', async () => {
    const taken = await payload.create({ collection: 'invoices', data: invoiceData as any })

    await expect(
      payload.create({ collection: 'invoices', data: { ...invoiceData, number: taken.number } as any }),
    ).rejects.toThrow()
    expect(generateInvoiceNumber).toHaveBeenCalledTimes(1)
  })
})

describe('generateInvoiceNumber', () => {
  test('never repeats a number within one millisecond', () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    try {
      // A thousand numbers exist per millisecond; asking for all of them leaves no room for a
      // repeat to go unnoticed.
      const numbers = Array.from({ length: 1000 }, () => generateInvoiceNumber())

      expect(new Set(numbers).size).toBe(1000)
      expect(numbers.every((number) => /^INV-1800000000000-\d{3}$/.test(number))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the date of issue a caller of the API may choose, around New Year', () => {
  const numbering = resolveInvoiceNumbering({})!
  // Six in the morning of 1 January 2027 in UTC, the configured time zone.
  const now = new Date('2027-01-01T06:00:00.000Z')
  const check = (date: string, options = numbering) => () => assertIssuableDate(new Date(date), options, now)

  test('accepts "today" of a user who is still in the old year: a moment of the last 24 hours', () => {
    // Noon of 31 December in Honolulu, which is where the admin panel's date field puts "today".
    expect(check('2026-12-31T22:00:00.000Z')).not.toThrow()
    expect(check('2026-12-31T06:00:01.000Z')).not.toThrow()
  })

  test('refuses an older date of last year, and every date of a year that has not begun', () => {
    expect(check('2026-12-31T05:59:59.000Z')).toThrow('must be in the current year (2027)')
    expect(check('2026-06-15T12:00:00.000Z')).toThrow('must be in the current year (2027)')
    // New Year's Eve, a user east of the configured time zone: next year is not opened early.
    const eve = new Date('2026-12-31T20:00:00.000Z')
    expect(() => assertIssuableDate(new Date('2027-01-01T00:30:00.000Z'), numbering, eve)).toThrow(
      'must be in the current year (2026)',
    )
    expect(check('2027-01-02T06:00:01.000Z')).toThrow('cannot be later than today')
  })

  test('reads the year in the configured time zone', () => {
    const amsterdam = resolveInvoiceNumbering({ timeZone: 'Europe/Amsterdam' })!
    // 23:30 UTC on 31 December is 2027 in Amsterdam, and it is at that moment.
    const beforeMidnightUtc = new Date('2026-12-31T23:30:00.000Z')
    expect(() => assertIssuableDate(new Date('2026-12-31T23:20:00.000Z'), amsterdam, beforeMidnightUtc)).not.toThrow()
    expect(() => assertIssuableDate(new Date('2026-12-31T23:20:00.000Z'), numbering, beforeMidnightUtc)).not.toThrow()
    expect(() => assertIssuableDate(new Date('2026-06-01T00:00:00.000Z'), amsterdam, beforeMidnightUtc)).toThrow(
      'must be in the current year (2027)',
    )
  })
})
