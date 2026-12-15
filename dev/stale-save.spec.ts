// A form that was opened before a payment arrived and is saved after it. The save carries the
// invoice (or the payment) as it was when the form was opened, the old status included. It
// must not undo what the payment recorded: the provider was told that its message arrived and
// does not send it again.
//
// Two rules, tested here through REST, GraphQL, a bulk update and the Local API:
// - a save that sends another `updatedAt` than the stored one is refused with a 409;
// - `paid` (invoice) and `succeeded`, `partially_refunded`, `refunded` (payment) are left only
//   by a caller who sends the current `updatedAt`, or by the host's own code.
import type { Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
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
let graphql: (query: string) => Promise<{ data?: Record<string, any>; errors?: { message: string }[] }>

beforeAll(async () => {
  const config = buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'stale-save' }),
    email: testEmailAdapter,
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'stale-save' })
  rest = await restClient(payload)
  const email = `graphql-${process.pid}-${Date.now()}@example.com`
  await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as never })
  const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })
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

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

const readInvoice = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

/** What the admin panel's edit form holds and sends back: the document as read over REST. */
const form = async (collection: 'invoices' | 'payments', id: number | string): Promise<Doc> => {
  const { id: _id, createdAt: _createdAt, ...fields } = (await rest('GET', `/${collection}/${id}?depth=0`)).body as Doc
  return fields as Doc
}

/**
 * An open invoice with a pending payment, the two forms as an admin has them open at that
 * moment, and then the provider's message: the payment succeeded and the invoice is paid.
 */
const paidAfterFormsWereOpened = async () => {
  const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
  const payment = (await payload.create({
    collection: 'payments',
    data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
  })) as unknown as Doc
  const invoiceForm = await form('invoices', invoice.id)
  const paymentForm = await form('payments', payment.id)
  // A stored `updatedAt` has milliseconds; the payment must not arrive in the same one.
  await new Promise((resolve) => setTimeout(resolve, 5))
  await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })
  return { invoice, invoiceForm, payment, paymentForm }
}

const expectStillPaid = async (invoice: Doc, payment: Doc) => {
  const storedInvoice = await readInvoice(invoice.id)
  const storedPayment = await readPayment(payment.id)
  expect(storedPayment.status).toBe('succeeded')
  expect(storedInvoice.status).toBe('paid')
  expect(storedInvoice.paidAt).toBeTruthy()
  expect(String(storedInvoice.payment)).toBe(String(payment.id))
}

const message = (response: { body: { errors?: { message: string }[] } }) => response.body.errors?.[0]?.message ?? ''

