// What an invoice number has to survive: two requests finalizing one draft, a long run of
// numbers that are already in use, a MongoDB that has not built its indexes yet, callers who
// try to renumber or backdate, Payload's duplicate, and invoices in the trash.
//
// Every describe block starts Payload instances on a database of their own, because a series
// counts per database and the tests assert exact numbers.
import type { CollectionConfig, Payload } from 'payload'

import { createRequire } from 'node:module'

import { testAdapterName, testDatabaseAdapter, testUsesTransactions } from '@xtr-dev/payload-tx/testing'
import { buildConfig, createLocalReq, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { invoiceNumberSteps, resolveInvoiceNumbering } from '../src/utils/invoiceNumber'
import { releaseMarker, sqlLockWait, takeMarker } from '../src/utils/sequence'
import { writeConflictAnswer } from '../src/utils/transientError'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

interface StartArgs {
  /** Names the database. Two instances with the same name share it, like two servers of one site. */
  database: string
  /** Changes the invoices collection, the way a host does with `collections.invoices.extend`. */
  extend?: (collection: CollectionConfig) => CollectionConfig
  invoiceNumbers?: BillingPluginConfig['invoiceNumbers']
  /** Tells instances on one database apart in Payload's instance cache. */
  instance?: string
  /** Options for the MongoDB adapter, to start it the way a host does (indexes built in the background). */
  mongodb?: Record<string, unknown>
  /** Adds the test payment provider, for tests that store payments. */
  withTestProvider?: boolean
}

const start = async ({ database, extend, instance = 'a', invoiceNumbers, mongodb, withTestProvider }: StartArgs): Promise<Payload> => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({
      name: database,
      ...(mongodb ? { mongodb } : {}),
      // This file starts some twenty-five instances and keeps them until it ends. Each has a
      // pool of up to ten connections, which node-postgres keeps open for ten seconds after
      // use: together with the other spec files that reached the server's limit of 100
      // connections. Closing an idle connection after a second keeps the count low.
      postgres: { pool: { idleTimeoutMillis: 1000 } },
    }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites(extend ? { invoices: { extend } } : {}),
        invoiceNumbers,
        ...(withTestProvider ? { providers: [testProvider({ enabled: true })] } : {}),
      }),
    ],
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

interface StoredInvoice {
  id: number | string
  issuedAt?: null | string
  number: string
  paidAt?: null | string
  payment?: unknown
  status: string
}

/** Options that make a Local API call count as a call from a user of the API. */
type AsUser = { overrideAccess: false; user: never }

const create = (payload: Payload, data: Record<string, unknown> = {}, as?: AsUser) =>
  payload.create({ collection: 'invoices', data: { ...invoiceData, ...data } as never, ...as }) as unknown as Promise<StoredInvoice>

const update = (payload: Payload, id: number | string, data: Record<string, unknown>, as?: AsUser) =>
  payload.update({ id, collection: 'invoices', data: data as never, ...as }) as unknown as Promise<StoredInvoice>

/**
 * A signed-in admin, as the options of a Local API call. With these the call is checked like a
 * REST request of that user, which is what the rules for callers of the API apply to.
 */
const adminUser = async (payload: Payload): Promise<AsUser> => {
  const user = await payload.create({
    collection: 'users',
    data: { email: `admin-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`, password: 'test-password', role: 'staff' },
  })
  return { overrideAccess: false, user: { ...user, collection: 'users' } as never }
}

/** The sequence at the end of a default number (`INV-2026-0007` gives 7). */
const sequenceOf = (number: string) => Number(number.split('-').pop())

const counters = async (payload: Payload) => {
  const { docs } = await payload.find({ collection: 'billing-sequences' as never, limit: 100, pagination: false })
  return Object.fromEntries(
    (docs as unknown as { key: string; value: number }[])
      .map((doc) => [doc.key, doc.value]),
  )
}

const storedNumbers = async (payload: Payload) => {
  const { docs } = await payload.find({ collection: 'invoices', limit: 5000, pagination: false })
  return (docs as unknown as StoredInvoice[]).map((doc) => doc.number)
}

// On MongoDB with transactions a request cannot write an invoice that another request changed
// after its transaction began: of two requests for one invoice at the same moment, one is
// refused. And the counter is not part of the transaction: a failed request keeps its number.
const mongoWithTransactions = testAdapterName() === 'mongodb' && testUsesTransactions()

const year = new Date().getUTCFullYear()
const numbered = (sequence: number) => `INV-${year}-${String(sequence).padStart(4, '0')}`

