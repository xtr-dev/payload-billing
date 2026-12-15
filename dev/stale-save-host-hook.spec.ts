// A host `afterChange` hook that writes the document it was called for (to store a computed
// value, a sync marker, a link to a file) moves that document's stored `updatedAt` on after
// Payload's own write. The save must answer with the `updatedAt` that is stored in the end:
// the admin panel's form holds what a save answers and sends it with the next save, which
// would otherwise be refused as made from an older copy, on every save after the first.
import type { CollectionAfterChangeHook, CollectionConfig, Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Rest = Awaited<ReturnType<typeof restClient>>
type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Rest

/** How the host's hook writes the document: through the Local API, or straight to the database. */
let hostWrites: 'adapter' | 'local-api' = 'local-api'

/**
 * The host's hook: after every save it stores when it derived something from the document,
 * in `metadata`, on the same document and in the same request. It hands on the document it
 * was given, as a hook does that knows nothing of `updatedAt`.
 */
const storesDerivedValue =
  (slug: 'invoices' | 'payments'): CollectionAfterChangeHook =>
  async ({ context, doc, req }) => {
    if (context.hostDerived) {
      return doc
    }
    // The hook's write is a later one than Payload's: its `updatedAt` must differ.
    await new Promise((resolve) => setTimeout(resolve, 3))
    const data = { metadata: { derivedAt: Date.now() } }
    if (hostWrites === 'adapter') {
      await req.payload.db.updateOne({ id: (doc as Doc).id, collection: slug, data, req, returning: false })
    } else {
      await req.payload.update({ id: (doc as Doc).id, collection: slug, context: { hostDerived: true }, data: data as never, req })
    }
    return doc
  }

const withHostHook = (slug: 'invoices' | 'payments') => ({
  extend: (collection: CollectionConfig): CollectionConfig => ({
    ...collection,
    hooks: { ...collection.hooks, afterChange: [...(collection.hooks?.afterChange ?? []), storesDerivedValue(slug)] },
  }),
})

beforeAll(async () => {
  const config = buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'stale-save-host-hook' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites({ invoices: withHostHook('invoices'), payments: withHostHook('payments') }),
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'stale-save-host-hook' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

const stored = (collection: 'invoices' | 'payments', id: number | string) =>
  payload.findByID({ id, collection, depth: 0 }) as unknown as Promise<Doc>

/** The fields a form sends back from what a save or a read answered. */
const held = (doc: Doc): Doc => {
  const { id: _id, createdAt: _createdAt, ...fields } = doc
  return fields as Doc
}

describe.each(['local-api', 'adapter'] as const)('a host afterChange hook that writes the same document (%s)', (writes) => {
  beforeAll(() => {
    hostWrites = writes
  })

  test('an invoice: the answer carries the stored updatedAt, and eight saves in a row from the answers all go through', async () => {
    const created = await rest('POST', '/invoices?depth=0', { ...invoiceData, status: 'draft' })
    expect(created.status).toBe(201)
    let doc = created.body.doc as Doc
    expect(doc.updatedAt).toBe((await stored('invoices', doc.id)).updatedAt)

    const changes: Record<string, unknown>[] = [
      { notes: 'one' },
      { notes: 'two' },
      { status: 'open' },
      { notes: 'three' },
      { status: 'paid' },
      { notes: 'four' },
      { status: 'open' },
      { status: 'void' },
    ]
    const answers: number[] = []
    for (const change of changes) {
      const response = await rest('PATCH', `/invoices/${doc.id}?depth=0`, { ...held(doc), ...change })
      answers.push(response.status)
      if (response.status !== 200) {
        continue
      }
      doc = response.body.doc as Doc
      expect(doc.updatedAt).toBe((await stored('invoices', doc.id)).updatedAt)
    }

    expect(answers).toEqual(changes.map(() => 200))
    const last = await stored('invoices', doc.id)
    expect([last.status, last.notes]).toEqual(['void', 'four'])
    expect(last.metadata?.derivedAt).toBeTypeOf('number')
  })

  test('a payment: the same', async () => {
    const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
    })) as unknown as Doc
    let doc = (await rest('GET', `/payments/${payment.id}?depth=0`)).body as Doc

    const answers: number[] = []
    for (const description of ['one', 'two', 'three']) {
      const response = await rest('PATCH', `/payments/${payment.id}?depth=0`, { ...held(doc), description })
      answers.push(response.status)
      if (response.status === 200) {
        doc = response.body.doc as Doc
        expect(doc.updatedAt).toBe((await stored('payments', payment.id)).updatedAt)
      }
    }

    expect(answers).toEqual([200, 200, 200])
    expect((await stored('payments', payment.id)).description).toBe('three')
  })

  test('a form that somebody else\'s save overtook is still refused', async () => {
    const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
    const form = held((await rest('GET', `/invoices/${invoice.id}?depth=0`)).body as Doc)
    expect((await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...form, notes: 'by a colleague' })).status).toBe(200)

    const response = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...form, notes: 'mine' })

    expect(response.status).toBe(409)
    expect((await stored('invoices', invoice.id)).notes).toBe('by a colleague')
  })
})
