// Rules on an invoice's number that have to hold whatever hooks the host adds to the
// collection, and for the host's own writes:
//
// - what a caller of the API may not do to `number` and `issuedAt` stays refused when a host
//   hook replaces the data object, writes another invoice with the same request, or when a
//   version is restored;
// - an invoice that is not a draft never keeps a draft's placeholder, also when a host hook
//   that runs after the plugin's sets the status;
// - a placeholder never replaces a number an invoice was issued with, unless the host says so;
// - a number cannot be removed from an invoice.
import type { CollectionConfig, Payload } from 'payload'

import { testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'

import { billingPlugin } from '../src/plugin'
import { invoiceNumberSteps } from '../src/utils/invoiceNumber'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

const start = async (
  database: string,
  invoiceNumbers: BillingPluginConfig['invoiceNumbers'],
  extend: (collection: CollectionConfig) => CollectionConfig,
): Promise<Payload> => {
  const config = await buildConfig({
    collections: [staffUsers],
    // Instances of this file stay open until it ends; closing idle Postgres connections after
    // a second keeps the file within the server's connection limit.
    db: testDatabaseAdapter({ name: database, postgres: { pool: { idleTimeoutMillis: 1000 } } }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites({ invoices: { extend } }), invoiceNumbers })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: database })
  instances.push(payload)
  return payload
}

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Test item', quantity: 1, unitAmount: 1000 }],
}

type Doc = { id: number | string; issuedAt?: null | string; number: string; status: string } & Record<string, unknown>
type AsUser = { overrideAccess: false; user: never }

/** A signed-in admin as Local API options: the call is then checked like that user's REST request. */
const adminUser = async (payload: Payload): Promise<AsUser> => {
  const user = await payload.create({
    collection: 'users',
    data: { email: `admin-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`, password: 'test-password', role: 'staff' },
  })
  return { overrideAccess: false, user: { ...user, collection: 'users' } as never }
}