describe('two requests finalizing one draft', () => {
  test(`draw one number between them, and ${mongoWithTransactions ? 'the second is refused with a 409 that names it' : 'both answer with it'}`, async () => {
    const payload = await start({ database: 'integrity-finalize', invoiceNumbers: { assign: 'finalize' } })
    const second = await start({ database: 'integrity-finalize', instance: 'b', invoiceNumbers: { assign: 'finalize' } })
    const drafts = await Promise.all(Array.from({ length: 12 }, () => create(payload)))

    const results = await Promise.all(
      drafts.map(async (draft) =>
        Promise.allSettled([update(payload, draft.id, { status: 'open' }), update(second, draft.id, { status: 'open' })]),
      ),
    )

    for (const pair of results) {
      const answered = pair.flatMap((result) => (result.status === 'fulfilled' ? [result.value.number] : []))
      const refused = pair.flatMap((result) => (result.status === 'rejected' ? [result.reason as { message: string; status?: number }] : []))
      expect(answered[0]).toMatch(/^INV-/)
      expect(new Set(answered).size).toBe(1)
      if (!mongoWithTransactions) {
        expect(refused).toEqual([])
      }
      for (const error of refused) {
        expect(error.status).toBe(409)
        expect(error.message).toContain(answered[0])
      }
    }
    const numbers = (await storedNumbers(payload)).map(sequenceOf).sort((a, b) => a - b)
    expect(numbers).toEqual(Array.from({ length: 12 }, (_, index) => index + 1))
    // Twelve invoices used twelve numbers: no request drew one that it then threw away.
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 12 })
  })
})

/** Stores invoices with these numbers without the hooks, as an import from another system would. */
const importNumbers = async (payload: Payload, from: number, count: number) => {
  const sequences = Array.from({ length: count }, (_, index) => from + index)
  for (let start = 0; start < sequences.length; start += 25) {
    await Promise.all(
      sequences.slice(start, start + 25).map((sequence) =>
        payload.db.create({
          collection: 'invoices',
          data: { amount: 1000, billingAddress: invoiceData.billingAddress, currency: 'EUR', customerInfo: invoiceData.customerInfo, number: numbered(sequence), status: 'open', subtotal: 1000 },
        }),
      ),
    )
  }
}

describe('a series that has no counter yet, on a database that already holds its first numbers', () => {
  // What a host has after it numbered its invoices itself in the form of the series (as 0.16
  // let it) and then lets the plugin count: 1,200 invoices, and no counter.
  test(
    'gives the first plugin-numbered invoice the first free number, without refusing a request',
    async () => {
      const payload = await start({ database: 'integrity-new-series' })
      await importNumbers(payload, 1, 1200)
      expect(await counters(payload)).toEqual({})

      expect((await create(payload)).number).toBe(numbered(1201))
      expect((await create(payload)).number).toBe(numbered(1202))
      expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 1202 })
    },
    240_000,
  )
})

describe('a series that runs into more numbers in use than one request steps over', () => {
  let payload: Payload
  // Lowered for this block, so that the refusal is reached with a few hundred invoices.
  const LIMIT = 300
  const realLimit = invoiceNumberSteps.limit

  afterAll(() => {
    invoiceNumberSteps.limit = realLimit
  })

  test(
    'is refused with a 409, has the steps stored by the time the refusal arrives, also when the series had no counter, and the next create continues after them',
    async () => {
      invoiceNumberSteps.limit = LIMIT
      payload = await start({ database: 'integrity-skip' })
      await importNumbers(payload, 1, LIMIT + 150)
      expect(await counters(payload)).toEqual({})

      const refused = await create(payload).catch((error: unknown) => error as { message: string; status?: number })
      expect(refused).toMatchObject({ status: 409 })
      expect((refused as { message: string }).message).toMatch(/send the request again/)

      // No waiting: the steps are stored before the refused request returns.
      expect((await counters(payload))[`invoice:${year}`]).toBeGreaterThanOrEqual(LIMIT)
      // Numbers 1 to limit + 150 are in use; the second request passes what is left of them.
      expect((await create(payload)).number).toBe(numbered(LIMIT + 151))
    },
    240_000,
  )

  test('a higher startAt moves a series that already exists', async () => {
    const restarted = await start({ database: 'integrity-skip', instance: 'b', invoiceNumbers: { startAt: 5000 } })

    expect((await create(restarted)).number).toBe(numbered(5000))
    expect((await create(restarted)).number).toBe(numbered(5001))
  })

  test('a lower startAt does not move it back', async () => {
    const restarted = await start({ database: 'integrity-skip', instance: 'c', invoiceNumbers: { startAt: 10 } })

    expect((await create(restarted)).number).toBe(numbered(5002))
  })
})

