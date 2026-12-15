// A host that sets no `access` at all: payments, invoices and refunds can be read through the
// API by users of the admin collection, and nobody can create, update or delete them there.
// Every path into Payload's access control is tried (REST, GraphQL, the Local API with
// `overrideAccess: false`), as a user of the admin collection, who is the most that the default
// could ever allow.
//
// The second half shows what does not go through access control and so keeps working with no
// `access` set: the host's own Local API calls, the test provider's endpoints, `refundPayment`,
// `syncPaymentFromProvider`, the refund sweeps, the expiry of pending payments and the upgrade
// steps. The provider webhooks, the refund jobs and the scheduled tasks have spec files of
// their own, whose configs set no `access` either.
//
// One Payload instance for the whole file, started without a `key`: Payload's REST and GraphQL
// handlers find the instance by its config, and the oldest supported Payload keeps one instance
// per process.
import type { Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import {
  billingPlugin,
  expirePendingPayments,
  linkRecordedPayments,
  processPendingRefunds,
  refundPayment,
  removeStoredPaymentRefunds,
  repairUnreadableInvoiceFigures,
  syncOpenRefunds,
  syncPaymentFromProvider,
  trimInvoiceNumbers,
} from '../src/index'
import { useBillingPlugin } from '../src/plugin/index'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>
type Slug = 'invoices' | 'payments' | 'refunds'

let payload: Payload
let token: string
let staff: never

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}
const invoiceGraphql =
  'currency: "EUR", items: [{ description: "Design work", quantity: 1, unitAmount: 5000 }], ' +
  'customerInfo: { name: "Jane Doe", email: "jane@example.com" }, ' +
  'billingAddress: { city: "Example City", country: "NL", line1: "1 Example Street", postalCode: "1234AB" }'

