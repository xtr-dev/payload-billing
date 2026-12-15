// An invoice and a payment point at each other, and creating an invoice with a payment writes
// the invoice into that payment. A caller of the API may only make a link between two
// documents they can read, and an invoice only to a payment that has no other invoice.
// Otherwise a customer who may create invoices could send the id of somebody else's payment
// and take it over: the payment would point at the customer's invoice, and the invoice it was
// collected for would never be marked paid.
//
// The host here lets customers work with their own documents: a payment is theirs when its
// description is their email address, an invoice when its customer snapshot carries it.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>
type Caller = { email: string; id: number | string; token: string; user: never }

let payload: Payload
let anna: Caller
let ben: Caller
let staff: Caller

const own = (field: string) => ({ req }: { req: { user?: null | Record<string, any> } }) =>
  !req.user ? false : req.user.role === 'admin' ? true : { [field]: { equals: req.user.email } }
const signedIn = ({ req }: { req: { user?: unknown } }) => Boolean(req.user)

const caller = async (name: string, role: 'admin' | 'customer'): Promise<Caller> => {
  const email = `${name}-${process.pid}-${Date.now()}@example.com`
  const created = (await payload.create({ collection: 'users', data: { email, password: 'test-password', role } as never })) as unknown as Doc
  const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })
  return { id: created.id, email, token: String(token), user: { ...created, collection: 'users' } as never }
}