describe('what a caller of the API may do to a number and a date of issue', () => {
  let payload: Payload
  let asUser: AsUser

  test('an issued invoice keeps its number', async () => {
    payload = await start({ database: 'integrity-caller', invoiceNumbers: { assign: 'finalize' } })
    asUser = await adminUser(payload)
    const issued = await create(payload, { status: 'open' }, asUser)
    expect(issued.number).toBe(numbered(1))

    await expect(update(payload, issued.id, { number: 'DRAFT-0-000' }, asUser)).rejects.toMatchObject({ status: 400 })
    await expect(update(payload, issued.id, { number: numbered(40) }, asUser)).rejects.toMatchObject({ status: 400 })
    // Sending the number it has, as the admin panel does with every save, is not a change.
    expect((await update(payload, issued.id, { notes: 'saved again', number: issued.number }, asUser)).number).toBe(numbered(1))
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 1 })
  })

  test('a caller cannot choose the number of a new invoice: not next year\'s first, not a look-alike, not a placeholder', async () => {
    for (const number of [`INV-${year + 1}-0001`, numbered(2), numbered(2).toLowerCase(), 'OWN-1', 'DRAFT-1-001']) {
      await expect(create(payload, { number, status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
      await expect(create(payload, { number }, asUser)).rejects.toMatchObject({ status: 400 })
    }
    expect(await storedNumbers(payload)).toEqual([numbered(1)])
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 1 })
    // A blank number is "none sent", as before.
    expect((await create(payload, { number: '  ', status: 'open' }, asUser)).number).toBe(numbered(2))
  })

  test('a caller cannot give a draft a number by hand either; the host can, and the draft keeps it when it is finalized', async () => {
    const draft = await create(payload, {}, asUser)
    await expect(update(payload, draft.id, { number: 'HAND-1' }, asUser)).rejects.toMatchObject({ status: 400 })
    await expect(update(payload, draft.id, { number: `INV-${year + 1}-0001`, status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })

    expect((await update(payload, draft.id, { number: '  HAND-1 ' })).number).toBe('HAND-1')
    const finalized = await update(payload, draft.id, { status: 'open' }, asUser)
    expect(finalized.number).toBe('HAND-1')
    // It was issued just now, although it never drew a number.
    expect(finalized.issuedAt).toBeTruthy()
  })

  test('a host hook that writes another invoice with the same request does not lift the limits for the caller', async () => {
    const nested = await start({
      database: 'integrity-caller-nested',
      extend: (collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          beforeValidate: [
            async ({ data, req }) => {
              if (data?.notes === 'touch another invoice') {
                const { docs } = await req.payload.find({ collection: 'invoices', limit: 1, req, sort: 'createdAt' })
                await req.payload.update({ id: docs[0]!.id, collection: 'invoices', data: { notes: 'touched by a hook' } as never, req })
              }
              return data
            },
            ...(collection.hooks?.beforeValidate ?? []),
          ],
        },
      }),
    })
    const user = await adminUser(nested)
    await create(nested, { status: 'open' })
    const issued = await create(nested, { status: 'open' })

    await expect(update(nested, issued.id, { notes: 'touch another invoice', number: 'X-1' }, user)).rejects.toMatchObject({ status: 400 })
    await expect(
      update(nested, issued.id, { issuedAt: '1999-01-01T00:00:00.000Z', notes: 'touch another invoice' }, user),
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      create(nested, { issuedAt: `${year + 1}-01-02T00:00:00.000Z`, notes: 'touch another invoice', status: 'open' }, user),
    ).rejects.toMatchObject({ status: 400 })
  })

  test('the host can still renumber with the Local API', async () => {
    const issued = await create(payload, { status: 'open' })
    expect((await update(payload, issued.id, { number: 'HOST-1' })).number).toBe('HOST-1')
  })

  test('an issued invoice never draws a second number, whatever the host writes into its number', async () => {
    const issued = await create(payload, { status: 'open' })
    const before = await counters(payload)

    // The host's own code renumbers it: stored like any number, and kept from then on.
    expect((await update(payload, issued.id, { number: 'CUSTOM-7' })).number).toBe('CUSTOM-7')
    expect((await update(payload, issued.id, { notes: 'saved again' })).number).toBe('CUSTOM-7')
    expect((await update(payload, issued.id, { status: 'paid' })).number).toBe('CUSTOM-7')
    // A draft's placeholder is the one thing that cannot be written over a number without
    // saying so: it is what a document read before the invoice was issued carries.
    await expect(update(payload, issued.id, { number: 'DRAFT-1700000000000-000' })).rejects.toMatchObject({ status: 409 })

    expect(await counters(payload)).toEqual(before)
  })

  test('spaces around an explicit number are removed, so the series still steps over it', async () => {
    const { [`invoice:${year}`]: last = 0 } = await counters(payload)

    expect((await create(payload, { number: ` ${numbered(last + 1)} `, status: 'open' })).number).toBe(numbered(last + 1))
    expect((await create(payload, { status: 'open' })).number).toBe(numbered(last + 2))
  })

  test('a date of issue in another year or after tomorrow is refused, and starts no series', async () => {
    for (const issuedAt of [`${year + 5}-06-01T12:00:00.000Z`, `${year - 1}-06-01T12:00:00.000Z`, '9999-06-01T00:00:00.000Z']) {
      await expect(create(payload, { issuedAt, status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
    }
    const inThreeDays = new Date(Date.now() + 3 * 86_400_000)
    if (inThreeDays.getUTCFullYear() === year) {
      await expect(create(payload, { issuedAt: inThreeDays.toISOString(), status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
    }

    expect(Object.keys(await counters(payload))).toEqual([`invoice:${year}`])
  })

  test('a draft dated last year by the host cannot be finalized into last year by a caller', async () => {
    const draft = await create(payload, { issuedAt: `${year - 1}-12-30T12:00:00.000Z` })

    await expect(update(payload, draft.id, { status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
    const today = await update(payload, draft.id, { issuedAt: new Date().toISOString(), status: 'open' }, asUser)
    expect(today.number).toMatch(new RegExp(`^INV-${year}-`))
  })

  test('the host can import an invoice of an earlier year', async () => {
    const old = await create(payload, { issuedAt: `${year - 1}-03-03T12:00:00.000Z`, status: 'open' })
    expect(old.number).toBe(`INV-${year - 1}-0001`)
  })

  test('a date of issue that is no date is a 400 for everyone', async () => {
    await expect(create(payload, { issuedAt: 'garbage', status: 'open' })).rejects.toMatchObject({ status: 400 })
    await expect(create(payload, { issuedAt: 'garbage', status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
  })

  test('a number that is not text is a 400', async () => {
    await expect(create(payload, { number: 123 })).rejects.toMatchObject({ status: 400 })
    await expect(create(payload, { number: { a: 1 } }, asUser)).rejects.toMatchObject({ status: 400 })
  })
})

describe.runIf(testAdapterName() === 'sqlite')('SQLite: another program holds the file while an invoice is created', () => {
  test('that create is answered 503 with the reason, and the next one succeeds', async () => {
    const payload = await start({ database: 'integrity-sqlite-locked' })
    const first = await create(payload)

    // What a backup, a dump or a reporting query does: a second connection that holds a read
    // transaction on the file. SQLite lets nobody commit a write while it is open.
    // The client library is the SQLite adapter's dependency, not this package's, so it is
    // loaded from where the adapter finds it.
    const fromAdapter = createRequire(createRequire(import.meta.url).resolve('@payloadcms/db-sqlite'))
    const { createClient } = fromAdapter('@libsql/client') as {
      createClient: (config: { url: string }) => {
        close: () => void
        transaction: (mode: 'read') => Promise<{ close: () => void; execute: (sql: string) => Promise<unknown> }>
      }
    }
    const url = (payload.db as unknown as { clientConfig: { url: string } }).clientConfig.url
    const other = createClient({ url })
    const reading = await other.transaction('read')
    await reading.execute('SELECT count(*) FROM invoices')
    let refused: unknown
    try {
      refused = await create(payload).catch((error: unknown) => error)
    } finally {
      reading.close()
      other.close()
    }

    expect(refused).toMatchObject({ message: expect.stringContaining('locked by another program'), status: 503 })
    // Nothing latches: the server numbers the next invoice as if nothing had happened, and
    // the refused request used no number.
    const next = await create(payload)
    expect(sequenceOf(next.number)).toBe(sequenceOf(first.number) + 1)
    expect((await payload.find({ collection: 'invoices' })).totalDocs).toBe(2)
  })
})

describe.runIf(testAdapterName() === 'postgres')('Postgres: a request that waits for the series', () => {
  const realWait = sqlLockWait.ms

  afterAll(() => {
    sqlLockWait.ms = realWait
  })

  test(
    'is refused with a 503 when the transaction ahead of it does not end in time, and the series works again once it has',
    async () => {
      const payload = await start({ database: 'integrity-lock-wait' })
      expect((await create(payload)).number).toBe(numbered(1))
      sqlLockWait.ms = 1500

      // Host code that drew a number in a transaction of its own and has not ended it.
      const transactionID = (await payload.db.beginTransaction()) as number | string
      const held = (await payload.create({
        collection: 'invoices',
        data: invoiceData as never,
        req: { transactionID } as never,
      })) as unknown as StoredInvoice
      expect(held.number).toBe(numbered(2))

      const started = Date.now()
      const refused = await create(payload).catch((error: unknown) => error as { message: string; status?: number })
      expect(refused).toMatchObject({ status: 503 })
      expect((refused as { message: string }).message).toMatch(/Timed out waiting for a number/)
      expect(Date.now() - started).toBeGreaterThanOrEqual(1400)
      expect(Date.now() - started).toBeLessThan(15_000)
      // A request that needs no number is not held up.
      expect((await payload.find({ collection: 'invoices', limit: 1 })).docs).toHaveLength(1)

      await payload.db.rollbackTransaction(transactionID)
      expect((await create(payload)).number).toBe(numbered(2))
    },
    60_000,
  )

  test('leaves the lock wait of the host\'s own transaction as it was', async () => {
    const payload = await start({ database: 'integrity-lock-wait', instance: 'b' })
    const transactionID = (await payload.db.beginTransaction()) as number | string
    const session = (payload.db as unknown as { sessions: Record<string, { db: { execute: (query: unknown) => Promise<{ rows: { lock_timeout: string }[] }> } }> }).sessions[String(transactionID)]!
    const { sql } = await import('@payloadcms/db-postgres/drizzle')
    await session.db.execute(sql.raw("SET LOCAL lock_timeout = '77s'"))

    await payload.create({ collection: 'invoices', data: invoiceData as never, req: { transactionID } as never })

    const { rows } = await session.db.execute(sql.raw('SHOW lock_timeout'))
    expect(rows[0]?.lock_timeout).toBe('77s')
    await payload.db.commitTransaction(transactionID)
  })
})

describe.runIf(testAdapterName() === 'mongodb')('MongoDB: a payment that succeeds for a draft invoice while other servers create invoices', () => {
  test(
    'marks the invoice paid and gives it its number, every time',
    async () => {
      const payload = await start({ database: 'integrity-pay-draft', invoiceNumbers: { assign: 'finalize' }, withTestProvider: true })
      const other = await start({ database: 'integrity-pay-draft', instance: 'b', invoiceNumbers: { assign: 'finalize' }, withTestProvider: true })
      const pairs: { invoice: StoredInvoice; payment: { id: number | string } }[] = []
      for (let index = 0; index < 20; index += 1) {
        const invoice = (await create(payload)) as { amount?: number; currency?: string } & StoredInvoice
        const payment = (await payload.create({
          collection: 'payments',
          data: { amount: invoice.amount, currency: invoice.currency ?? 'USD', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
        })) as unknown as { id: number | string }
        pairs.push({ invoice, payment })
      }

      // The other server issues invoices the whole time, two at a time.
      let stop = false
      const load = Promise.all(
        [0, 1].map(async () => {
          while (!stop) {
            await create(other, { status: 'open' }).catch(() => undefined)
          }
        }),
      )
      const failures: string[] = []
      try {
        for (const { payment } of pairs) {
          await payload
            .update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })
            .catch((error: unknown) => failures.push(String(error)))
        }
      } finally {
        stop = true
        await load
      }

      expect(failures).toEqual([])
      for (const { invoice } of pairs) {
        const stored = (await payload.findByID({ id: invoice.id, collection: 'invoices' })) as unknown as StoredInvoice
        expect(stored.status).toBe('paid')
        expect(stored.number).toMatch(/^INV-/)
      }
    },
    240_000,
  )
})

describe('the date of issue of an issued invoice', () => {
  let payload: Payload
  let asUser: AsUser

  test('cannot be removed, by a caller or by the host', async () => {
    payload = await start({ database: 'integrity-issued-at' })
    asUser = await adminUser(payload)
    const issued = await create(payload, { status: 'open' })
    expect(issued.issuedAt).toBeTruthy()

    await expect(update(payload, issued.id, { issuedAt: null }, asUser)).rejects.toMatchObject({ status: 400 })
    await expect(update(payload, issued.id, { issuedAt: null })).rejects.toMatchObject({ status: 400 })
    const stored = (await payload.findByID({ id: issued.id, collection: 'invoices' })) as unknown as StoredInvoice
    expect(stored.issuedAt).toBe(issued.issuedAt)
  })

  test('is stored as the same moment on every database, whatever notation the caller used', async () => {
    const year = new Date().getUTCFullYear()

    // JavaScript reads both as 1 January and 15 June; Postgres refused them with an error.
    const yearOnly = await create(payload, { issuedAt: String(year), status: 'open' }, asUser)
    const expanded = await create(payload, { issuedAt: `+00${year}-01-02T00:00:00Z`, status: 'open' }, asUser)

    expect(new Date(yearOnly.issuedAt!).toISOString()).toBe(`${year}-01-01T00:00:00.000Z`)
    expect(new Date(expanded.issuedAt!).toISOString()).toBe(`${year}-01-02T00:00:00.000Z`)
  })

  test('is set when an invoice that has none leaves draft, and an issued invoice from an older version stays editable without one', async () => {
    // Stored without the hooks, as 0.16 stored invoices: no date of issue.
    const legacy = { amount: 1000, billingAddress: invoiceData.billingAddress, currency: 'EUR', customerInfo: invoiceData.customerInfo, subtotal: 1000 }
    const line = (id: string) => [{ id, description: 'Test item', quantity: 1, totalAmount: 1000, unitAmount: 1000 }]
    const oldDraft = (await payload.db.create({ collection: 'invoices', data: { ...legacy, items: line('6750a0a0a0a0a0a0a0a0a001'), number: 'INV-1700000000000', status: 'draft' } })) as StoredInvoice
    const oldIssued = (await payload.db.create({ collection: 'invoices', data: { ...legacy, items: line('6750a0a0a0a0a0a0a0a0a002'), number: 'INV-1700000000001', status: 'open' } })) as StoredInvoice

    const finalized = await update(payload, oldDraft.id, { status: 'open' }, asUser)
    expect(finalized.number).toBe('INV-1700000000000')
    expect(finalized.issuedAt).toBeTruthy()

    const saved = await update(payload, oldIssued.id, { notes: 'saved after the upgrade', status: 'paid' }, asUser)
    expect(saved).toMatchObject({ number: 'INV-1700000000001', status: 'paid' })
    expect(saved.issuedAt ?? null).toBeNull()
  })
})

describe('an update that overlaps the finalizing of the same draft', () => {
  const seen: string[] = []
  /** Holds a request with `notes: 'slow save'` in a hook after the plugin's own, and records what `afterChange` sees. */
  const slowSaves = (collection: CollectionConfig): CollectionConfig => ({
    ...collection,
    hooks: {
      ...collection.hooks,
      afterChange: [
        ...(collection.hooks?.afterChange ?? []),
        ({ doc }) => {
          seen.push((doc as StoredInvoice).number)
        },
      ],
      beforeChange: [
        ...(collection.hooks?.beforeChange ?? []),
        async ({ data }) => {
          if (data.notes === 'slow save' || data.notes === 'slow finalize') {
            await new Promise((resolve) => setTimeout(resolve, 700))
          }
          if (data.notes === 'failing finalize') {
            throw new Error('a host hook failed')
          }
          return data
        },
      ],
    },
  })

  test('does not put the placeholder back: the invoice keeps the number, date and status it was issued with', async () => {
    const payload = await start({ database: 'integrity-overlap', extend: slowSaves, invoiceNumbers: { assign: 'finalize' } })
    const draft = await create(payload)
    expect(draft.number).toMatch(/^DRAFT-/)
    seen.length = 0

    // The save of a note read the draft first and writes last; the finalize happens in between.
    const slow = update(payload, draft.id, { notes: 'slow save' }).catch((error: unknown) => error as Error)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const finalize = () => update(payload, draft.id, { status: 'open' })
    const finalized = await finalize().catch(async (error: { status?: number }) => {
      // Only on MongoDB with transactions, and only when the save got its write in first: the
      // finalize is the request that is ended, with a 503 that says to send it again.
      expect(mongoWithTransactions).toBe(true)
      expect(error.status).toBe(503)
      await slow
      return finalize()
    })
    expect(finalized.number).toMatch(/^INV-/)
    const saved = await slow

    const stored = (await payload.findByID({ id: draft.id, collection: 'invoices' })) as unknown as StoredInvoice
    expect(stored).toMatchObject({ number: finalized.number, status: 'open' })
    expect(stored.issuedAt).toBeTruthy()
    if (!(saved instanceof Error)) {
      if (!mongoWithTransactions) {
        // The slower request answers with the invoice as it is stored, not as it read it.
        expect(saved).toMatchObject({ number: finalized.number, status: 'open' })
      }
    } else {
      // MongoDB ends the slower transaction with a write conflict; nothing of it is stored.
      expect(mongoWithTransactions).toBe(true)
    }
    // No hook was told a number that the invoice does not have.
    expect(seen.filter((number) => number !== finalized.number && !number.startsWith('DRAFT-'))).toEqual([])
    // One draw, or two on MongoDB when the finalize had to be sent again.
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: sequenceOf(finalized.number) })
    if (!mongoWithTransactions) {
      expect(finalized.number).toBe(numbered(1))
    }
  })

  test('two finalizes draw one number, also when the first is held up between its claim and its write', async () => {
    const payload = await start({ database: 'integrity-overlap', extend: slowSaves, instance: 'b', invoiceNumbers: { assign: 'finalize' } })
    const draft = await create(payload)
    const next = ((await counters(payload))[`invoice:${year}`] ?? 0) + 1

    const first = update(payload, draft.id, { notes: 'slow finalize', status: 'open' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const results = await Promise.allSettled([first, update(payload, draft.id, { status: 'paid' })])

    const answered = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value.number] : []))
    const refused = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as { status?: number }] : []))
    expect(answered.length).toBeGreaterThan(0)
    for (const number of answered) {
      expect(number).toBe(numbered(next))
    }
    // Postgres makes the second request wait for the first, and it then marks the open
    // invoice paid. Elsewhere one of the two is refused and can be sent again: on MongoDB
    // with transactions whichever reached the draft second, without transactions the slow
    // one, whose `open` would otherwise be written over the `paid` stored in the meantime.
    expect(refused.map((error) => error.status)).toEqual(testAdapterName() === 'postgres' ? [] : [409])
    const stored = (await payload.findByID({ id: draft.id, collection: 'invoices' })) as unknown as StoredInvoice
    expect(stored.number).toBe(numbered(next))
    if (!mongoWithTransactions) {
      expect(stored.status).toBe('paid')
    }
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: next })
  })

  // Only where a request can hold the invoice's row until it commits.
  test.runIf(testAdapterName() === 'postgres')(
    'a delete that is allowed for drafts only waits for a finalize in progress, and then leaves the issued invoice alone',
    async () => {
      const draftsOnly = (collection: CollectionConfig): CollectionConfig => ({
        ...slowSaves(collection),
        access: { ...collection.access, delete: ({ req }) => (req.user ? { status: { equals: 'draft' } } : false) },
      })
      const payload = await start({ database: 'integrity-overlap', extend: draftsOnly, instance: 'd', invoiceNumbers: { assign: 'finalize' } })
      const asUser = await adminUser(payload)
      const draft = await create(payload)

      const finalizing = update(payload, draft.id, { notes: 'slow finalize', status: 'open' })
      await new Promise((resolve) => setTimeout(resolve, 150))
      const deleted = await payload
        .delete({ id: draft.id, collection: 'invoices', ...asUser })
        .then(() => 'deleted', (error: { status?: number }) => error.status)
      const finalized = await finalizing

      expect([403, 404]).toContain(deleted)
      const stored = (await payload.findByID({ id: draft.id, collection: 'invoices' })) as unknown as StoredInvoice
      expect(stored.number).toBe(finalized.number)
      expect(stored.status).toBe('open')
    },
  )

  test('a finalize that fails leaves an invoice that can be finalized again, and no number is lost', async () => {
    const payload = await start({ database: 'integrity-overlap', extend: slowSaves, instance: 'c', invoiceNumbers: { assign: 'finalize' } })
    const draft = await create(payload)
    const next = ((await counters(payload))[`invoice:${year}`] ?? 0) + 1

    await expect(update(payload, draft.id, { notes: 'failing finalize', status: 'open' })).rejects.toThrow()
    const after = (await payload.findByID({ id: draft.id, collection: 'invoices' })) as unknown as StoredInvoice
    expect(after.status).toBe('draft')

    const finalized = await update(payload, draft.id, { notes: '', status: 'open' })
    // On SQL with transactions the failed request gave its number back; without transactions
    // the draft kept it. On MongoDB with transactions the draft's number was rolled back and
    // the counter was not: the failure cost one number.
    const used = mongoWithTransactions ? next + 1 : next
    expect(finalized.number).toBe(numbered(used))
    expect(finalized.issuedAt).toBeTruthy()
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: used })
  })
})