const create = (payload: Payload, data: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
  payload.create({ collection: 'invoices', data: { ...invoiceData, ...data } as never, ...options }) as unknown as Promise<Doc>

const update = (payload: Payload, id: number | string, data: Record<string, unknown>, options: Record<string, unknown> = {}) =>
  payload.update({ id, collection: 'invoices', data: data as never, ...options }) as unknown as Promise<Doc>

const read = (payload: Payload, id: number | string) =>
  payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>

const counters = async (payload: Payload) => {
  const { docs } = await payload.find({ collection: 'billing-sequences' as never, limit: 100, pagination: false })
  return Object.fromEntries(
    (docs as unknown as { key: string; value: number }[]).filter((doc) => doc.key.startsWith('invoice')).map((doc) => [doc.key, doc.value]),
  )
}

const year = new Date().getUTCFullYear()
const PLACEHOLDER = /^DRAFT-/
const SERIES = new RegExp(`^INV-${year}-\\d{4}$`)

describe.each(['create', 'finalize'] as const)(
  'a host hook that replaces the data object and writes another invoice with the same request (assign: %s)',
  (assign) => {
    let payload: Payload
    let asUser: AsUser
    let other: Doc

    /**
     * What a host's audit hook can look like: it stamps another invoice with the request it
     * was called with, and hands Payload a copy of the data in place of the object it got.
     */
    const replaceAndWrite = async ({ context, data, req }: { context: Record<string, unknown>; data: unknown; req: unknown }) => {
      if (other && !context.stamping) {
        context.stamping = true
        try {
          await payload.update({ id: other.id, collection: 'invoices', data: { metadata: { at: Date.now() } } as never, req: req as never })
        } finally {
          context.stamping = false
        }
      }
      return { ...(data as object) }
    }

    test('a caller still cannot choose a number, change one, or date an invoice into another year', async () => {
      payload = await start(`host-hooks-replace-${assign}`, { assign }, (collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          beforeChange: [replaceAndWrite as never, ...(collection.hooks?.beforeChange ?? [])],
          beforeValidate: [replaceAndWrite as never, ...(collection.hooks?.beforeValidate ?? [])],
        },
        versions: { maxPerDoc: 20 },
      }))
      asUser = await adminUser(payload)
      other = await create(payload, { status: 'open' })
      const before = await counters(payload)

      await expect(create(payload, { number: 'X-1', status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
      await expect(create(payload, { number: `INV-${year + 1}-0001`, status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
      await expect(create(payload, { issuedAt: `${year - 1}-06-01T12:00:00.000Z`, status: 'open' }, asUser)).rejects.toMatchObject({ status: 400 })
      await expect(update(payload, other.id, { number: 'X-10' }, asUser)).rejects.toMatchObject({ status: 400 })

      expect(await counters(payload)).toEqual(before)
      expect((await read(payload, other.id)).number).toBe(other.number)
      // The host's own code is not held to these rules.
      expect((await create(payload, { number: 'IMPORT-1', status: 'open' })).number).toBe('IMPORT-1')
    })

    test('a caller cannot bring another number back by restoring a version', async () => {
      const invoice = await create(payload, { status: 'open' })
      // The host renumbers it, which leaves a version with the first number behind.
      await update(payload, invoice.id, { number: `MOVED-${assign}` })
      const { docs } = await payload.findVersions({ collection: 'invoices', sort: 'createdAt', where: { parent: { equals: invoice.id } } })
      const first = docs.find((version) => (version.version as unknown as Doc).number === invoice.number)
      expect(first).toBeDefined()

      await expect(payload.restoreVersion({ id: first!.id, collection: 'invoices', ...asUser })).rejects.toMatchObject({ status: 400 })

      expect((await read(payload, invoice.id)).number).toBe(`MOVED-${assign}`)
    })
  },
)

describe("assign: 'finalize' and a host hook that sets the status after the plugin's hooks have run", () => {
  let payload: Payload

  test('an invoice that a hook of the collection takes out of draft gets its number and date', async () => {
    payload = await start('host-hooks-status', { assign: 'finalize' }, (collection) => ({
      ...collection,
      fields: collection.fields.map((field) => {
        if (!('name' in field) || field.name !== 'status' || field.type !== 'select') {
          return field
        }
        return {
          ...field,
          hooks: {
            ...field.hooks,
            // Asynchronous, as a hook that asks another system for approval would be.
            beforeChange: [
              ...(field.hooks?.beforeChange ?? []),
              async ({ siblingData, value }: { siblingData: Record<string, unknown>; value?: unknown }) => {
                await new Promise((resolve) => setTimeout(resolve, 20))
                return siblingData.notes === 'approved by the field hook' ? 'open' : value
              },
            ],
          },
        }
      }),
      hooks: {
        ...collection.hooks,
        // After the plugin's own hook, which is where "spread the existing hooks" puts it.
        beforeChange: [
          ...(collection.hooks?.beforeChange ?? []),
          ({ data }: { data: Record<string, unknown> }) => {
            if (data.notes === 'approved') {
              data.status = 'open'
            }
            if (data.notes === 'paid in the shop') {
              data.status = 'paid'
            }
            return data
          },
        ],
      },
    }))
    const draft = await create(payload, { status: 'draft' })
    expect(draft.number).toMatch(PLACEHOLDER)

    const saved = await update(payload, draft.id, { notes: 'approved' })

    expect(saved).toMatchObject({ status: 'open' })
    expect(saved.number).toMatch(SERIES)
    expect(saved.issuedAt).toBeTruthy()
    const stored = await read(payload, draft.id)
    expect(stored).toMatchObject({ issuedAt: saved.issuedAt, number: saved.number, status: 'open' })
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 1 })
  })

  test('also when the invoice is created that way, paid at once, or opened by a hook of the status field', async () => {
    const created = await create(payload, { notes: 'approved', status: 'draft' })
    expect(created.status).toBe('open')
    expect(created.number).toMatch(SERIES)
    expect((await read(payload, created.id)).issuedAt).toBeTruthy()

    const paid = await update(payload, (await create(payload, { status: 'draft' })).id, { notes: 'paid in the shop' })
    expect(paid.status).toBe('paid')
    expect(paid.number).toMatch(SERIES)

    const byField = await update(payload, (await create(payload, { status: 'draft' })).id, { notes: 'approved by the field hook' })
    expect(byField.status).toBe('open')
    const stored = await read(payload, byField.id)
    expect(stored.number).toMatch(SERIES)
    expect(stored.issuedAt).toBeTruthy()

    // Four invoices issued, four numbers, each used once.
    expect(await counters(payload)).toEqual({ [`invoice:${year}`]: 4 })
  })
})

describe("assign: 'finalize', a host hook that sets the status late, and a series that cannot give a number", () => {
  test('the request fails and the invoice is a draft afterwards, not an issued invoice without a number', async () => {
    let failing = false
    const payload = await start(
      'host-hooks-status-fails',
      {
        assign: 'finalize',
        format: ({ sequence, year: ofYear }) => {
          if (failing) {
            throw new Error('the series cannot be reached')
          }
          return `INV-${ofYear}-${String(sequence).padStart(4, '0')}`
        },
      },
      (collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          beforeChange: [
            ...(collection.hooks?.beforeChange ?? []),
            ({ data }: { data: Record<string, unknown> }) => {
              if (data.notes === 'approved') {
                data.status = 'open'
              }
              return data
            },
          ],
        },
      }),
    )
    const draft = await create(payload, { status: 'draft' })

    failing = true
    await expect(update(payload, draft.id, { notes: 'approved' })).rejects.toThrow()
    failing = false

    const stored = await read(payload, draft.id)
    expect(stored.status).toBe('draft')
    expect(stored.number).toMatch(PLACEHOLDER)
    expect(stored.issuedAt ?? null).toBeNull()

    // And it can be issued once the series is back.
    const saved = await update(payload, draft.id, { notes: 'approved' })
    expect(saved.status).toBe('open')
    expect(saved.number).toMatch(SERIES)
  })
})

describe('a number an invoice was issued with', () => {
  let payload: Payload

  test('is not replaced by the placeholder of a document that was read before the invoice was issued', async () => {
    payload = await start('host-hooks-stale', { assign: 'finalize' }, (collection) => collection)
    const draft = await create(payload, { status: 'draft' })
    // The host reads the draft, and another request issues it before the host saves.
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...read1 } = await read(payload, draft.id)
    const issued = await update(payload, draft.id, { status: 'open' })
    expect(issued.number).toMatch(SERIES)

    await expect(update(payload, draft.id, { ...read1, notes: 'saved by a job' })).rejects.toMatchObject({
      message: expect.stringContaining(issued.number),
      status: 409,
    })

    expect(await read(payload, draft.id)).toMatchObject({ number: issued.number, status: 'open' })
    // The same save without the stale number goes through.
    expect((await update(payload, draft.id, { notes: 'saved by a job' })).notes).toBe('saved by a job')
  })

  test('can be given up by the host in so many words', async () => {
    const issued = await update(payload, (await create(payload, { status: 'draft' })).id, { status: 'open' })

    const released = await update(
      payload,
      issued.id,
      { issuedAt: null, number: 'DRAFT-1700000000000-001', status: 'draft' },
      { context: { billingReleaseInvoiceNumber: true } },
    )

    expect(released).toMatchObject({ number: 'DRAFT-1700000000000-001', status: 'draft' })

    // Not while the invoice keeps another status: it would be an issued invoice without a number.
    const other = await update(payload, (await create(payload, { status: 'draft' })).id, { status: 'open' })
    await expect(
      update(payload, other.id, { number: 'DRAFT-1700000000000-002' }, { context: { billingReleaseInvoiceNumber: true } }),
    ).rejects.toMatchObject({ status: 400 })
    expect((await read(payload, other.id)).number).toBe(other.number)
  })

  test('cannot be removed, by a caller or by the host', async () => {
    const asUser = await adminUser(payload)
    const issued = await update(payload, (await create(payload, { status: 'draft' })).id, { status: 'open' })

    await expect(update(payload, issued.id, { number: null }, asUser)).rejects.toMatchObject({ status: 400 })
    await expect(update(payload, issued.id, { number: '' })).rejects.toMatchObject({ status: 400 })

    expect((await read(payload, issued.id)).number).toBe(issued.number)
  })
})

