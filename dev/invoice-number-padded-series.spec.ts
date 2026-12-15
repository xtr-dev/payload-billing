// The series never hands out a number that an invoice already shows. Versions up to 0.16.0
// stored a number exactly as it was sent, so an invoice from then can hold `" PAD-4"` or
// `"PAD-5\n"`. To the database and its unique index those are other values than `PAD-4` and
// `PAD-5`; on paper they are the same numbers. The series therefore compares numbers without
// the white space around them, whether or not the upgrade step `trimInvoiceNumbers` has run.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { trimInvoiceNumbers } from '../src/index'
import { writeDocumentFields } from '../src/utils/sequence'
import { billingPlugin } from '../src/plugin'
import { paddedInvoiceNumbers, paddedNumberReading, withoutPadding } from '../src/utils/paddedNumbers'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload

beforeAll(async () => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: 'invoice-number-padded-series' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ invoiceNumbers: { format: ({ sequence }) => `PAD-${sequence}`, reset: 'never' } })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'invoice-number-padded-series' })
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

const read = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>

/**
 * An invoice whose stored number is `number`, white space included, the way 0.16.0 left it.
 * It is created with a number of its own choosing, which draws nothing from the series, and
 * the padded number is then written past the hooks.
 */
const storedWithNumber = async (number: string): Promise<Doc> => {
  const invoice = (await payload.create({ collection: 'invoices', data: { ...base, number: `HOLDER-${number.trim()}`, status: 'open' } as never })) as unknown as Doc
  await writeDocumentFields(payload, undefined, { id: invoice.id, collection: 'invoices', texts: { number } })
  expect((await read(invoice.id)).number).toBe(number)
  return invoice
}

const nextNumber = async () => ((await payload.create({ collection: 'invoices', data: { ...base, status: 'open' } as never })) as unknown as Doc).number as string

const allNumbers = async () =>
  ((await payload.find({ collection: 'invoices', depth: 0, limit: 1000, pagination: false })).docs as unknown as Doc[]).map((invoice) => String(invoice.number))