describe('a form opened before the payment and saved after it', () => {
  test('REST, the invoice form with its updatedAt: 409, and the invoice stays paid', async () => {
    const { invoice, invoiceForm, payment } = await paidAfterFormsWereOpened()

    const response = await rest('PATCH', `/invoices/${invoice.id}`, { ...invoiceForm, notes: 'called the customer' })

    expect(response.status).toBe(409)
    expect(message(response)).toMatch(/changed after you opened it.*Reload/)
    await expectStillPaid(invoice, payment)
    expect((await readInvoice(invoice.id)).notes ?? null).toBeNull()
  })

  test('REST, a note only with the old updatedAt: 409 as well', async () => {
    const { invoice, invoiceForm, payment } = await paidAfterFormsWereOpened()

    const response = await rest('PATCH', `/invoices/${invoice.id}`, { notes: 'a note', updatedAt: invoiceForm.updatedAt })

    expect(response.status).toBe(409)
    await expectStillPaid(invoice, payment)
  })

  test('REST, the payment form with its updatedAt: 409, and the payment stays succeeded', async () => {
    const { invoice, payment, paymentForm } = await paidAfterFormsWereOpened()

    const response = await rest('PATCH', `/payments/${payment.id}`, { ...paymentForm, description: 'checked' })

    expect(response.status).toBe(409)
    expect(message(response)).toMatch(/payment was changed after you opened it/)
    await expectStillPaid(invoice, payment)
  })

  test('REST, the forms without updatedAt (a client of your own): the old status is refused with a 400', async () => {
    const { invoice, invoiceForm, payment, paymentForm } = await paidAfterFormsWereOpened()
    const { updatedAt: _invoiceUpdatedAt, ...invoiceFields } = invoiceForm
    const { updatedAt: _paymentUpdatedAt, ...paymentFields } = paymentForm

    const invoiceSave = await rest('PATCH', `/invoices/${invoice.id}`, { ...invoiceFields, notes: 'called the customer' })
    const paymentSave = await rest('PATCH', `/payments/${payment.id}`, { ...paymentFields, description: 'checked' })

    expect(invoiceSave.status).toBe(400)
    expect(message(invoiceSave)).toMatch(/invoice is paid.*updatedAt/)
    expect(paymentSave.status).toBe(400)
    expect(message(paymentSave)).toMatch(/payment is succeeded.*updatedAt/)
    await expectStillPaid(invoice, payment)
  })

  test('REST, a client that sends only paidAt: null or payment: null: 400', async () => {
    const { invoice, payment } = await paidAfterFormsWereOpened()

    expect((await rest('PATCH', `/invoices/${invoice.id}`, { paidAt: null })).status).toBe(400)
    expect((await rest('PATCH', `/invoices/${invoice.id}`, { payment: null })).status).toBe(400)
    await expectStillPaid(invoice, payment)
  })

  test('GraphQL: the old updatedAt is a 409, the old status without updatedAt is refused', async () => {
    const { invoice, invoiceForm, payment } = await paidAfterFormsWereOpened()
    const id = JSON.stringify(invoice.id)

    // GraphQL's update input asks for the required fields again.
    const whole =
      'currency: "EUR", items: [{ description: "Design work", quantity: 1, unitAmount: 5000 }], ' +
      'customerInfo: { name: "Jane Doe", email: "jane@example.com" }, ' +
      'billingAddress: { city: "Example City", country: "NL", line1: "1 Example Street", postalCode: "1234AB" }'
    const stale = await graphql(
      `mutation { updateInvoice(id: ${id}, data: { ${whole}, notes: "a note", updatedAt: ${JSON.stringify(invoiceForm.updatedAt)} }) { status } }`,
    )
    const carried = await graphql(`mutation { updateInvoice(id: ${id}, data: { ${whole}, notes: "a note", status: open }) { status } }`)
    const paymentBack = await graphql(
      `mutation { updatePayment(id: ${JSON.stringify(payment.id)}, data: { amount: ${String(invoice.amount)}, currency: "EUR", provider: test, status: pending }) { status } }`,
    )

    expect(stale.errors?.[0]?.message).toMatch(/changed after you opened it/)
    expect(carried.errors?.[0]?.message).toMatch(/invoice is paid/)
    expect(paymentBack.errors?.[0]?.message).toMatch(/payment is succeeded/)
    await expectStillPaid(invoice, payment)
  })

  test('a bulk update that sets open or pending does not take a paid invoice or a succeeded payment back', async () => {
    const { invoice, payment } = await paidAfterFormsWereOpened()

    const invoices = await rest('PATCH', `/invoices?where[id][equals]=${invoice.id}`, { status: 'open' })
    const payments = await rest('PATCH', `/payments?where[id][equals]=${payment.id}`, { status: 'pending' })

    expect(invoices.body.docs ?? []).toHaveLength(0)
    expect(JSON.stringify(invoices.body.errors)).toMatch(/invoice is paid/)
    expect(payments.body.docs ?? []).toHaveLength(0)
    expect(JSON.stringify(payments.body.errors)).toMatch(/payment is succeeded/)
    await expectStillPaid(invoice, payment)
  })

  test('the Local API with overrideAccess: false is held to both rules', async () => {
    const { invoice, invoiceForm, payment } = await paidAfterFormsWereOpened()
    // With the collection the user signed in to, which the plugin's access rules read and which
    // the oldest supported Payload (3.37) leaves out of a document that was read with `find`.
    const user = { ...(await payload.find({ collection: 'users', limit: 1 })).docs[0], collection: 'users' as const }
    const asUser = (data: Record<string, unknown>, context?: Record<string, unknown>) =>
      payload.update({ id: invoice.id, collection: 'invoices', context, data: data as never, overrideAccess: false, user })

    await expect(asUser({ notes: 'a note', updatedAt: invoiceForm.updatedAt })).rejects.toMatchObject({ status: 409 })
    await expect(asUser({ status: 'open' })).rejects.toMatchObject({ status: 400 })
    await expectStillPaid(invoice, payment)

    // The host says for this one update that the invoice may leave `paid`.
    const reopened = (await asUser({ status: 'open' }, { billingAllowStatusBack: true })) as unknown as Doc
    expect(reopened.status).toBe('open')
  })
})

