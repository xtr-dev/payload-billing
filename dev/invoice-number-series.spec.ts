// Invoice numbers drawn from a counter: consecutive under concurrency and across Payload
// instances, given back when a create fails (on a database with transactions), and every
// option of `invoiceNumbers`.
//
// Every describe block starts Payload instances on a database of their own, because a series
// counts per database and the tests assert exact numbers.
import type { CollectionConfig, Payload } from 'payload'

import { expectTransactions, testAdapterName, testDatabaseAdapter, testUsesTransactions } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'

import { billingPlugin } from '../src/plugin'
import { resolveInvoiceNumbering, yearInTimeZone } from '../src/utils/invoiceNumber'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

interface StartArgs {
  /** Names the database. Two instances with the same name share it, like two servers of one site. */
  database: string
  invoiceNumbers?: BillingPluginConfig['invoiceNumbers']
  /** Tells instances on one database apart in Payload's instance cache. */
  instance?: string
  /** `true` gives SQLite transactions too; not set leaves every adapter at its default. */
  transactions?: boolean
}

/**
 * A host hook that fails the create after the invoice and its number were written, which is
 * what a failing email or a broken host hook looks like to the plugin.
 */
const failOnRequest = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  hooks: {
    ...collection.hooks,
    afterChange: [
      ...(collection.hooks?.afterChange ?? []),
      ({ doc }) => {
        if (doc.notes === 'fail') {
          throw new Error('host hook failed')
        }
      },
    ],
  },
})

const start = async ({ database, instance = 'a', invoiceNumbers, transactions }: StartArgs): Promise<Payload> => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: database, ...(transactions === undefined ? {} : { transactions }) }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: { invoices: { extend: failOnRequest } }, invoiceNumbers })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: `${database}-${instance}` })
  instances.push(payload)
  return payload
}

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Test item', quantity: 1, unitAmount: 1000 }],
}

const create = (payload: Payload, data: Record<string, unknown> = {}) =>
  payload.create({ collection: 'invoices', data: { ...invoiceData, ...data } as never }) as unknown as Promise<{
    id: number | string
    issuedAt?: null | string
    number: string
    status: string
  }>

/** The sequence at the end of a default number (`INV-2026-0007` gives 7). */
const sequenceOf = (number: string) => Number(number.split('-').pop())

const counters = async (payload: Payload) => {
  const { docs } = await payload.find({ collection: 'billing-sequences' as never, limit: 100, pagination: false })
  return Object.fromEntries(
    (docs as unknown as { key: string; value: number }[])
      .map((doc) => [doc.key, doc.value]),
  )
}

const year = new Date().getUTCFullYear()
const usesTransactions = testUsesTransactions()
// A number goes back to the series with a failed create only where the counter is part of the
// request's transaction: on SQL. On MongoDB the counter is written outside of transactions.
const givesNumbersBack = usesTransactions && testAdapterName() !== 'mongodb'

