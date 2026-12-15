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
import { paddedNumberReading } from '../src/utils/paddedNumbers'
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
})