describe('a request that MongoDB ended because another wrote the same invoice', () => {
  test('is answered 503 with a reason over REST, and other errors keep their own answer', () => {
    // The shape of MongoDB's error for a write conflict inside a transaction.
    const conflict = Object.assign(new Error('WriteConflict'), { code: 112, errorLabels: ['TransientTransactionError'] })

    expect(writeConflictAnswer(conflict)).toEqual({
      response: { errors: [{ message: 'Another request changed this invoice at the same moment. Try again.' }] },
      status: 503,
    })
    expect(writeConflictAnswer(new Error('a hook of the host failed'))).toBeUndefined()
    // A refusal of the plugin that kept the label so that callers can retry has its own status.
    expect(writeConflictAnswer(Object.assign(conflict, { status: 409 }))).toBeUndefined()
  })
})

describe.runIf(testAdapterName() === 'mongodb')('MongoDB: a draft that cannot be finalized right now', () => {
  let payload: Payload

  test.runIf(mongoWithTransactions)('costs no number while another transaction holds the invoice, and gets the next one afterwards', async () => {
    payload = await start({ database: 'integrity-mongo-held', invoiceNumbers: { assign: 'finalize' } })
    const draft = await create(payload)
    await create(payload, { status: 'open' })
    const before = await counters(payload)

    // What a server that stopped in the middle of an update leaves behind until MongoDB ends
    // its transaction: a write on the invoice that is neither committed nor undone.
    const db = payload.db as unknown as {
      collections: Record<string, { collection: { updateOne: (filter: object, update: object, options: object) => Promise<unknown> } }>
      connection: { startSession: () => Promise<{ abortTransaction: () => Promise<void>; endSession: () => Promise<void>; startTransaction: () => void }> }
    }
    const session = await db.connection.startSession()
    session.startTransaction()
    await db.collections.invoices!.collection.updateOne({ number: draft.number }, { $set: { notes: 'held by a request that never ends' } }, { session })
    try {
      // Each attempt waits five seconds for the other transaction before it is refused.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const refused = await update(payload, draft.id, { status: 'open' }).catch((error: unknown) => error as { status?: number })
        expect([409, 503]).toContain((refused as { status?: number }).status)
      }
      expect(await counters(payload)).toEqual(before)
    } finally {
      await session.abortTransaction()
      await session.endSession()
    }

    const finalized = await update(payload, draft.id, { status: 'open' })
    expect(sequenceOf(finalized.number)).toBe(before[`invoice:${year}`]! + 1)
  }, 60_000)

  test("a marker's age is judged by the database's clock, not by the clock of the server that asks", async () => {
    payload ??= await start({ database: 'integrity-mongo-held', invoiceNumbers: { assign: 'finalize' } })
    const req = await createLocalReq({}, payload)
    const marker = { collection: 'billing-sequences', key: `finalizing:test:${Date.now()}` }
    expect(await takeMarker(req, { ...marker, staleAfterMs: 60_000 })).toBe(true)

    // A second server whose clock is a minute and a half ahead: the marker is a moment old,
    // whatever that server's clock says.
    const realNow = Date.now
    Date.now = () => realNow() + 90_000
    try {
      expect(await takeMarker(req, { ...marker, staleAfterMs: 60_000 })).toBe(false)
    } finally {
      Date.now = realNow
    }

    // A marker that has been there for longer than its lifetime is taken over.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await takeMarker(req, { ...marker, staleAfterMs: 200 })).toBe(true)
    await releaseMarker(req, marker)
    expect(await takeMarker(req, { ...marker, staleAfterMs: 60_000 })).toBe(true)
    await releaseMarker(req, marker)
  })
})