describe('consecutive invoice numbers (default options)', () => {
  let payload: Payload
  let second: Payload

  test('starts both instances on one database', async () => {
    payload = await start({ database: 'series-default' })
    second = await start({ database: 'series-default', instance: 'b' })
    // Fails when the database silently runs without the transactions this run expects.
    await expectTransactions(payload)
  })

  test('numbers invoices INV-<year>-0001, 0002, 0003 and sets the date of issue', async () => {
    const before = Date.now()
    const first = await create(payload)
    const next = await create(payload)
    const third = await create(second)

    expect([first.number, next.number, third.number]).toEqual([`INV-${year}-0001`, `INV-${year}-0002`, `INV-${year}-0003`])
    expect(new Date(first.issuedAt!).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 3 })
  })

  test('gives 24 invoices created at once on two instances 24 consecutive numbers', async () => {
    const invoices = await Promise.all(
      Array.from({ length: 24 }, (_, index) => create(index % 2 === 0 ? payload : second)),
    )

    const sequences = invoices.map((invoice) => sequenceOf(invoice.number)).sort((a, b) => a - b)
    expect(sequences).toEqual(Array.from({ length: 24 }, (_, index) => index + 4))
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 27 })
  })

  test('accepts an explicit number without moving the counter', async () => {
    const explicit = await create(payload, { number: 'CUSTOM-1' })
    const next = await create(payload)

    expect(explicit.number).toBe('CUSTOM-1')
    expect(next.number).toBe(`INV-${year}-0028`)
  })

  test('refuses an explicit number that is in use, and the counter stays where it was', async () => {
    await expect(create(payload, { number: 'CUSTOM-1' })).rejects.toThrow()
    expect((await create(payload)).number).toBe(`INV-${year}-0029`)
  })

  test('steps over a number of the series that an explicit invoice took', async () => {
    // Two explicit invoices sit on the next two numbers of the series.
    await create(payload, { number: `INV-${year}-0030` })
    await create(payload, { number: `INV-${year}-0031` })

    expect((await create(payload)).number).toBe(`INV-${year}-0032`)
    expect((await create(payload)).number).toBe(`INV-${year}-0033`)
  })

  // On SQL with transactions the counter is rolled back with the invoice. Elsewhere (SQLite by
  // default, MongoDB always) the counter's statement has committed on its own by the time the
  // create fails, and the number is used up.
  test(
    givesNumbersBack
      ? 'gives the number back when the create fails'
      : 'uses the number up when the create fails, on SQLite without transactions and on MongoDB',
    async () => {
      await expect(create(payload, { notes: 'fail' })).rejects.toThrow('host hook failed')
      await expect(create(second, { notes: 'fail' })).rejects.toThrow('host hook failed')

      const next = await create(payload)
      expect(next.number).toBe(givesNumbersBack ? `INV-${year}-0034` : `INV-${year}-0036`)
    },
  )

  test.runIf(givesNumbersBack)('leaves no gap when failing and succeeding creates run at once', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        create(index % 2 === 0 ? payload : second, index % 4 === 0 ? { notes: 'fail' } : {}),
      ),
    )
    const stored = results.flatMap((result) => (result.status === 'fulfilled' ? [sequenceOf(result.value.number)] : []))

    expect(stored).toHaveLength(15)
    expect(stored.sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, index) => index + 35))
  })

  test.runIf(testAdapterName() === 'mongodb')(
    'MongoDB: failing and succeeding creates at once all get different numbers, and each failure leaves one gap',
    async () => {
      const before = (await counters(payload))[`invoice:${year}`]!
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, index) =>
          create(index % 2 === 0 ? payload : second, index % 4 === 0 ? { notes: 'fail' } : {}),
        ),
      )
      const stored = results.flatMap((result) => (result.status === 'fulfilled' ? [sequenceOf(result.value.number)] : []))
      // The five failures are the host hook's, not refusals of the series.
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(String(result.reason)).toContain('host hook failed')
        }
      }

      expect(stored).toHaveLength(15)
      expect(new Set(stored).size).toBe(15)
      expect(Math.min(...stored)).toBeGreaterThan(before)
      // 20 draws for 15 invoices: the counter moved by 20.
      expect((await counters(payload))[`invoice:${year}`]).toBe(before + 20)
    },
  )

  test('steps over 60 numbers in a row that explicit invoices took, and keeps the steps', async () => {
    const last = (await counters(payload))[`invoice:${year}`]!
    for (let offset = 1; offset <= 60; offset += 1) {
      await create(payload, { number: `INV-${year}-${String(last + offset).padStart(4, '0')}` })
    }

    expect(sequenceOf((await create(payload)).number)).toBe(last + 61)
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: last + 61 })
    expect(sequenceOf((await create(second)).number)).toBe(last + 62)
  })
})

