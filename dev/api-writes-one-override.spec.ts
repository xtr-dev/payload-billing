// A host that sets `access` for one operation opens that operation and no other. Here each
// collection gets one, a different one each: staff may create payments, update invoices and
// delete refunds. The other two operations of each collection keep the default, which refuses
// every caller of the API, staff included. A customer who signed up in the same users
// collection is refused everything, the opened operations too, because the host's function
// asks for the staff role.
//
// dev/collection-access.spec.ts checks every single operation of every collection on the
// access functions themselves; this file checks three of them through REST, GraphQL and the
// Local API with `overrideAccess: false`. One Payload instance, started without a `key`, see
// dev/api-writes-default.spec.ts.
import type { Access, Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin, refundPayment } from '../src/index'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>
type Caller = { token: string; user: never }

let payload: Payload
let staff: Caller
let customer: Caller
let graphqlHandler: (request: Request) => Promise<Response>

const isStaff: Access = ({ req }) => req.user?.role === 'staff'

const caller = async (role: 'customer' | 'staff'): Promise<Caller> => {
  const email = `${role}-${process.pid}-${Date.now()}@example.com`
  const created = await payload.create({ collection: 'users', data: { email, password: 'test-password', role } as never })
  const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })
  return { token: String(token), user: { ...created, collection: 'users' } as never }
}

