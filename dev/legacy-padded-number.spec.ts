// Invoices whose stored number has white space around it. Versions up to 0.16.0 stored a
// number exactly as it was sent, so a number typed or pasted with a space, or imported from a
// file with its line ending, is stored that way. After the upgrade such an invoice must keep
// working: saved, paid and voided through the API. `trimInvoiceNumbers` removes the white
// space for all of them, except where the trimmed number is another invoice's.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { getPluginLogger, trimInvoiceNumbers } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { warnAboutPendingUpgradeSteps } from '../src/upgrade'
import { writeDocumentFields } from '../src/utils/sequence'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'legacy-padded-number' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'legacy-padded-number' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload.db.destroy?.()
})

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

const read = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>

/** An invoice whose stored number is `number`, written past the hooks, the way 0.16.0 left it. */
const storedWithNumber = async (number: string, status: 'draft' | 'open' = 'open'): Promise<Doc> => {
  const invoice = (await payload.create({ collection: 'invoices', data: { ...base, status } as never })) as unknown as Doc
  // Written as single fields, which also works on the oldest supported Payload, where the
  // database adapter's own update writes a whole row.
  await writeDocumentFields(payload, undefined, { id: invoice.id, collection: 'invoices', dates: { updatedAt: invoice.updatedAt }, texts: { number } })
  const stored = await read(invoice.id)
  expect(stored.number).toBe(number)
  return stored
}

let serial = 0
const legacyNumber = () => `LEGACY-${process.pid}-${(serial += 1)}`

describe('an invoice whose stored number has white space around it', () => {
  test.each([
    ['a trailing space', (number: string) => `${number} `],
    ['a leading space', (number: string) => ` ${number}`],
    ['a trailing line feed', (number: string) => `${number}\n`],
    ['a trailing no-break space', (number: string) => `${number}\u00a0`],
    ['a leading byte order mark', (number: string) => `\ufeff${number}`],
    ['a trailing vertical tab', (number: string) => `${number}\v`],
    ['a trailing form feed', (number: string) => `${number}\f`],
    ['a trailing ideographic space', (number: string) => `${number}\u3000`],
    ['a trailing line separator', (number: string) => `${number}\u2028`],
  ])('with %s: a note, the whole form, a status change and a payment all go through', async (_name, pad) => {
    const invoice = await storedWithNumber(pad(legacyNumber()))

    const noted = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: 'a note' })
    expect(noted.body.errors?.[0]?.message ?? '').toBe('')
    expect(noted.status).toBe(200)

    const { id: _id, createdAt: _createdAt, ...form } = noted.body.doc as Doc
    const saved = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...form, notes: 'the form saved back' })
    expect(saved.status).toBe(200)
    expect((await read(invoice.id)).number).toBe(invoice.number)

    const paid = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { status: 'paid' })
    expect(paid.status).toBe(200)
    const voided = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { status: 'void', updatedAt: paid.body.doc?.updatedAt })
    expect(voided.status).toBe(200)
    expect((await read(invoice.id)).status).toBe('void')
  })

  test('the form with the number trimmed by hand stores the trimmed number', async () => {
    const number = legacyNumber()
    const invoice = await storedWithNumber(`${number} `)

    const response = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { number })

    expect(response.status).toBe(200)
    expect((await read(invoice.id)).number).toBe(number)
  })

  test('another number is still refused', async () => {
    const invoice = await storedWithNumber(`${legacyNumber()} `)

    const response = await rest('PATCH', `/invoices/${invoice.id}`, { number: 'INV-2099-0001' })

    expect(response.status).toBe(400)
    expect(response.body.errors?.[0]?.message).toBe('The number of an invoice cannot be changed')
  })
})