describe('the year of the series', () => {
  test('is the year of the date of issue in the configured time zone', async () => {
    const amsterdam = await start({ database: 'series-amsterdam', invoiceNumbers: { timeZone: 'Europe/Amsterdam' } })
    const utc = await start({ database: 'series-utc' })
    // Half past midnight on 1 January 2027 in Amsterdam, still 31 December 2026 in UTC.
    const issuedAt = '2026-12-31T23:30:00.000Z'

    expect((await create(amsterdam, { issuedAt })).number).toBe('INV-2027-0001')
    expect((await create(utc, { issuedAt })).number).toBe('INV-2026-0001')

    // An invoice dated in another year draws from that year's series, which counts on its own.
    expect((await create(utc, { issuedAt: '2025-06-01T12:00:00.000Z' })).number).toBe('INV-2025-0001')
    expect((await create(utc, { issuedAt })).number).toBe('INV-2026-0002')
    expect(await counters(utc)).toEqual({ 'invoice:2025': 1, 'invoice:2026': 2 })
  })

  test('yearInTimeZone reads the year where the invoice is issued', () => {
    const newYearsEve = new Date('2026-12-31T23:30:00.000Z')
    expect(yearInTimeZone(newYearsEve, 'UTC')).toBe(2026)
    expect(yearInTimeZone(newYearsEve, 'Europe/Amsterdam')).toBe(2027)
    expect(yearInTimeZone(new Date('2027-01-01T04:00:00.000Z'), 'America/New_York')).toBe(2026)
  })

  test('refuses a time zone the runtime does not know when the plugin is configured', () => {
    expect(() => resolveInvoiceNumbering({ timeZone: 'Europe/Amstelveen' })).toThrow(/invoiceNumbers\.timeZone/)
  })
})

describe('invoiceNumbers options', () => {
  test('startAt as a number starts every series there', async () => {
    const payload = await start({ database: 'series-start', invoiceNumbers: { startAt: 358 } })

    expect((await create(payload)).number).toBe(`INV-${year}-0358`)
    expect((await create(payload)).number).toBe(`INV-${year}-0359`)
  })

  test('startAt as a function can continue one year and start the next at 1', async () => {
    const payload = await start({
      database: 'series-start-fn',
      invoiceNumbers: { startAt: ({ year: seriesYear }) => (seriesYear === 2026 ? 358 : 1) },
    })

    expect((await create(payload, { issuedAt: '2026-03-01T12:00:00.000Z' })).number).toBe('INV-2026-0358')
    expect((await create(payload, { issuedAt: '2027-03-01T12:00:00.000Z' })).number).toBe('INV-2027-0001')
  })

  test('format, series and reset: one never-ending series per brand', async () => {
    const payload = await start({
      database: 'series-format',
      invoiceNumbers: {
        format: ({ invoice, sequence, series }) =>
          `${series.toUpperCase()}/${String(sequence).padStart(6, '0')}/${invoice.customerInfo?.name === 'Jane Doe' ? 'JD' : '??'}`,
        reset: 'never',
        series: ({ invoice }) => (invoice.notes === 'credit' ? 'cn' : 'inv'),
      },
    })

    expect((await create(payload)).number).toBe('INV/000001/JD')
    expect((await create(payload, { notes: 'credit' })).number).toBe('CN/000001/JD')
    expect((await create(payload, { issuedAt: '2031-01-01T12:00:00.000Z' })).number).toBe('INV/000002/JD')
    expect(await counters(payload)).toEqual({ cn: 1, inv: 2 })
  })

  test('the default format without a yearly reset has no year', async () => {
    const payload = await start({ database: 'series-never', invoiceNumbers: { reset: 'never' } })

    expect((await create(payload)).number).toBe('INV-0001')
  })

  test('a format that ignores the sequence is reported instead of tried forever', async () => {
    const payload = await start({ database: 'series-constant', invoiceNumbers: { format: () => 'SAME' } })

    await create(payload)
    await expect(create(payload)).rejects.toThrow(/must contain the sequence/)
  })

  test("'timestamp' keeps the numbers of 0.16 and uses no counter", async () => {
    const payload = await start({ database: 'series-timestamp', invoiceNumbers: 'timestamp' })

    expect((await create(payload)).number).toMatch(/^INV-\d{13}-\d{3}$/)
    expect(await counters(payload)).toEqual({})
  })
})