beforeAll(async () => {
  const config = buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['staff', 'customer'] }],
      },
    ],
    db: testDatabaseAdapter({ name: 'api-writes-one-override' }),
    email: testEmailAdapter,
    plugins: [
      billingPlugin({
        collections: {
          invoices: { access: { update: isStaff } },
          payments: { access: { create: isStaff } },
          refunds: { access: { delete: isStaff } },
        },
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })
  graphqlHandler = GRAPHQL_POST(config)
  staff = await caller('staff')
  customer = await caller('customer')
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const rest = async (who: Caller, method: 'DELETE' | 'PATCH' | 'POST', url: string, body?: unknown) => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${url}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `JWT ${who.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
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
const paymentData = { amount: 5000, currency: 'EUR', provider: 'test' }
const paymentGraphql = 'amount: 5000, currency: "EUR", provider: test'

const newPayment = async () => (await payload.create({ collection: 'payments', data: paymentData as never })) as unknown as Doc
const paidPayment = async () =>
  (await payload.update({ id: (await newPayment()).id, collection: 'payments', data: { status: 'succeeded' } as never })) as unknown as Doc
const newInvoice = async () => (await payload.create({ collection: 'invoices', data: invoiceData as never })) as unknown as Doc
/** A refund the provider refused: it holds no money, so nothing but access decides whether it can be deleted. */
const failedRefund = async () =>
  (await refundPayment(payload, { amount: 100, metadata: { testScenario: 'refund-failed' }, paymentId: (await paidPayment()).id })) as unknown as Doc
const read = async (collection: 'invoices' | 'payments' | 'refunds', id: number | string) =>
  (await payload.findByID({ id, collection, depth: 0, disableErrors: true })) as unknown as Doc | null
const asUser = (who: Caller) => ({ overrideAccess: false, user: who.user })

describe('payments: the host opened create for staff', () => {
  test('staff create a payment over REST, GraphQL and the Local API', async () => {
    const overRest = await rest(staff, 'POST', '/payments', paymentData)
    const overGraphql = await graphql(staff, `mutation { createPayment(data: { ${paymentGraphql}, status: pending }) { id status } }`)
    const local = (await payload.create({ collection: 'payments', data: paymentData as never, ...asUser(staff) })) as unknown as Doc

    expect(overRest.status).toBe(201)
    expect(overRest.body.doc.status).toBe('pending')
    expect(overGraphql.errors).toBeUndefined()
    expect(overGraphql.data?.createPayment.status).toBe('pending')
    expect(local.status).toBe('pending')
  })

  test('a customer of the same users collection cannot', async () => {
    expect((await rest(customer, 'POST', '/payments', paymentData)).status).toBe(403)
    const overGraphql = await graphql(customer, `mutation { createPayment(data: { ${paymentGraphql}, status: pending }) { id } }`)
    expect(overGraphql.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(payload.create({ collection: 'payments', data: paymentData as never, ...asUser(customer) })).rejects.toThrow(FORBIDDEN)
  })

  test('update and delete stay refused for staff', async () => {
    const payment = await newPayment()
    const id = JSON.stringify(payment.id)

    expect((await rest(staff, 'PATCH', `/payments/${payment.id}`, { status: 'succeeded' })).status).toBe(403)
    expect((await rest(staff, 'DELETE', `/payments/${payment.id}`)).status).toBe(403)
    const updated = await graphql(staff, `mutation { updatePayment(id: ${id}, data: { ${paymentGraphql}, status: succeeded }) { id } }`)
    const deleted = await graphql(staff, `mutation { deletePayment(id: ${id}) { id } }`)
    expect(updated.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(deleted.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(
      payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never, ...asUser(staff) }),
    ).rejects.toThrow(FORBIDDEN)
    await expect(payload.delete({ id: payment.id, collection: 'payments', ...asUser(staff) })).rejects.toThrow(FORBIDDEN)

    expect((await read('payments', payment.id))?.status).toBe('pending')
  })
})

describe('invoices: the host opened update for staff', () => {
  test('staff update an invoice over REST, GraphQL and the Local API', async () => {
    const invoice = await newInvoice()

    const overRest = await rest(staff, 'PATCH', `/invoices/${invoice.id}`, { notes: 'over REST' })
    expect(overRest.status).toBe(200)
    expect((await read('invoices', invoice.id))?.notes).toBe('over REST')

    const overGraphql = await graphql(
      staff,
      `mutation { updateInvoice(id: ${JSON.stringify(invoice.id)}, data: { ${invoiceGraphql}, notes: "over GraphQL" }) { notes } }`,
    )
    expect(overGraphql.errors).toBeUndefined()
    expect(overGraphql.data?.updateInvoice.notes).toBe('over GraphQL')

    const local = (await payload.update({
      id: invoice.id,
      collection: 'invoices',
      data: { notes: 'over the Local API' } as never,
      ...asUser(staff),
    })) as unknown as Doc
    expect(local.notes).toBe('over the Local API')
  })

  test('a customer of the same users collection cannot', async () => {
    const invoice = await newInvoice()

    expect((await rest(customer, 'PATCH', `/invoices/${invoice.id}`, { notes: 'mine now' })).status).toBe(403)
    const overGraphql = await graphql(
      customer,
      `mutation { updateInvoice(id: ${JSON.stringify(invoice.id)}, data: { ${invoiceGraphql}, notes: "mine now" }) { notes } }`,
    )
    expect(overGraphql.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(
      payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'mine now' } as never, ...asUser(customer) }),
    ).rejects.toThrow(FORBIDDEN)
    expect((await read('invoices', invoice.id))?.notes ?? null).toBeNull()
  })

  test('create and delete stay refused for staff', async () => {
    const draft = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'draft' } as never })) as unknown as Doc
    const id = JSON.stringify(draft.id)
    const before = (await payload.count({ collection: 'invoices' })).totalDocs

    expect((await rest(staff, 'POST', '/invoices', invoiceData)).status).toBe(403)
    expect((await rest(staff, 'DELETE', `/invoices/${draft.id}`)).status).toBe(403)
    const created = await graphql(staff, `mutation { createInvoice(data: { ${invoiceGraphql}, status: open }) { id } }`)
    const deleted = await graphql(staff, `mutation { deleteInvoice(id: ${id}) { id } }`)
    expect(created.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(deleted.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(payload.create({ collection: 'invoices', data: invoiceData as never, ...asUser(staff) })).rejects.toThrow(FORBIDDEN)
    await expect(payload.delete({ id: draft.id, collection: 'invoices', ...asUser(staff) })).rejects.toThrow(FORBIDDEN)

    expect((await payload.count({ collection: 'invoices' })).totalDocs).toBe(before)
    expect(await read('invoices', draft.id)).not.toBeNull()
  })
})

describe('refunds: the host opened delete for staff', () => {
  test('staff delete a refund over REST, GraphQL and the Local API', async () => {
    const [first, second, third] = [await failedRefund(), await failedRefund(), await failedRefund()]

    expect((await rest(staff, 'DELETE', `/refunds/${first.id}`)).status).toBe(200)
    const overGraphql = await graphql(staff, `mutation { deleteRefund(id: ${JSON.stringify(second.id)}) { id } }`)
    expect(overGraphql.errors).toBeUndefined()
    await payload.delete({ id: third.id, collection: 'refunds', ...asUser(staff) })

    expect(await read('refunds', first.id)).toBeNull()
    expect(await read('refunds', second.id)).toBeNull()
    expect(await read('refunds', third.id)).toBeNull()
  })

  test('a customer of the same users collection cannot', async () => {
    const refund = await failedRefund()

    expect((await rest(customer, 'DELETE', `/refunds/${refund.id}`)).status).toBe(403)
    const overGraphql = await graphql(customer, `mutation { deleteRefund(id: ${JSON.stringify(refund.id)}) { id } }`)
    expect(overGraphql.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(payload.delete({ id: refund.id, collection: 'refunds', ...asUser(customer) })).rejects.toThrow(FORBIDDEN)
    expect(await read('refunds', refund.id)).not.toBeNull()
  })

  test('create and update stay refused for staff', async () => {
    const payment = await paidPayment()
    const refund = await failedRefund()
    const refundData = { amount: 100, currency: 'EUR', payment: payment.id }
    const refundGraphql = `amount: 100, currency: "EUR", payment: ${JSON.stringify(payment.id)}`
    const before = (await payload.count({ collection: 'refunds' })).totalDocs

    expect((await rest(staff, 'POST', '/refunds', refundData)).status).toBe(403)
    expect((await rest(staff, 'PATCH', `/refunds/${refund.id}`, { description: 'changed' })).status).toBe(403)
    const created = await graphql(staff, `mutation { createRefund(data: { ${refundGraphql}, status: pending }) { id } }`)
    const updated = await graphql(
      staff,
      `mutation { updateRefund(id: ${JSON.stringify(refund.id)}, data: { ${refundGraphql}, description: "changed" }) { id } }`,
    )
    expect(created.errors?.[0]?.message).toMatch(FORBIDDEN)
    expect(updated.errors?.[0]?.message).toMatch(FORBIDDEN)
    await expect(payload.create({ collection: 'refunds', data: refundData as never, ...asUser(staff) })).rejects.toThrow(FORBIDDEN)
    await expect(
      payload.update({ id: refund.id, collection: 'refunds', data: { description: 'changed' } as never, ...asUser(staff) }),
    ).rejects.toThrow(FORBIDDEN)

    expect((await payload.count({ collection: 'refunds' })).totalDocs).toBe(before)
    expect((await read('refunds', refund.id))?.description ?? null).toBeNull()
    expect((await read('payments', payment.id))?.status).toBe('succeeded')
  })
})