beforeAll(async () => {
  const config = await buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'], saveToJWT: true }],
      },
    ],
    db: testDatabaseAdapter({ name: 'link-caller-access' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          invoices: { access: { create: signedIn, read: own('customerInfo.email'), update: own('customerInfo.email') } },
          payments: { access: { create: signedIn, read: own('description'), update: own('description') } },
        },
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'link-caller-access' })
  anna = await caller('anna', 'customer')
  ben = await caller('ben', 'customer')
  staff = await caller('staff', 'admin')
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const rest = async (who: Caller, method: 'PATCH' | 'POST', url: string, body: unknown) => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${url}`, {
      body: JSON.stringify(body),
      headers: { Authorization: `JWT ${who.token}`, 'Content-Type': 'application/json' },
      method,
    }),
  })
  return { body: (await response.json()) as { doc?: Doc; errors?: { message: string }[] }, status: response.status }
}

const message = (response: { body: { errors?: { message: string }[] } }) => response.body.errors?.[0]?.message ?? ''

const invoiceData = (owner: Caller) => ({
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: owner.email },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
  status: 'open',
})

const paymentData = (owner: Caller) => ({ amount: 5000, currency: 'EUR', description: owner.email, provider: 'test', status: 'pending' })

/** Documents made by the host's own code, which is held to none of the rules below. */
const invoiceOf = async (owner: Caller, extra: Record<string, unknown> = {}) =>
  (await payload.create({ collection: 'invoices', data: { ...invoiceData(owner), ...extra } as never })) as unknown as Doc
const paymentOf = async (owner: Caller, extra: Record<string, unknown> = {}) =>
  (await payload.create({ collection: 'payments', data: { ...paymentData(owner), ...extra } as never })) as unknown as Doc

const linkOf = (value: unknown) => (value && typeof value === 'object' ? (value as Doc).id : (value ?? null))
const invoiceOfPayment = async (id: number | string) =>
  linkOf(((await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Doc).invoice)
const paymentOfInvoice = async (id: number | string) =>
  linkOf(((await payload.findByID({ id, collection: 'invoices', depth: 0 })) as unknown as Doc).payment)

describe('an invoice that names a payment', () => {
  test('is refused over REST when the caller cannot read that payment, and the payment is left alone', async () => {
    const theirs = await paymentOf(ben)

    const created = await rest(anna, 'POST', '/invoices?depth=0', { ...invoiceData(anna), payment: theirs.id })
    expect(created.status).toBe(400)
    expect(message(created)).toContain('payment')
    expect(await invoiceOfPayment(theirs.id)).toBeNull()

    const mine = await invoiceOf(anna)
    const updated = await rest(anna, 'PATCH', `/invoices/${mine.id}?depth=0`, { payment: theirs.id })
    expect(updated.status).toBe(400)
    expect(await paymentOfInvoice(mine.id)).toBeNull()
  })

  test('is refused through the Local API with the access of the caller as well', async () => {
    const theirs = await paymentOf(ben)
    await expect(
      payload.create({ collection: 'invoices', data: { ...invoiceData(anna), payment: theirs.id } as never, overrideAccess: false, user: anna.user }),
    ).rejects.toMatchObject({ status: 400 })
    expect(await invoiceOfPayment(theirs.id)).toBeNull()
  })

  test('is refused when the payment belongs to another invoice, also for a caller who can read everything', async () => {
    const first = await invoiceOf(ben)
    const taken = await paymentOf(ben, { invoice: first.id })

    const created = await rest(staff, 'POST', '/invoices?depth=0', { ...invoiceData(anna), payment: taken.id })
    expect(created.status).toBe(400)
    expect(message(created)).toContain('another invoice')
    expect(await invoiceOfPayment(taken.id)).toBe(first.id)

    const other = await invoiceOf(anna)
    const updated = await rest(staff, 'PATCH', `/invoices/${other.id}?depth=0`, { payment: taken.id })
    expect(updated.status).toBe(400)
    expect(await paymentOfInvoice(other.id)).toBeNull()
    expect(await invoiceOfPayment(taken.id)).toBe(first.id)
  })

  test('is stored when the caller can read the payment and it has no invoice, and the payment is linked back', async () => {
    const mine = await paymentOf(anna)
    const created = await rest(anna, 'POST', '/invoices?depth=0', { ...invoiceData(anna), payment: mine.id })
    expect(created.status).toBe(201)
    expect(await invoiceOfPayment(mine.id)).toBe(created.body.doc?.id)

    // Sending the same payment again, as a form with every field does, is no new link.
    const again = await rest(anna, 'PATCH', `/invoices/${created.body.doc?.id}?depth=0`, { notes: 'checked', payment: mine.id })
    expect(again.status).toBe(200)
  })

  test("is the host's own decision from its code, whatever the payment is linked to", async () => {
    const first = await invoiceOf(ben)
    const taken = await paymentOf(ben, { invoice: first.id })
    const moved = await invoiceOf(anna, { payment: taken.id })
    expect(await invoiceOfPayment(taken.id)).toBe(moved.id)

    const second = await paymentOf(ben, { invoice: first.id })
    const allowed = (await payload.create({
      collection: 'invoices',
      context: { billingAllowStatusBack: true },
      data: { ...invoiceData(anna), payment: second.id } as never,
      overrideAccess: false,
      user: staff.user,
    })) as unknown as Doc
    expect(await invoiceOfPayment(second.id)).toBe(allowed.id)
  })
})

describe('a payment that names an invoice', () => {
  test('is refused when the caller cannot read that invoice', async () => {
    const theirs = await invoiceOf(ben)

    const created = await rest(anna, 'POST', '/payments?depth=0', { ...paymentData(anna), invoice: theirs.id })
    expect(created.status).toBe(400)
    expect(message(created)).toContain('invoice')

    const mine = await paymentOf(anna)
    const updated = await rest(anna, 'PATCH', `/payments/${mine.id}?depth=0`, { invoice: theirs.id })
    expect(updated.status).toBe(400)
    expect(await invoiceOfPayment(mine.id)).toBeNull()

    await expect(
      payload.update({ id: mine.id, collection: 'payments', data: { invoice: theirs.id } as never, overrideAccess: false, user: anna.user }),
    ).rejects.toMatchObject({ status: 400 })
  })

  test('is stored for an open invoice that records an earlier payment: a second attempt to pay it', async () => {
    const earlier = await paymentOf(anna, { status: 'failed' })
    const invoice = await invoiceOf(anna, { payment: earlier.id })

    const created = await rest(anna, 'POST', '/payments?depth=0', { ...paymentData(anna), invoice: invoice.id })
    expect(created.status).toBe(201)
    expect(await invoiceOfPayment(created.body.doc!.id)).toBe(invoice.id)
    expect(await paymentOfInvoice(invoice.id)).toBe(earlier.id)
  })

  test('is stored for an invoice the caller can read that records no other payment', async () => {
    const invoice = await invoiceOf(anna)
    const created = await rest(anna, 'POST', '/payments?depth=0', { ...paymentData(anna), invoice: invoice.id })
    expect(created.status).toBe(201)
    expect(await invoiceOfPayment(created.body.doc!.id)).toBe(invoice.id)

    const again = await rest(anna, 'PATCH', `/payments/${created.body.doc!.id}?depth=0`, { invoice: invoice.id, metadata: { seen: true } })
    expect(again.status).toBe(200)
  })

  test("is the host's own decision from its code", async () => {
    const theirs = await invoiceOf(ben)
    const mine = await paymentOf(anna)
    await payload.update({
      id: mine.id,
      collection: 'payments',
      context: { billingAllowStatusBack: true },
      data: { invoice: theirs.id } as never,
      overrideAccess: false,
      user: anna.user,
    })
    expect(await invoiceOfPayment(mine.id)).toBe(theirs.id)
  })
})
