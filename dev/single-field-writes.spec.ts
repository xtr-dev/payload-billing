// In a few places the plugin stores one or two fields of a document that is already stored,
// around Payload's own update: the `updatedAt` that has to move on, the date of issue of an
// invoice that a host hook took out of draft, the `draft` an invoice goes back to when it could
// not be numbered, and the write that makes a refund's transaction the only one that derives
// its payment's status.
//
// Each of them must leave the rest of the document as it was. That is not a given: before
// Payload 3.47 the Postgres and SQLite adapters wrote the `data` of `payload.db.updateOne` as a
// whole row: the database refused it because the required columns were missing, and where it
// did not, the rows of every array field of the document were removed, an invoice's `items`
// among them. These tests read the document back after each such write, so they fail on any
// adapter and Payload version where a write takes more than its own fields.
import type { CollectionConfig, Payload } from 'payload'

import { testDatabaseAdapter, testUsesTransactions } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { refundPayment } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

/** Makes the invoice number series fail while it is `true`, as a series that cannot be reached would. */
const series = { failing: false }

/** A host hook that runs after the plugin's own and issues the invoice, which the plugin can only see once the invoice is stored. */
const approveLate = (collection: CollectionConfig): CollectionConfig => ({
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
})

const start = async (database: string): Promise<Payload> => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: database }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: { invoices: { extend: approveLate } },
        invoiceNumbers: {
          assign: 'finalize',
          format: ({ sequence, year }) => {
            if (series.failing) {
              throw new Error('the series cannot be reached')
            }
            return `INV-${year}-${String(sequence).padStart(4, '0')}`
          },
        },
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: database })
  instances.push(payload)
  return payload
}

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [
    { description: 'Design work', quantity: 2, unitAmount: 5000 },
    { description: 'Hosting', quantity: 1, unitAmount: 1200 },
  ],
}

const readInvoice = (payload: Payload, id: number | string) =>
  payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
const readPayment = (payload: Payload, id: number | string) =>
  payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

/** The document without the fields the write under test is meant to change. */
const apart = (doc: Doc, ...changed: string[]): Doc =>
  Object.fromEntries(Object.entries(doc).filter(([name]) => !changed.includes(name))) as Doc

/**
 * Runs `work` as a server would whose clock is `behind` milliseconds behind this one's. Its
 * write is stamped with a moment before the stored `updatedAt`, which the plugin then moves on
 * with a write of that one field.
 */
const withClockBehind = async <T>(behind: number, work: () => Promise<T>): Promise<T> => {
  const RealDate = Date
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(RealDate.now() - behind)
      } else {
        super(...(args as [number]))
      }
    }
    static override now() {
      return RealDate.now() - behind
    }
  }
  globalThis.Date = ShiftedDate as DateConstructor
  try {
    return await work()
  } finally {
    globalThis.Date = RealDate
  }
}

const paidPayment = async (payload: Payload): Promise<Doc> => {
  const created = (await payload.create({
    collection: 'payments',
    data: { amount: 5000, currency: 'EUR', description: 'Order 1001', metadata: { order: '1001' }, provider: 'test' } as never,
  })) as unknown as Doc
  await payload.update({ id: created.id, collection: 'payments', data: { status: 'succeeded' } as never })
  return readPayment(payload, created.id)
}

describe('a write of single fields leaves the rest of the document as it was', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await start('single-field-writes')
  })

  test('an invoice whose updatedAt is moved on after a write from a server with its clock behind', async () => {
    const created = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'draft' } as never })) as unknown as Doc
    const before = await readInvoice(payload, created.id)
    expect(before.items).toHaveLength(2)

    await withClockBehind(60_000, () => payload.update({ id: created.id, collection: 'invoices', data: { notes: 'from the server behind' } as never }))

    const stored = await readInvoice(payload, created.id)
    expect(Date.parse(stored.updatedAt)).toBe(Date.parse(before.updatedAt) + 1)
    expect(stored.notes).toBe('from the server behind')
    expect(apart(stored, 'notes', 'updatedAt')).toEqual(apart(before, 'notes', 'updatedAt'))
  })

  test('a payment whose updatedAt is moved on the same way', async () => {
    const before = await paidPayment(payload)

    await withClockBehind(60_000, () => payload.update({ id: before.id, collection: 'payments', data: { description: 'Order 1001, checked' } as never }))

    const stored = await readPayment(payload, before.id)
    expect(Date.parse(stored.updatedAt)).toBe(Date.parse(before.updatedAt) + 1)
    expect(stored.description).toBe('Order 1001, checked')
    expect(apart(stored, 'description', 'updatedAt')).toEqual(apart(before, 'description', 'updatedAt'))
  })

  test('an invoice that gets its date of issue after a host hook took it out of draft', async () => {
    const created = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'draft' } as never })) as unknown as Doc
    const before = await readInvoice(payload, created.id)

    const answered = (await payload.update({ id: created.id, collection: 'invoices', data: { notes: 'approved' } as never })) as unknown as Doc

    const stored = await readInvoice(payload, created.id)
    expect(stored).toMatchObject({ notes: 'approved', status: 'open' })
    expect(stored.number).toMatch(/^INV-\d{4}-\d{4}$/)
    expect(stored.issuedAt).toBeTruthy()
    expect(stored.updatedAt).toBe(answered.updatedAt)
    const changed = ['issuedAt', 'notes', 'number', 'status', 'updatedAt']
    expect(apart(stored, ...changed)).toEqual(apart(before, ...changed))
  })

  // With a transaction the failed request is rolled back as a whole; the write that puts the
  // invoice back to draft only exists where the status has been stored by then.
  test.runIf(!testUsesTransactions())('an invoice that is set back to draft because it could not be numbered', async () => {
    const created = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'draft' } as never })) as unknown as Doc
    const before = await readInvoice(payload, created.id)

    series.failing = true
    try {
      await expect(payload.update({ id: created.id, collection: 'invoices', data: { notes: 'approved' } as never })).rejects.toThrow()
    } finally {
      series.failing = false
    }

    const stored = await readInvoice(payload, created.id)
    expect(stored.status).toBe('draft')
    expect(apart(stored, 'notes', 'updatedAt')).toEqual(apart(before, 'notes', 'updatedAt'))
  })

  // The refund's request writes the payment's `updatedAt` before it sums the refunds, when it
  // runs in a transaction. SQLite has none here; single-field-writes-sqlite-transactions.spec.ts
  // is this test on SQLite with transactions.
  test('a payment that a refund makes partially refunded', async () => {
    const payment = await paidPayment(payload)
    expect(payment).toMatchObject({ amount: 5000, currency: 'EUR', description: 'Order 1001', provider: 'test', status: 'succeeded' })

    await refundPayment(payload, { amount: 2000, paymentId: payment.id })

    const stored = await readPayment(payload, payment.id)
    expect(stored.status).toBe('partially_refunded')
    // `version` counts the status changes and `refunds` lists the refund that was just made.
    const changed = ['refunds', 'status', 'updatedAt', 'version']
    expect(apart(stored, ...changed)).toEqual(apart(payment, ...changed))
  })
})