describe("Payload's duplicate", () => {
  test('gives the copy the next number, as a draft that nothing was paid on', async () => {
    const payload = await start({ database: 'integrity-duplicate' })
    const paid = await create(payload, { status: 'paid' })
    expect(paid).toMatchObject({ number: numbered(1), status: 'paid' })
    expect(paid.paidAt).toBeTruthy()

    const before = Date.now()
    const copy = (await payload.duplicate({ id: paid.id, collection: 'invoices' })) as unknown as StoredInvoice

    expect(copy).toMatchObject({ number: numbered(2), status: 'draft' })
    expect(copy.paidAt ?? null).toBeNull()
    expect(copy.payment ?? null).toBeNull()
    expect(new Date(copy.issuedAt!).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 2 })
  })

  test('does not carry the date of issue of an invoice from an earlier year', async () => {
    const payload = await start({ database: 'integrity-duplicate', instance: 'b' })
    const old = await create(payload, { issuedAt: `${year - 1}-03-03T12:00:00.000Z`, status: 'open' })
    expect(old.number).toBe(`INV-${year - 1}-0001`)

    const copy = (await payload.duplicate({ id: old.id, collection: 'invoices' })) as unknown as StoredInvoice

    expect(copy.number).toBe(numbered(3))
    expect(new Date(copy.issuedAt!).getUTCFullYear()).toBeGreaterThanOrEqual(year)
  })

  test("with assign: 'finalize' the copy is a draft with a placeholder, and draws its number when finalized", async () => {
    const payload = await start({ database: 'integrity-duplicate-finalize', invoiceNumbers: { assign: 'finalize' } })
    const issued = await create(payload, { status: 'open' })

    const copy = (await payload.duplicate({ id: issued.id, collection: 'invoices' })) as unknown as StoredInvoice

    expect(copy.status).toBe('draft')
    expect(copy.number).toMatch(/^DRAFT-\d{13}-\d{3}$/)
    expect(copy.issuedAt ?? null).toBeNull()
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 1 })
    expect((await update(payload, copy.id, { status: 'open' })).number).toBe(numbered(2))
  })
})