describe('numbers that 0.16.0 stored with white space around them', () => {
  test('are stepped over by the series, before and after the upgrade step has run', async () => {
    // In place before the series hands out its first number, as after an upgrade.
    await storedWithNumber(' PAD-2')
    await storedWithNumber('PAD-3\n')
    await storedWithNumber('PAD-4 ')
    await storedWithNumber('PAD-6\r\n')
    await storedWithNumber('\tPAD-9')
    await storedWithNumber('PAD-10')

    const drawn = [await nextNumber(), await nextNumber(), await nextNumber(), await nextNumber()]

    expect(drawn).toEqual(['PAD-1', 'PAD-5', 'PAD-7', 'PAD-8'])

    // No two invoices print the same number.
    const printed = (await allNumbers()).map((number) => number.trim())
    expect(new Set(printed).size).toBe(printed.length)

    // The step trims what is there; the series goes on after the numbers that are in use.
    expect(await trimInvoiceNumbers.run(payload)).toBe(5)
    expect(await nextNumber()).toBe('PAD-11')
    const afterwards = await allNumbers()
    expect(new Set(afterwards).size).toBe(afterwards.length)
    expect(afterwards.filter((number) => number !== number.trim())).toEqual([])
  })

  // Such a number can still arrive while this version runs: an instance of 0.16.0 that has
  // not been stopped yet stores it. The padded numbers are read again after a while, so the
  // series sees it then.
  test('one that is stored while the server runs is stepped over once the padded numbers are read again', async () => {
    const before = await nextNumber()
    const sequence = Number(before.replace('PAD-', ''))
    await storedWithNumber(`PAD-${sequence + 1} `)
    const maxAgeMs = paddedNumberReading.maxAgeMs
    paddedNumberReading.maxAgeMs = 0
    try {
      expect(await nextNumber()).toBe(`PAD-${sequence + 2}`)
    } finally {
      paddedNumberReading.maxAgeMs = maxAgeMs
    }
  })

  // What counts as white space around a number is what JavaScript's `trim()` removes, because
  // that is what the plugin does to a number it stores. A number padded with a no-break space
  // (pasted from a web page or a spreadsheet) or a byte order mark (the first field of a CSV
  // file) is the same number on paper as one padded with a plain space.
  const TRIMMED_BY_JAVASCRIPT = [
    0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
    0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  ].map((codePoint) => String.fromCodePoint(codePoint))
  const codePointOf = (character: string) => `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`

  test('the list of white space above is exactly what trim() removes, and so is what the plugin removes', () => {
    const listedOtherwise: string[] = []
    const trimmedOtherwise: string[] = []
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      // Half of a surrogate pair is no character on its own.
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
        continue
      }
      const character = String.fromCodePoint(codePoint)
      const padded = `${character}PAD-1${character}`
      if ((padded.trim() === 'PAD-1') !== TRIMMED_BY_JAVASCRIPT.includes(character)) {
        listedOtherwise.push(codePointOf(character))
      }
      if (withoutPadding(padded) !== padded.trim()) {
        trimmedOtherwise.push(codePointOf(character))
      }
    }
    expect(listedOtherwise).toEqual([])
    expect(trimmedOtherwise).toEqual([])
  })

  test('every kind of white space that trim() removes counts, in front of a number and behind it', async () => {
    const maxAgeMs = paddedNumberReading.maxAgeMs
    paddedNumberReading.maxAgeMs = 0
    try {
      // Starts without padded numbers, whatever the tests above left behind.
      await trimInvoiceNumbers.run(payload)
      const sequence = Number((await nextNumber()).replace('PAD-', ''))
      // Every second number is taken, so each draw has to step over one of them.
      const stored: { character: string; number: string; sequence: number }[] = []
      for (const [index, character] of [...TRIMMED_BY_JAVASCRIPT, ...TRIMMED_BY_JAVASCRIPT].entries()) {
        const taken = sequence + 1 + index * 2
        const number = index < TRIMMED_BY_JAVASCRIPT.length ? `PAD-${taken}${character}` : `${character}PAD-${taken}`
        await storedWithNumber(number)
        stored.push({ character, number, sequence: taken })
      }

      const found = (await paddedInvoiceNumbers(payload, 'invoices')).map(({ number }) => number)
      for (const { character, number } of stored) {
        expect(found.includes(number), `${codePointOf(character)} in ${JSON.stringify(number)} is found as padding`).toBe(true)
      }

      for (const { character, sequence: taken } of stored) {
        expect(await nextNumber(), `after the number padded with ${codePointOf(character)}`).toBe(`PAD-${taken + 1}`)
      }
      const printed = (await allNumbers()).map((number) => number.trim())
      expect(new Set(printed).size).toBe(printed.length)

      expect(await trimInvoiceNumbers.run(payload)).toBe(stored.length)
      expect(await trimInvoiceNumbers.check(payload)).toBe(0)
      const afterwards = await allNumbers()
      expect(afterwards.filter((number) => number !== number.trim())).toEqual([])
      expect(new Set(afterwards).size).toBe(afterwards.length)
    } finally {
      paddedNumberReading.maxAgeMs = maxAgeMs
    }
  })

  // Characters that look like white space and that trim() leaves in place are part of the
  // number: the plugin stores them when a number is sent with them, so two such numbers are
  // two numbers.
  test('a character that trim() keeps is part of the number', async () => {
    for (const character of ['​', '\u0085', '᠎']) {
      const invoice = await storedWithNumber(`KEPT-${codePointOf(character)}${character}`)
      const found = (await paddedInvoiceNumbers(payload, 'invoices')).map(({ id }) => String(id))
      expect(found.includes(String(invoice.id)), codePointOf(character)).toBe(false)
    }
    expect(await trimInvoiceNumbers.check(payload)).toBe(0)
  })
})
