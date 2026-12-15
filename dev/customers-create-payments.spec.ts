// The config that UPGRADING.md and docs/configuration.md give to a host whose customers create
// payments over REST from the browser: `create` on payments is open to customers for pending
// payments only, staff do the rest. This file holds what those pages say such a customer can
// and cannot do, so that the config in the documentation is one that was run.
//
// The customers sign up in the admin collection, next to staff, which is the kind of site the
// plugin's default of refusing every write through the API is there for.
import type { Access, Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { billingPlugin } from '../src/index'
import { testProvider } from '../src/providers/test'
import { staffUsers } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>
type Caller = { id: number | string; token: string }

// The functions below are the ones of the documentation, word for word.
const isStaff: Access = ({ req }) => req.user?.collection === 'users' && req.user.role === 'staff'

const staffOrPendingOnly: Access = ({ req, data }) => {
  if (req.user?.collection !== 'users') return false
  if (req.user.role === 'staff') return true
  return !data || data.status === undefined || data.status === 'pending'
}

const staffOrOwner = (customerPath: string): Access => ({ req }) => {
  if (req.user?.collection !== 'users') return false
  if (req.user.role === 'staff') return true
  return { [customerPath]: { equals: req.user.id } }
}

let payload: Payload
let anna: Caller
let ben: Caller
let staff: Caller
let member: Caller

const caller = async (name: string, role: 'customer' | 'staff'): Promise<Caller> => {
  const email = `${name}-${process.pid}-${Date.now()}@example.com`
  const created = await payload.create({ collection: 'users', data: { email, password: 'test-password', role } as never })
  const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })
  return { id: created.id, token: String(token) }
}