describe('invoices in the trash', () => {
  test('keep their number: the series steps over it, and a restored invoice still has it', async () => {
    const payload = await start({ database: 'integrity-trash', extend: (collection) => ({ ...collection, trash: true }) })
    expect((await create(payload)).number).toBe(numbered(1))
    const explicit = await create(payload, { number: numbered(2) })
    await update(payload, explicit.id, { deletedAt: new Date().toISOString() })
    expect(await storedNumbers(payload)).toEqual([numbered(1)])

    expect((await create(payload)).number).toBe(numbered(3))
    expect((await create(payload)).number).toBe(numbered(4))

    const restored = (await payload.update({
      id: explicit.id,
      collection: 'invoices',
      data: { deletedAt: null } as never,
      trash: true,
    } as never)) as unknown as StoredInvoice
    expect(restored.number).toBe(numbered(2))
  })
})

describe('invoiceNumbers options that cannot work', () => {
  test.each([
    ['assign', { assign: 'finalise' }],
    ['reset', { reset: 'monthly' }],
    ['startAt', { startAt: -1 }],
    ['startAt', { startAt: 1.5 }],
    ['startAt', { startAt: '7' }],
    ['series', { series: '' }],
    ['format', { format: 'INV-{n}' }],
  ])('a wrong %s stops the plugin when it is configured: %j', (name, option) => {
    expect(() => resolveInvoiceNumbering(option as never)).toThrow(new RegExp(`invoiceNumbers\\.${name}`))
  })

  test('startAt: 0 is allowed', () => {
    expect(resolveInvoiceNumbering({ startAt: 0 })?.startAt({} as never)).toBe(0)
  })
})

