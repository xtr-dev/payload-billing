// A host that turns on versions for the billing collections. Reading versions has an access
// function of its own in Payload (`readVersions`), and one that is missing means "any signed-in
// user", of any auth collection. The plugin therefore gives it a default: versions are read by
// whoever may read the documents.
//
// - payments: the host sets no access. Versions are for users of the admin collection, like the
//   documents; a member of another auth collection and somebody not signed in get nothing.
// - invoices: the host's `read` returns a query (staff read all, a customer their own). The
//   same rule decides which versions a caller gets, without the host repeating it.
// - refunds: the host's `read` reaches the customer through two relationships (the refund's
//   payment, its invoice). The rule for the versions follows those as well.
//
// A `readVersions` of the host's own replaces all of this; dev/collection-access.spec.ts holds
// that on the access functions.
//
// Restoring a version writes the document, so it follows `update` access.
//
// One Payload instance, started without a `key`, see dev/api-writes-default.spec.ts.
import type { Access, CollectionConfig, Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin, refundPayment } from '../src/index'
import { testProvider } from '../src/providers/test'
import { staffUsers } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>
type Caller = { id: number | string; token: string; user: never }

const isStaff: Access = ({ req }) => req.user?.collection === 'users' && req.user.role === 'staff'
const staffOrOwner = (customerPath: string): Access => ({ req }) => {
  if (!req.user || req.user.collection !== 'users') return false
  if (req.user.role === 'staff') return true
  return { [customerPath]: { equals: req.user.id } }
}
const withVersions = (collection: CollectionConfig): CollectionConfig => ({ ...collection, versions: { maxPerDoc: 0 } })

let payload: Payload
let staff: Caller
let anna: Caller
let ben: Caller
let member: Caller
let graphqlHandler: (request: Request) => Promise<Response>

const caller = async (collection: 'customers' | 'users', name: string, role?: 'customer' | 'staff'): Promise<Caller> => {
  // `customers` is a collection of this file's config, which the generated types do not list.
  const slug = collection as 'users'
  const email = `${name}-${process.pid}-${Date.now()}@example.com`
  const created = await payload.create({ collection: slug, data: { email, password: 'test-password', ...(role ? { role } : {}) } as never })
  const { token } = await payload.login({ collection: slug, data: { email, password: 'test-password' } })
  return { id: created.id, token: String(token), user: { ...created, collection } as never }
}

