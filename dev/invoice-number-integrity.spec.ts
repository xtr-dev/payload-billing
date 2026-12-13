// What an invoice number has to survive: two requests finalizing one draft, a long run of
// numbers that are already in use, a MongoDB that has not built its indexes yet, callers who
// try to renumber or backdate, Payload's duplicate, and invoices in the trash.
//
// Every describe block starts Payload instances on a database of their own, because a series
// counts per database and the tests assert exact numbers.
import type { CollectionConfig, Payload } from 'payload'

import { testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'

import { billingPlugin } from '../src/plugin'
import { INVOICE_NUMBER_SKIP_LIMIT, resolveInvoiceNumbering } from '../src/utils/invoiceNumber'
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
}

const start = async ({ database, extend, instance = 'a', invoiceNumbers, mongodb }: StartArgs): Promise<Payload> => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: database, ...(mongodb ? { mongodb } : {}) }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: extend ? { invoices: { extend } } : {}, invoiceNumbers })],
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
    data: { email: `admin-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`, password: 'test-password' },
  })
  return { overrideAccess: false, user: { ...user, collection: 'users' } as never }
}

/** The sequence at the end of a default number (`INV-2026-0007` gives 7). */
const sequenceOf = (number: string) => Number(number.split('-').pop())

const counters = async (payload: Payload) => {
  const { docs } = await payload.find({ collection: 'billing-sequences' as never, limit: 100, pagination: false })
  return Object.fromEntries(
    (docs as unknown as { key: string; value: number }[])
      // On MongoDB the collection also holds the document of the queue that requests wait in.
      .filter((doc) => !doc.key.startsWith('lock:'))
      .map((doc) => [doc.key, doc.value]),
  )
}

const storedNumbers = async (payload: Payload) => {
  const { docs } = await payload.find({ collection: 'invoices', limit: 5000, pagination: false })
  return (docs as unknown as StoredInvoice[]).map((doc) => doc.number)
}

const year = new Date().getUTCFullYear()
const numbered = (sequence: number) => `INV-${year}-${String(sequence).padStart(4, '0')}`

describe('two requests finalizing one draft', () => {
  test('draw one number between them, and both answer with it', async () => {
    const payload = await start({ database: 'integrity-finalize', invoiceNumbers: { assign: 'finalize' } })
    const second = await start({ database: 'integrity-finalize', instance: 'b', invoiceNumbers: { assign: 'finalize' } })
    const drafts = await Promise.all(Array.from({ length: 12 }, () => create(payload)))

    const results = await Promise.all(
      drafts.map(async (draft) =>
        Promise.all([update(payload, draft.id, { status: 'open' }), update(second, draft.id, { status: 'open' })]),
      ),
    )

    for (const [first, other] of results) {
      expect(first.number).toMatch(/^INV-/)
      expect(other.number).toBe(first.number)
    }
    const numbers = (await storedNumbers(payload)).map(sequenceOf).sort((a, b) => a - b)
    expect(numbers).toEqual(Array.from({ length: 12 }, (_, index) => index + 1))
    // Twelve invoices used twelve numbers: no request drew one that it then threw away.
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 12 })
  })
})

describe('a series that runs into numbers in use', () => {
  let payload: Payload

  /** Stores invoices with these numbers without the hooks, as an import from another system would. */
  const importNumbers = async (from: number, count: number) => {
    for (let sequence = from; sequence < from + count; sequence += 1) {
      await payload.db.create({
        collection: 'invoices',
        data: { amount: 1000, billingAddress: invoiceData.billingAddress, currency: 'EUR', customerInfo: invoiceData.customerInfo, number: numbered(sequence), status: 'open', subtotal: 1000 },
      })
    }
  }

  test(
    'is refused with a 409 after the step limit, keeps the steps, and the next create continues after them',
    async () => {
      payload = await start({ database: 'integrity-skip' })
      expect((await create(payload)).number).toBe(numbered(1))
      await importNumbers(2, INVOICE_NUMBER_SKIP_LIMIT + 500)

      const refused = await create(payload).catch((error: unknown) => error as { message: string; status?: number })
      expect(refused).toMatchObject({ status: 409 })
      expect((refused as { message: string }).message).toMatch(/send the request again/)

      // The steps are written after the refused request has ended.
      await expect
        .poll(async () => (await counters(payload))[`invoice:${year}`], { timeout: 10_000 })
        .toBeGreaterThan(INVOICE_NUMBER_SKIP_LIMIT)
      // Numbers 2 to limit + 501 are in use; the second request passes what is left of them.
      expect((await create(payload)).number).toBe(numbered(INVOICE_NUMBER_SKIP_LIMIT + 502))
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

  test('a number in the form of a placeholder is refused, so no invoice can be made to draw again', async () => {
    await expect(create(payload, { number: 'DRAFT-1-001', status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 1 })
  })

  test('a draft may be given a number by hand, and keeps it when it is finalized', async () => {
    const draft = await create(payload, {}, asUser)
    expect((await update(payload, draft.id, { number: 'HAND-1' }, asUser)).number).toBe('HAND-1')
    expect((await update(payload, draft.id, { status: 'open' }, asUser)).number).toBe('HAND-1')
  })

  test('the host can still renumber with the Local API', async () => {
    const issued = await create(payload, { status: 'open' })
    expect((await update(payload, issued.id, { number: 'HOST-1' })).number).toBe('HOST-1')
  })

  test('an issued invoice never draws a second number, whatever the host writes into its number', async () => {
    const issued = await create(payload, { status: 'open' })
    const before = await counters(payload)

    // In the form of a placeholder, written by the host's own code: stored like any number.
    expect((await update(payload, issued.id, { number: 'DRAFT-0-000' })).number).toBe('DRAFT-0-000')
    expect((await update(payload, issued.id, { notes: 'saved again' })).number).toBe('DRAFT-0-000')
    expect((await update(payload, issued.id, { status: 'paid' })).number).toBe('DRAFT-0-000')
    const created = await create(payload, { number: 'DRAFT-1-001', status: 'open' })
    expect((await update(payload, created.id, { notes: 'saved again' })).number).toBe('DRAFT-1-001')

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
    expect(sequenceDocs.map((doc) => doc.key).sort()).toEqual([`invoice:${year}`, 'lock:invoice-numbers'])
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