describe.runIf(testAdapterName() === 'mongodb')('MongoDB whose indexes are not built yet', () => {
  /** The MongoDB driver's collection behind a Payload collection. */
  const native = (payload: Payload, slug: string) =>
    (payload.db as unknown as { collections: Record<string, { collection: {
      dropIndexes: () => Promise<unknown>
      find: (filter: object) => { toArray: () => Promise<Record<string, unknown>[]> }
      indexes: () => Promise<{ key: Record<string, unknown>; unique?: boolean }[]>
      insertOne: (doc: object) => Promise<unknown>
    } }> }).collections[slug]!.collection

  test('40 creates at once on two servers without any index get 40 different, consecutive numbers', async () => {
    const payload = await start({ database: 'integrity-cold' })
    const second = await start({ database: 'integrity-cold', instance: 'b' })
    // What the first requests after a deployment find: Payload builds indexes in the
    // background, so neither the sequences nor the invoices have their unique indexes yet.
    await native(payload, 'billing-sequences').dropIndexes()
    await native(payload, 'invoices').dropIndexes()

    const invoices = await Promise.all(Array.from({ length: 40 }, (_, index) => create(index % 2 === 0 ? payload : second)))

    expect(invoices.map((invoice) => sequenceOf(invoice.number)).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    )
    const sequenceDocs = await native(payload, 'billing-sequences').find({}).toArray()
    expect(sequenceDocs.map((doc) => doc.key).sort()).toEqual([`invoice:${year}`])
    // The unique index on the number was built before the first invoice was written.
    const indexes = await native(payload, 'invoices').indexes()
    expect(indexes.some((index) => index.unique === true && Object.keys(index.key).join() === 'number')).toBe(true)
  })

  test('refuses to issue numbers while two stored invoices share one, and says so', async () => {
    const payload = await start({ database: 'integrity-cold-duplicates' })
    await create(payload, { number: 'TWICE' })
    await native(payload, 'invoices').dropIndexes()
    await native(payload, 'invoices').insertOne({ ...invoiceData, number: 'TWICE', status: 'open' })
    // A new server: the one above remembers that it has seen the index. It starts the way a
    // host's server does, without waiting for the indexes; with `ensureIndexes` Payload itself
    // would refuse to start on this collection.
    const restarted = await start({ database: 'integrity-cold-duplicates', instance: 'b', mongodb: { ensureIndexes: false } })

    await expect(create(restarted)).rejects.toThrow(/unique index on "number"/)
  })
})