const rest = async (method: 'DELETE' | 'GET' | 'PATCH' | 'POST', url: string, body?: unknown, signedIn = true) => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${url}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(signedIn ? { Authorization: `JWT ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      method,
    }),
  })
  return { body: (await response.json()) as Record<string, any>, status: response.status }
}

let graphql: (query: string) => Promise<{ data?: Record<string, any>; errors?: { message: string }[] }>

beforeAll(async () => {
  const config = buildConfig({
    // No collection of the host's own, so Payload adds its default `users` collection, which is
    // then the admin collection: the smallest host there is.
    collections: [],
    db: testDatabaseAdapter({ name: 'api-writes-default' }),
    email: testEmailAdapter,
    plugins: [billingPlugin({ providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
  const email = `staff-${process.pid}-${Date.now()}@example.com`
  const created = await payload.create({ collection: 'users', data: { email, password: 'test-password' } as never })
  staff = { ...created, collection: 'users' } as never
  token = String((await payload.login({ collection: 'users', data: { email, password: 'test-password' } })).token)
  graphql = async (query) => {
    const response = await GRAPHQL_POST(config)(
      new Request('http://localhost:3000/api/graphql', {
        body: JSON.stringify({ query }),
        headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
        method: 'POST',
      }),
    )
    return (await response.json()) as never
  }
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

// The host's own code: the Local API, which overrides access unless told otherwise.
const newPayment = async (data: Record<string, unknown> = {}) =>
  (await payload.create({ collection: 'payments', data: { amount: 5000, currency: 'EUR', provider: 'test', ...data } as never })) as unknown as Doc
const paidPayment = async () => {
  const payment = await newPayment()
  return (await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })) as unknown as Doc
}
const newInvoice = async () => (await payload.create({ collection: 'invoices', data: invoiceData as never })) as unknown as Doc
const read = async (collection: Slug, id: number | string) =>
  (await payload.findByID({ id, collection, depth: 0, disableErrors: true })) as unknown as Doc | null
const count = async (collection: Slug) => (await payload.count({ collection })).totalDocs

/** One document of each collection, and what a caller would send to create or change one. */
const subjects: Record<Slug, {
  createBody: () => Promise<Record<string, unknown>>
  createGraphql: () => Promise<string>
  existing: () => Promise<Doc>
  mutation: string
  updateBody: Record<string, unknown>
  updateGraphql: (doc: Doc) => string
  updatedField: string
}> = {
  invoices: {
    createBody: () => Promise.resolve(invoiceData),
    // GraphQL's create input asks for `status`, which REST fills in from the default.
    createGraphql: () => Promise.resolve(`${invoiceGraphql}, status: open`),
    existing: newInvoice,
    mutation: 'Invoice',
    updateBody: { notes: 'changed by the caller' },
    updateGraphql: () => `${invoiceGraphql}, notes: "changed by the caller"`,
    updatedField: 'notes',
  },
  payments: {
    createBody: () => Promise.resolve({ amount: 5000, currency: 'EUR', provider: 'test' }),
    createGraphql: () => Promise.resolve('amount: 5000, currency: "EUR", provider: test, status: pending'),
    existing: () => newPayment(),
    mutation: 'Payment',
    updateBody: { description: 'changed by the caller' },
    updateGraphql: () => 'amount: 5000, currency: "EUR", provider: test, description: "changed by the caller"',
    updatedField: 'description',
  },
  refunds: {
    createBody: async () => ({ amount: 100, currency: 'EUR', payment: (await paidPayment()).id }),
    createGraphql: async () => `amount: 100, currency: "EUR", status: pending, payment: ${JSON.stringify((await paidPayment()).id)}`,
    existing: async () => (await refundPayment(payload, { amount: 100, paymentId: (await paidPayment()).id })) as unknown as Doc,
    mutation: 'Refund',
    updateBody: { description: 'changed by the caller' },
    updateGraphql: (doc) =>
      `amount: 100, currency: "EUR", payment: ${JSON.stringify(typeof doc.payment === 'object' ? doc.payment.id : doc.payment)}, description: "changed by the caller"`,
    updatedField: 'description',
  },
}

const slugs = Object.keys(subjects) as Slug[]
const FORBIDDEN = /not allowed to perform this action/i

describe.each(slugs)('%s, with no access set by the host, as a user of the admin collection', (slug) => {
  const subject = subjects[slug]

  test('create is refused over REST', async () => {
    const body = await subject.createBody()
    const before = await count(slug)
    const response = await rest('POST', `/${slug}`, body)
    expect(response.status).toBe(403)
    expect(await count(slug)).toBe(before)
  })

  test('create is refused over GraphQL', async () => {
    const data = await subject.createGraphql()
    const before = await count(slug)
    const response = await graphql(`mutation { create${subject.mutation}(data: { ${data} }) { id } }`)
    expect(response.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(await count(slug)).toBe(before)
  })

  test('create is refused through the Local API with overrideAccess: false', async () => {
    const data = await subject.createBody()
    const before = await count(slug)
    await expect(payload.create({ collection: slug, data: data as never, overrideAccess: false, user: staff })).rejects.toThrow(FORBIDDEN)
    expect(await count(slug)).toBe(before)
  })

  test('update is refused over REST, by id and in bulk', async () => {
    const doc = await subject.existing()
    const byId = await rest('PATCH', `/${slug}/${doc.id}`, subject.updateBody)
    const bulk = await rest('PATCH', `/${slug}?where[id][equals]=${doc.id}`, subject.updateBody)
    expect(byId.status).toBe(403)
    expect(bulk.status).toBe(403)
    expect((await read(slug, doc.id))?.[subject.updatedField] ?? null).toBeNull()
  })

  test('update is refused over GraphQL', async () => {
    const doc = await subject.existing()
    const response = await graphql(
      `mutation { update${subject.mutation}(id: ${JSON.stringify(doc.id)}, data: { ${subject.updateGraphql(doc)} }) { id } }`,
    )
    expect(response.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect((await read(slug, doc.id))?.[subject.updatedField] ?? null).toBeNull()
  })

  test('update is refused through the Local API with overrideAccess: false', async () => {
    const doc = await subject.existing()
    await expect(
      payload.update({ id: doc.id, collection: slug, data: subject.updateBody as never, overrideAccess: false, user: staff }),
    ).rejects.toThrow(FORBIDDEN)
    expect((await read(slug, doc.id))?.[subject.updatedField] ?? null).toBeNull()
  })

  test('delete is refused over REST, by id and in bulk', async () => {
    const doc = await subject.existing()
    const byId = await rest('DELETE', `/${slug}/${doc.id}`)
    const bulk = await rest('DELETE', `/${slug}?where[id][equals]=${doc.id}`)
    expect(byId.status).toBe(403)
    expect(bulk.status).toBe(403)
    expect(await read(slug, doc.id)).not.toBeNull()
  })

  test('delete is refused over GraphQL', async () => {
    const doc = await subject.existing()
    const response = await graphql(`mutation { delete${subject.mutation}(id: ${JSON.stringify(doc.id)}) { id } }`)
    expect(response.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(await read(slug, doc.id)).not.toBeNull()
  })

  test('delete is refused through the Local API with overrideAccess: false', async () => {
    const doc = await subject.existing()
    await expect(payload.delete({ id: doc.id, collection: slug, overrideAccess: false, user: staff })).rejects.toThrow(FORBIDDEN)
    expect(await read(slug, doc.id)).not.toBeNull()
  })

  test('reads still work over REST, GraphQL and the Local API with overrideAccess: false', async () => {
    const doc = await subject.existing()

    const list = await rest('GET', `/${slug}?limit=1`)
    const one = await rest('GET', `/${slug}/${doc.id}`)
    const queried = await graphql(`{ ${subject.mutation}(id: ${JSON.stringify(doc.id)}) { id } }`)
    const local = (await payload.findByID({ id: doc.id, collection: slug, overrideAccess: false, user: staff })) as unknown as Doc

    expect(list.status).toBe(200)
    expect(list.body.totalDocs).toBeGreaterThan(0)
    expect(one.status).toBe(200)
    expect(one.body.id).toBe(doc.id)
    expect(queried.data?.[subject.mutation]?.id).toBe(doc.id)
    expect(local.id).toBe(doc.id)
  })

  test('what the admin panel asks about the collection: read yes, create, update and delete no', async () => {
    const access = await rest('GET', '/access')
    const permissions = access.body.collections?.[slug]
    // Payload leaves a denied operation out of the answer from 3.x on some versions and says
    // `{ permission: false }` on others; `true` is the only thing that would show a button.
    const allowed = (operation: string) => permissions?.[operation] === true || permissions?.[operation]?.permission === true
    expect(allowed('read')).toBe(true)
    expect(allowed('create')).toBe(false)
    expect(allowed('update')).toBe(false)
    expect(allowed('delete')).toBe(false)
  })

  test('somebody who is not signed in can do nothing, reads included', async () => {
    const doc = await subject.existing()
    expect((await rest('GET', `/${slug}/${doc.id}`, undefined, false)).status).toBe(403)
    expect((await rest('POST', `/${slug}`, await subject.createBody(), false)).status).toBe(403)
    expect((await rest('PATCH', `/${slug}/${doc.id}`, subject.updateBody, false)).status).toBe(403)
    expect((await rest('DELETE', `/${slug}/${doc.id}`, undefined, false)).status).toBe(403)
    expect(await read(slug, doc.id)).not.toBeNull()
  })
})

describe('what keeps working with no access set by the host', () => {
  test("the host's own code creates, updates and deletes all three through the Local API", async () => {
    const invoice = await newInvoice()
    const payment = await paidPayment()
    const refund = (await payload.create({
      collection: 'refunds',
      data: { amount: 100, currency: 'EUR', payment: payment.id } as never,
    })) as unknown as Doc

    const noted = (await payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'from the host' } as never })) as unknown as Doc
    const described = (await payload.update({ id: refund.id, collection: 'refunds', data: { description: 'from the host' } as never })) as unknown as Doc
    expect(payment.status).toBe('succeeded')
    expect(noted.notes).toBe('from the host')
    expect(described.description).toBe('from the host')

    const draft = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'draft' } as never })) as unknown as Doc
    const unpaid = await newPayment()
    await payload.delete({ id: refund.id, collection: 'refunds' })
    await payload.delete({ id: draft.id, collection: 'invoices' })
    await payload.delete({ id: unpaid.id, collection: 'payments' })
    expect(await read('refunds', refund.id)).toBeNull()
    expect(await read('invoices', draft.id)).toBeNull()
    expect(await read('payments', unpaid.id)).toBeNull()
  })

  test.each([
    ['a signed-in user', true],
    ['nobody signed in', false],
  ])("the test provider's checkout settles a payment and its invoice, called by %s", async (_who, signedIn) => {
    const invoice = await newInvoice()
    const payment = await newPayment({ invoice: invoice.id })

    const response = await rest(
      'POST',
      '/payload-billing/test/process',
      { method: 'ideal', paymentId: payment.providerId, scenarioId: 'instant-success' },
      signedIn,
    )
    expect(response.status).toBe(200)
    expect(response.body.success).toBe(true)

    await vi.waitFor(async () => expect((await read('payments', payment.id))?.status).toBe('succeeded'), { interval: 100, timeout: 15_000 })
    await vi.waitFor(async () => expect((await read('invoices', invoice.id))?.status).toBe('paid'), { interval: 100, timeout: 15_000 })
  })

  test('refundPayment refunds, and the test provider settles a processing refund through its endpoint', async () => {
    const whole = await refundPayment(payload, { paymentId: (await paidPayment()).id })
    expect(whole.status).toBe('succeeded')

    const payment = await paidPayment()
    const processing = await refundPayment(payload, { metadata: { testScenario: 'refund-processing' }, paymentId: payment.id })
    expect(processing.status).toBe('processing')
    const settled = await rest('POST', '/payload-billing/test/refund', { outcome: 'succeeded', refundId: processing.providerId })
    expect(settled.status).toBe(200)
    expect((await read('refunds', processing.id))?.status).toBe('succeeded')
    expect((await read('payments', payment.id))?.status).toBe('refunded')
  })

  test('the refund sweeps send a reserved refund and look at the open ones', async () => {
    const payment = await paidPayment()
    const reserved = (await payload.create({
      collection: 'refunds',
      data: { amount: 100, currency: 'EUR', payment: payment.id } as never,
    })) as unknown as Doc
    expect(reserved.status).toBe('pending')

    const sent = await processPendingRefunds(payload)
    expect(sent.map((refund) => refund.id)).toContain(reserved.id)
    expect((await read('refunds', reserved.id))?.status).toBe('succeeded')
    await expect(syncOpenRefunds(payload)).resolves.toBeDefined()
  })

  test('syncPaymentFromProvider stores what the provider reports', async () => {
    const payment = await newPayment()
    const provider = useBillingPlugin(payload)!.config.providers!.find((candidate) => candidate?.key === 'test')!
    provider.syncPayment = async (instance, _config, doc) => {
      await instance.update({ id: doc.id, collection: 'payments', data: { status: 'succeeded' } as never })
      return true
    }
    try {
      expect((await syncPaymentFromProvider(payload, payment.id)).status).toBe('succeeded')
    } finally {
      delete provider.syncPayment
    }
  })

  test('the expiry of pending payments and the upgrade steps run', async () => {
    await expect(expirePendingPayments(payload, { afterHours: 24 })).resolves.toBeDefined()
    await expect(removeStoredPaymentRefunds(payload)).resolves.toBeTypeOf('number')
    for (const step of [repairUnreadableInvoiceFigures, trimInvoiceNumbers, linkRecordedPayments]) {
      await expect(step.run(payload)).resolves.toBeTypeOf('number')
    }
  })
})