// Postgres cannot keep drafts of this collection: the status field's enum and the enum Payload
// adds for the draft state get the same name.
describe.runIf(testAdapterName() !== 'postgres')('a host that keeps drafts in versions of invoices', () => {
  test('a draft save cannot clear the number, and the invoice can still be saved and paid afterwards', async () => {
    const payload = await start('host-hooks-drafts', undefined, (collection) => ({ ...collection, versions: { drafts: true } }))
    const asUser = await adminUser(payload)
    const invoice = await create(payload, { status: 'open' })

    await expect(update(payload, invoice.id, { number: null }, { ...asUser, draft: true })).rejects.toMatchObject({ status: 400 })

    expect((await update(payload, invoice.id, { notes: 'x' }, asUser)).notes).toBe('x')
    // What the payment flow does when a payment for the invoice succeeds.
    const paid = await update(payload, invoice.id, { status: 'paid' })
    expect(paid).toMatchObject({ number: invoice.number, status: 'paid' })
  })
})

describe('a series with exactly as many numbers in use as one request steps over', () => {
  const LIMIT = 40
  const realLimit = invoiceNumberSteps.limit

  afterAll(() => {
    invoiceNumberSteps.limit = realLimit
  })

  test('gives the next create the first free number', async () => {
    invoiceNumberSteps.limit = LIMIT
    const payload = await start('host-hooks-steps', undefined, (collection) => collection)
    const pad = (sequence: number) => `INV-${year}-${String(sequence).padStart(4, '0')}`
    for (let sequence = 1; sequence <= LIMIT; sequence += 1) {
      await create(payload, { number: pad(sequence), status: 'open' })
    }

    expect((await create(payload, { status: 'open' })).number).toBe(pad(LIMIT + 1))
  })
})