describe('a deliberate change on the document as it is now', () => {
  test('REST: a reloaded form saves, and reopening a paid invoice with the current updatedAt goes through', async () => {
    const { invoice, payment } = await paidAfterFormsWereOpened()

    const reloaded = await form('invoices', invoice.id)
    const noted = await rest('PATCH', `/invoices/${invoice.id}`, { ...reloaded, notes: 'paid by transfer' })
    expect(noted.status).toBe(200)
    await expectStillPaid(invoice, payment)

    // The answer of a save is what the form holds afterwards; the next save is made from it.
    const reopened = await rest('PATCH', `/invoices/${invoice.id}`, { ...reloaded, notes: 'paid by transfer', status: 'open', updatedAt: noted.body.doc?.updatedAt })
    expect(reopened.status).toBe(200)
    expect((await readInvoice(invoice.id)).status).toBe('open')
  })

  test('REST: a payment is set back with the current updatedAt, not without', async () => {
    const { payment } = await paidAfterFormsWereOpened()

    expect((await rest('PATCH', `/payments/${payment.id}`, { status: 'failed' })).status).toBe(400)
    const current = await form('payments', payment.id)
    const response = await rest('PATCH', `/payments/${payment.id}`, { status: 'failed', updatedAt: current.updatedAt })

    // Whether a succeeded payment may become failed is the status rule's business, not this
    // one's: the answer is no longer the refusal for a status that was carried along.
    expect(message(response)).not.toMatch(/updatedAt/)
  })

  test('the host\'s own code (Local API) reopens a paid invoice and sets a payment back as before', async () => {
    const { invoice } = await paidAfterFormsWereOpened()

    const reopened = (await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'open' } as never })) as unknown as Doc

    expect(reopened.status).toBe('open')
  })

  test('saves of an invoice that is not paid, and forward changes, need no updatedAt', async () => {
    const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc

    expect((await rest('PATCH', `/invoices/${invoice.id}`, { notes: 'a note' })).status).toBe(200)
    expect((await rest('PATCH', `/invoices/${invoice.id}`, { status: 'void' })).status).toBe(200)
    expect((await rest('PATCH', `/invoices/${invoice.id}`, { status: 'paid' })).status).toBe(200)
    // On a paid invoice: a note without a status, and the status it has sent back.
    expect((await rest('PATCH', `/invoices/${invoice.id}`, { notes: 'another note' })).status).toBe(200)
    expect((await rest('PATCH', `/invoices/${invoice.id}`, { notes: 'a third', status: 'paid' })).status).toBe(200)
  })

  test('a save that sends a newer updatedAt than the stored one is refused like an older one', async () => {
    const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc

    const response = await rest('PATCH', `/invoices/${invoice.id}`, { notes: 'a note', updatedAt: new Date(Date.now() + 60_000).toISOString() })

    expect(response.status).toBe(409)
    expect((await readInvoice(invoice.id)).notes ?? null).toBeNull()
  })
})