describe("assign: 'finalize'", () => {
  let payload: Payload

  test('a draft gets a placeholder and no date of issue, and does not move the counter', async () => {
    payload = await start({ database: 'series-finalize', invoiceNumbers: { assign: 'finalize' } })

    const draft = await create(payload)

    expect(draft.status).toBe('draft')
    expect(draft.number).toMatch(/^DRAFT-\d{13}-\d{3}$/)
    expect(draft.issuedAt ?? null).toBeNull()
    expect(await counters(payload)).toEqual({})
  })

  test('a deleted draft leaves no gap', async () => {
    const draft = await create(payload)
    await payload.delete({ id: draft.id, collection: 'invoices' })

    const issued = await create(payload, { status: 'open' })
    expect(issued.number).toBe(`INV-${year}-0001`)
    expect(issued.issuedAt).toBeTruthy()
  })

  test('a draft gets its number and date of issue when it leaves draft, and keeps them afterwards', async () => {
    const draft = await create(payload)
    const stillDraft = await payload.update({ id: draft.id, collection: 'invoices', data: { notes: 'edited' } as never })
    expect((stillDraft as unknown as { number: string }).number).toBe(draft.number)

    const opened = (await payload.update({
      id: draft.id,
      collection: 'invoices',
      // The admin panel sends the whole document back, placeholder included.
      data: { number: draft.number, status: 'open' } as never,
    })) as unknown as { issuedAt: string; number: string }
    expect(opened.number).toBe(`INV-${year}-0002`)
    expect(opened.issuedAt).toBeTruthy()

    const paid = (await payload.update({ id: draft.id, collection: 'invoices', data: { status: 'paid' } as never })) as unknown as {
      issuedAt: string
      number: string
    }
    expect(paid.number).toBe(opened.number)
    expect(paid.issuedAt).toBe(opened.issuedAt)
  })

  test('a draft with a number of its own keeps it when it is finalized', async () => {
    const draft = await create(payload, { number: 'MANUAL-7' })
    const opened = await payload.update({ id: draft.id, collection: 'invoices', data: { status: 'open' } as never })

    expect((opened as unknown as { number: string }).number).toBe('MANUAL-7')
    expect((await create(payload, { status: 'open' })).number).toBe(`INV-${year}-0003`)
  })

  test('drafts finalized at once get consecutive numbers', async () => {
    const drafts = await Promise.all(Array.from({ length: 10 }, () => create(payload)))
    const opened = await Promise.all(
      drafts.map((draft) => payload.update({ id: draft.id, collection: 'invoices', data: { status: 'open' } as never })),
    )

    const sequences = opened.map((invoice) => sequenceOf((invoice as unknown as { number: string }).number))
    expect(sequences.sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, index) => index + 4))
  })
})

// SQLite runs without transactions unless the adapter is given `transactionOptions`. With them
// it behaves like the other two: a failed create gives its number back.
describe.runIf(testAdapterName() === 'sqlite')('SQLite with transactionOptions', () => {
  test('gives the number back when the create fails', async () => {
    const payload = await start({ database: 'series-sqlite-tx', transactions: true })
    await expectTransactions(payload, { transactions: true })

    expect((await create(payload)).number).toBe(`INV-${year}-0001`)
    await expect(create(payload, { notes: 'fail' })).rejects.toThrow('host hook failed')
    expect((await create(payload)).number).toBe(`INV-${year}-0002`)
  })
})