beforeAll(async () => {
  const config = buildConfig({
    // A second auth collection, as a host has for members, partners or API clients. Its users
    // are no customers of the shop, and the access functions must not take them for one.
    collections: [staffUsers, { slug: 'members', auth: true, fields: [] }],
    db: testDatabaseAdapter({ name: 'customers-create-payments' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          invoices: { access: { create: isStaff, read: staffOrOwner('customer'), update: isStaff } },
          payments: { access: { create: staffOrPendingOnly, read: staffOrOwner('invoice.customer'), update: isStaff } },
          refunds: { access: { create: isStaff, read: isStaff, update: isStaff } },
        },
        customerRelationSlug: 'users',
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
  anna = await caller('anna', 'customer')
  ben = await caller('ben', 'customer')
  staff = await caller('staff', 'staff')
  const email = `member-${process.pid}-${Date.now()}@example.com`
  // `members` is a collection of this file's config, which the generated types do not list.
  const members = 'members' as 'users'
  const created = await payload.create({ collection: members, data: { email, password: 'test-password' } as never })
  member = { id: created.id, token: String((await payload.login({ collection: members, data: { email, password: 'test-password' } })).token) }
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const rest = async (who: Caller | null, method: 'DELETE' | 'GET' | 'PATCH' | 'POST', url: string, body?: unknown) => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${url}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(who ? { Authorization: `JWT ${who.token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      method,
    }),
  })
  return { body: (await response.json()) as Record<string, any>, status: response.status }
}

const invoiceFor = async (customer: Caller) =>
  (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customer: customer.id,
      customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
      items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
      status: 'open',
    } as never,
  })) as unknown as Doc
const invoiceStatus = async (id: number | string) => ((await payload.findByID({ id, collection: 'invoices', depth: 0 })) as unknown as Doc).status
const paymentsOf = async (invoice: Doc) => (await payload.count({ collection: 'payments', where: { invoice: { equals: invoice.id } } })).totalDocs
const payment = (invoice: Doc, more: Record<string, unknown> = {}) => ({ amount: 5000, currency: 'EUR', invoice: invoice.id, provider: 'test', ...more })
const fieldErrors = (response: { body: Record<string, any> }) =>
  ((response.body.errors?.[0]?.data?.errors ?? []) as { path: string }[]).map((error) => error.path)

describe('a customer who may create pending payments', () => {
  test('creates a payment for an invoice of their own, pays it at the provider, and the invoice is paid', async () => {
    const invoice = await invoiceFor(anna)

    const created = await rest(anna, 'POST', '/payments', payment(invoice))
    expect(created.status).toBe(201)
    expect(created.body.doc.status).toBe('pending')
    expect(created.body.doc.checkoutUrl).toContain('/payload-billing/test/payment/')

    const paid = await rest(null, 'POST', '/payload-billing/test/process', {
      method: 'ideal',
      paymentId: created.body.doc.providerId,
      scenarioId: 'instant-success',
    })
    expect(paid.status).toBe(200)
    await vi.waitFor(async () => expect(await invoiceStatus(invoice.id)).toBe('paid'), { interval: 100, timeout: 15_000 })
    // And reads it back, as the payment of an invoice of their own
    expect((await rest(anna, 'GET', `/payments/${created.body.doc.id}?depth=0`)).body.status).toBe('succeeded')
  })

  test('an explicit status of pending is allowed, any other status is refused and stores nothing', async () => {
    const invoice = await invoiceFor(anna)

    for (const status of ['succeeded', 'processing', 'refunded', 'partially_refunded', 'failed', 'canceled']) {
      expect((await rest(anna, 'POST', '/payments', payment(invoice, { status }))).status).toBe(403)
    }
    expect(await paymentsOf(invoice)).toBe(0)
    expect(await invoiceStatus(invoice.id)).toBe('open')

    expect((await rest(anna, 'POST', '/payments', payment(invoice, { status: 'pending' }))).status).toBe(201)
    expect(await invoiceStatus(invoice.id)).toBe('open')
  })

  test("cannot create a payment for another customer's invoice", async () => {
    const theirs = await invoiceFor(ben)

    const other = await rest(anna, 'POST', '/payments', payment(theirs))
    expect(other.status).toBe(400)
    expect(fieldErrors(other)).toEqual(['invoice'])
    expect(await paymentsOf(theirs)).toBe(0)
  })

  test('cannot update or delete a payment, their own included, nor read another customer\'s', async () => {
    const invoice = await invoiceFor(anna)
    const created = await rest(anna, 'POST', '/payments', payment(invoice))
    const id = created.body.doc.id
    const theirs = (await payload.create({ collection: 'payments', data: payment(await invoiceFor(ben)) as never })) as unknown as Doc

    expect((await rest(anna, 'PATCH', `/payments/${id}`, { status: 'succeeded' })).status).toBe(403)
    expect((await rest(anna, 'PATCH', `/payments?where[id][equals]=${id}`, { status: 'succeeded' })).status).toBe(403)
    expect((await rest(anna, 'DELETE', `/payments/${id}`)).status).toBe(403)
    expect([403, 404]).toContain((await rest(anna, 'GET', `/payments/${theirs.id}`)).status)

    expect(((await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Doc).status).toBe('pending')
    expect(await invoiceStatus(invoice.id)).toBe('open')
  })

  test('cannot write invoices or refunds', async () => {
    const invoice = await invoiceFor(anna)
    const paid = (await payload.create({ collection: 'payments', data: payment(invoice) as never })) as unknown as Doc
    await payload.update({ id: paid.id, collection: 'payments', data: { status: 'succeeded' } as never })

    expect((await rest(anna, 'PATCH', `/invoices/${invoice.id}`, { status: 'void' })).status).toBe(403)
    expect((await rest(anna, 'DELETE', `/invoices/${invoice.id}`)).status).toBe(403)
    expect((await rest(anna, 'POST', '/invoices', { currency: 'EUR', customer: anna.id, items: [] })).status).toBe(403)
    expect((await rest(anna, 'POST', '/refunds', { amount: 5000, currency: 'EUR', payment: paid.id })).status).toBe(403)
    expect((await rest(anna, 'GET', '/refunds')).status).toBe(403)
    expect((await payload.count({ collection: 'refunds' })).totalDocs).toBe(0)
  })

  test('chooses the amount: a payment for less than the invoice is collected and leaves the invoice unpaid', async () => {
    const invoice = await invoiceFor(anna)

    const created = await rest(anna, 'POST', '/payments', payment(invoice, { amount: 1 }))
    expect(created.status).toBe(201)
    await rest(null, 'POST', '/payload-billing/test/process', { method: 'ideal', paymentId: created.body.doc.providerId, scenarioId: 'instant-success' })
    await vi.waitFor(
      async () => expect(((await payload.findByID({ id: created.body.doc.id, collection: 'payments', depth: 0 })) as unknown as Doc).status).toBe('succeeded'),
      { interval: 100, timeout: 15_000 },
    )
    expect(await invoiceStatus(invoice.id)).toBe('open')
  })

  test('a user of another auth collection creates nothing, with or without an invoice, and reads nothing', async () => {
    const invoice = await invoiceFor(anna)
    const before = (await payload.count({ collection: 'payments' })).totalDocs

    expect((await rest(member, 'POST', '/payments', { amount: 5000, currency: 'EUR', provider: 'test' })).status).toBe(403)
    expect((await rest(member, 'POST', '/payments', { amount: 5000, currency: 'EUR', provider: 'test', status: 'pending' })).status).toBe(403)
    expect((await rest(member, 'POST', '/payments', payment(invoice))).status).toBe(403)
    expect((await rest(member, 'GET', '/payments')).status).toBe(403)
    expect((await rest(member, 'GET', '/invoices')).status).toBe(403)
    expect((await payload.count({ collection: 'payments' })).totalDocs).toBe(before)
  })

  test('somebody who is not signed in creates nothing', async () => {
    const invoice = await invoiceFor(anna)
    expect((await rest(null, 'POST', '/payments', payment(invoice))).status).toBe(403)
    expect(await paymentsOf(invoice)).toBe(0)
  })
})

describe('staff, with the same config', () => {
  test('create with any status, update, and are refused delete, which the host did not open', async () => {
    const invoice = await invoiceFor(anna)

    const created = await rest(staff, 'POST', '/payments', payment(invoice, { status: 'succeeded' }))
    expect(created.status).toBe(201)
    expect(await invoiceStatus(invoice.id)).toBe('paid')

    const noted = await rest(staff, 'PATCH', `/payments/${created.body.doc.id}`, { description: 'paid in cash' })
    expect(noted.status).toBe(200)
    expect((await rest(staff, 'DELETE', `/payments/${created.body.doc.id}`)).status).toBe(403)
    expect((await rest(staff, 'DELETE', `/invoices/${invoice.id}`)).status).toBe(403)
  })
})