describe('trimInvoiceNumbers', () => {
  // Starts from a database without such numbers, whatever the tests above left behind.
  beforeAll(async () => {
    await trimInvoiceNumbers.run(payload)
    expect(await trimInvoiceNumbers.check(payload)).toBe(0)
  })

  test('stores the numbers without the white space, counts what it changed, and finds nothing the second time', async () => {
    const [first, second, third] = [legacyNumber(), legacyNumber(), legacyNumber()]
    const trailing = await storedWithNumber(`${first} `)
    const leading = await storedWithNumber(` \t${second}`, 'draft')
    const lineEnding = await storedWithNumber(`${third}\r\n`)
    const untouched = await storedWithNumber(legacyNumber())

    expect(await trimInvoiceNumbers.check(payload)).toBe(3)
    expect(await trimInvoiceNumbers.run(payload)).toBe(3)

    expect([(await read(trailing.id)).number, (await read(leading.id)).number, (await read(lineEnding.id)).number]).toEqual([first, second, third])
    // Nothing but the number is written: no hook runs and `updatedAt` stays.
    expect((await read(trailing.id)).updatedAt).toBe(trailing.updatedAt)
    expect(await read(untouched.id)).toEqual(untouched)
    expect(await trimInvoiceNumbers.check(payload)).toBe(0)
    expect(await trimInvoiceNumbers.run(payload)).toBe(0)
  })

  test('removes every kind of white space that a saved number is trimmed of', async () => {
    // What a paste from a web page, a spreadsheet export or the first field of a CSV file
    // with a byte order mark adds to a number, next to the plain space and the line ending.
    const paddings = ['\u00a0', '\v', '\f', '\ufeff', '\u3000', '\u2028', '\u2029', '\u1680', '\u2003', '\u202f', '\u205f']
    const invoices: { id: number | string; number: string }[] = []
    for (const [index, padding] of paddings.entries()) {
      const number = legacyNumber()
      const stored = await storedWithNumber(index % 2 === 0 ? `${number}${padding}` : `${padding}${number}`)
      invoices.push({ id: stored.id, number })
    }

    expect(await trimInvoiceNumbers.check(payload)).toBe(paddings.length)
    expect(await trimInvoiceNumbers.run(payload)).toBe(paddings.length)

    for (const { id, number } of invoices) {
      expect((await read(id)).number).toBe(number)
    }
    expect(await trimInvoiceNumbers.check(payload)).toBe(0)
  })

  test('a number that another invoice has in its trimmed form is reported, not written', async () => {
    const number = legacyNumber()
    const holder = await storedWithNumber(number)
    const padded = await storedWithNumber(`${number} `)
    const free = legacyNumber()
    const other = await storedWithNumber(`${free} `)
    const warn = vi.spyOn(getPluginLogger(payload), 'warn').mockImplementation(() => undefined)
    try {
      expect(await trimInvoiceNumbers.run(payload)).toBe(1)

      expect((await read(padded.id)).number).toBe(`${number} `)
      expect((await read(holder.id)).number).toBe(number)
      expect((await read(other.id)).number).toBe(free)
      const reported = warn.mock.calls.map((call) => String(call[0])).join('\n')
      expect(reported).toContain(`Invoice ${String(padded.id)} keeps the number`)
      expect(reported).toContain(`invoice ${String(holder.id)}`)
      // It keeps being counted until one of the two has another number.
      expect(await trimInvoiceNumbers.check(payload)).toBe(1)

      // A start does not tell to run the step again for it: that changes nothing.
      warn.mockClear()
      await warnAboutPendingUpgradeSteps(payload)
      const atStart = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('trim-invoice-numbers')).join('\n')
      expect(atStart).toContain('running it again does not help')
      expect(atStart).toContain('give one of the two another number')
      expect(atStart).not.toContain('trimInvoiceNumbers.run(payload)')
    } finally {
      warn.mockRestore()
    }

    // Both invoices still work, and the pair is resolved by giving one of them another number.
    expect((await rest('PATCH', `/invoices/${padded.id}`, { notes: 'still saved' })).status).toBe(200)
    await payload.update({ id: padded.id, collection: 'invoices', data: { number: legacyNumber() } as never })
    expect(await trimInvoiceNumbers.check(payload)).toBe(0)
  })

  test('a start names the step while such numbers exist', async () => {
    const invoice = await storedWithNumber(`${legacyNumber()} `)
    const warn = vi.spyOn(getPluginLogger(payload), 'warn').mockImplementation(() => undefined)
    try {
      await warnAboutPendingUpgradeSteps(payload)
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain('trimInvoiceNumbers.run(payload)')
    } finally {
      warn.mockRestore()
    }
    expect(trimInvoiceNumbers).toMatchObject({ id: 'trim-invoice-numbers', safeWhileOldInstancesRun: true, sinceVersion: '0.17.0' })
    await trimInvoiceNumbers.run(payload)
    expect((await read(invoice.id)).number).not.toMatch(/\s$/)
  })
})