beforeAll(async () => {
  const config = buildConfig({
    admin: { user: 'users' },
    collections: [staffUsers, { slug: 'customers', auth: true, fields: [] }],
    db: testDatabaseAdapter({ name: 'versions-access' }),
    email: testEmailAdapter,
    plugins: [
      billingPlugin({
        collections: {
          invoices: { access: { read: staffOrOwner('customer'), update: isStaff }, extend: withVersions },
          payments: { extend: withVersions },
          refunds: { access: { read: staffOrOwner('payment.invoice.customer') }, extend: withVersions },
        },
        customerRelationSlug: 'users',
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
  graphqlHandler = GRAPHQL_POST(config)
  staff = await caller('users', 'staff', 'staff')
  anna = await caller('users', 'anna', 'customer')
  ben = await caller('users', 'ben', 'customer')
  member = await caller('customers', 'member')
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const rest = async (who: Caller | null, method: 'GET' | 'POST', url: string) => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${url}`, {
      headers: who ? { Authorization: `JWT ${who.token}` } : {},
      method,
    }),
  })
  return { body: (await response.json()) as Record<string, any>, status: response.status }
}

const graphql = async (who: Caller, query: string) => {
  const response = await graphqlHandler(
    new Request('http://localhost:3000/api/graphql', {
      body: JSON.stringify({ query }),
      headers: { Authorization: `JWT ${who.token}`, 'Content-Type': 'application/json' },
      method: 'POST',
    }),
  )
  return (await response.json()) as { data?: Record<string, any>; errors?: { message: string }[] }
}

const FORBIDDEN = /not allowed to perform this action/i

/** An invoice of the customer with two versions: as created, and with another note. */
const invoiceOf = async (customer: Caller) => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customer: customer.id,
      customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
      items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
      notes: 'first version',
      status: 'open',
    } as never,
  })) as unknown as Doc
  await payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'second version' } as never })
  return invoice
}
const payment = async () =>
  (await payload.create({ collection: 'payments', data: { amount: 5000, currency: 'EUR', provider: 'test' } as never })) as unknown as Doc
const versionsOf = async (collection: 'invoices' | 'payments' | 'refunds', id: number | string) =>
  (await payload.findVersions({ collection, depth: 0, limit: 50, where: { parent: { equals: id } } })).docs as unknown as Doc[]
/** The ids of the documents whose versions a list of versions holds. */
const parents = (docs: Doc[] | undefined) => [...new Set((docs ?? []).map((version) => String(typeof version.parent === 'object' ? version.parent.id : version.parent)))]

describe('payments, no access set by the host: versions follow the default of read', () => {
  test('a user of the admin collection reads the versions over REST, GraphQL and the Local API', async () => {
    const doc = await payment()
    const [version] = await versionsOf('payments', doc.id)

    const list = await rest(anna, 'GET', `/payments/versions?depth=0&where[parent][equals]=${doc.id}`)
    const one = await rest(anna, 'GET', `/payments/versions/${version.id}`)
    const queried = await graphql(anna, `{ versionsPayments(where: { parent: { equals: ${JSON.stringify(doc.id)} } }) { totalDocs } }`)
    const local = await payload.findVersions({ collection: 'payments', overrideAccess: false, user: anna.user, where: { parent: { equals: doc.id } } })

    expect(list.status).toBe(200)
    expect(list.body.totalDocs).toBe(1)
    expect(one.status).toBe(200)
    expect(queried.data?.versionsPayments.totalDocs).toBe(1)
    expect(local.totalDocs).toBe(1)
  })

  test('a member of another auth collection reads no version: list, by id, GraphQL, Local API', async () => {
    const doc = await payment()
    const [version] = await versionsOf('payments', doc.id)

    expect((await rest(member, 'GET', '/payments/versions')).status).toBe(403)
    expect((await rest(member, 'GET', `/payments/versions/${version.id}`)).status).toBe(403)
    const list = await graphql(member, '{ versionsPayments { totalDocs } }')
    const one = await graphql(member, `{ versionPayment(id: ${JSON.stringify(version.id)}) { id } }`)
    expect(list.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(one.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(payload.findVersions({ collection: 'payments', overrideAccess: false, user: member.user })).rejects.toThrow(FORBIDDEN)
    await expect(payload.findVersionByID({ id: String(version.id), collection: 'payments', overrideAccess: false, user: member.user })).rejects.toThrow(FORBIDDEN)
  })

  test('somebody who is not signed in reads no version', async () => {
    const doc = await payment()
    const [version] = await versionsOf('payments', doc.id)
    expect((await rest(null, 'GET', '/payments/versions')).status).toBe(403)
    expect((await rest(null, 'GET', `/payments/versions/${version.id}`)).status).toBe(403)
  })

  test('restoring a version is refused for everyone, like every update through the API', async () => {
    const doc = await payment()
    await payload.update({ id: doc.id, collection: 'payments', data: { description: 'changed' } as never })
    const first = (await versionsOf('payments', doc.id)).find((version) => version.version.description !== 'changed')!

    expect((await rest(staff, 'POST', `/payments/versions/${first.id}`)).status).toBe(403)
    const overGraphql = await graphql(staff, `mutation { restoreVersionPayment(id: ${JSON.stringify(first.id)}) { id } }`)
    expect(overGraphql.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(payload.restoreVersion({ id: String(first.id), collection: 'payments', overrideAccess: false, user: staff.user })).rejects.toThrow(FORBIDDEN)
    expect(((await payload.findByID({ id: doc.id, collection: 'payments', depth: 0 })) as unknown as Doc).description).toBe('changed')
  })
})

describe("invoices, the host's read returns a query: the same rule decides the versions", () => {
  test('a customer gets the versions of their own invoices and of no other', async () => {
    const mine = await invoiceOf(anna)
    const theirs = await invoiceOf(ben)
    const [theirVersion] = await versionsOf('invoices', theirs.id)
    const [myVersion] = await versionsOf('invoices', mine.id)

    const list = await rest(anna, 'GET', '/invoices/versions?depth=0&limit=100')
    expect(list.status).toBe(200)
    expect(parents(list.body.docs)).toContain(String(mine.id))
    expect(parents(list.body.docs)).not.toContain(String(theirs.id))
    expect(list.body.docs.every((version: Doc) => String(version.version.customer) === String(anna.id))).toBe(true)

    expect((await rest(anna, 'GET', `/invoices/versions/${myVersion.id}`)).status).toBe(200)
    expect([403, 404]).toContain((await rest(anna, 'GET', `/invoices/versions/${theirVersion.id}`)).status)

    const asked = await rest(anna, 'GET', `/invoices/versions?depth=0&where[parent][equals]=${theirs.id}`)
    expect(asked.body.totalDocs).toBe(0)

    const queried = await graphql(anna, '{ versionsInvoices(limit: 100) { docs { parent { id } } } }')
    expect(parents(queried.data?.versionsInvoices.docs)).toContain(String(mine.id))
    expect(parents(queried.data?.versionsInvoices.docs)).not.toContain(String(theirs.id))
    const single = await graphql(anna, `{ versionInvoice(id: ${JSON.stringify(theirVersion.id)}) { id } }`)
    expect(single.data?.versionInvoice ?? null).toBeNull()

    const local = await payload.findVersions({ collection: 'invoices', depth: 0, limit: 100, overrideAccess: false, user: anna.user })
    expect(parents(local.docs as unknown as Doc[])).not.toContain(String(theirs.id))
  })

  test('staff get every version, a member of another auth collection none', async () => {
    const mine = await invoiceOf(anna)
    const theirs = await invoiceOf(ben)

    const list = await rest(staff, 'GET', '/invoices/versions?depth=0&limit=200')
    expect(parents(list.body.docs)).toEqual(expect.arrayContaining([String(mine.id), String(theirs.id)]))
    expect((await rest(member, 'GET', '/invoices/versions')).status).toBe(403)
  })

  test('restoring a version follows update access: staff can, a customer cannot restore even their own', async () => {
    const mine = await invoiceOf(anna)
    const first = (await versionsOf('invoices', mine.id)).find((version) => version.version.notes === 'first version')!

    expect((await rest(anna, 'POST', `/invoices/versions/${first.id}`)).status).toBe(403)
    const overGraphql = await graphql(anna, `mutation { restoreVersionInvoice(id: ${JSON.stringify(first.id)}) { id } }`)
    expect(overGraphql.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(((await payload.findByID({ id: mine.id, collection: 'invoices', depth: 0 })) as unknown as Doc).notes).toBe('second version')

    expect((await rest(staff, 'POST', `/invoices/versions/${first.id}`)).status).toBe(200)
    expect(((await payload.findByID({ id: mine.id, collection: 'invoices', depth: 0 })) as unknown as Doc).notes).toBe('first version')
  })
})

describe("refunds, the host's read follows relationships to the customer: so do the versions", () => {
  const refundFor = async (customer: Caller) => {
    const invoice = await invoiceOf(customer)
    const paid = (await payload.create({
      collection: 'payments',
      data: { amount: 5000, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'succeeded' } as never,
    })) as unknown as Doc
    return (await refundPayment(payload, { amount: 100, paymentId: paid.id })) as unknown as Doc
  }

  test('a customer gets the versions of the refunds of their own invoices and of no other', async () => {
    const mine = await refundFor(anna)
    const theirs = await refundFor(ben)
    const [theirVersion] = await versionsOf('refunds', theirs.id)

    const list = await rest(anna, 'GET', '/refunds/versions?depth=0&limit=100')
    expect(list.status).toBe(200)
    expect(parents(list.body.docs)).toContain(String(mine.id))
    expect(parents(list.body.docs)).not.toContain(String(theirs.id))
    expect([403, 404]).toContain((await rest(anna, 'GET', `/refunds/versions/${theirVersion.id}`)).status)

    const all = await rest(staff, 'GET', '/refunds/versions?depth=0&limit=200')
    expect(parents(all.body.docs)).toEqual(expect.arrayContaining([String(mine.id), String(theirs.id)]))
    expect((await rest(member, 'GET', '/refunds/versions')).status).toBe(403)
    expect((await rest(null, 'GET', '/refunds/versions')).status).toBe(403)
  })
})
