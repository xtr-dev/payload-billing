// A payment settles its invoice at two moments only: when its status becomes `succeeded`,
// and when the plugin stores a provider's report that it succeeded (also a repeated report).
// A save that merely carries `status: 'succeeded'` along, as every save of the admin panel's
// payment form does, settles nothing. Otherwise an ordinary save of that form would mark an
// invoice paid again that somebody had reopened on purpose, or pay a second invoice the
// payment was pointed at.
//
// What a collected payment records (the invoice it was collected for, the amount) cannot be
// changed by a caller of the API at all, and a payment with a refund that went through
// cannot be set back to `succeeded`.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { applyPaymentStatus, updateInvoiceOnPaymentSuccess } from '../src/providers/utils'
import type { BillingPluginConfig } from '../src/plugin/config'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

const pluginConfig: BillingPluginConfig = { collections: withStaffWrites(), providers: [testProvider({ enabled: true })] }

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'payment-settles-on-change' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin(pluginConfig)],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'payment-settles-on-change' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const invoiceData = (unitAmount = 5000) => ({
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount }],
})

const readInvoice = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

/** What the admin panel's edit form holds and sends back: the document as read over REST. */
const form = async (collection: 'invoices' | 'payments', id: number | string): Promise<Doc> => {
  const { id: _id, createdAt: _createdAt, ...fields } = (await rest('GET', `/${collection}/${id}?depth=0`)).body as Doc
  return fields as Doc
}

const openInvoice = async (unitAmount?: number) =>
  (await payload.create({ collection: 'invoices', data: { ...invoiceData(unitAmount), status: 'open' } as never })) as unknown as Doc

/** An invoice that its payment has paid, as a provider's first report leaves the two. */
const paidInvoiceWithPayment = async (unitAmount?: number) => {
  const invoice = await openInvoice(unitAmount)
  const payment = (await payload.create({
    collection: 'payments',
    data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
  })) as unknown as Doc
  await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })
  expect((await readInvoice(invoice.id)).status).toBe('paid')
  return { invoice, payment }
}

/** What a provider's report of a succeeded payment does, as the webhook handlers do it. */
const providerReports = async (payment: Doc) => {
  const outcome = await applyPaymentStatus(payload, payment.id, 'succeeded', { provider: 'test', raw: {}, timestamp: new Date().toISOString() }, pluginConfig)
  if (outcome === 'updated') {
    await updateInvoiceOnPaymentSuccess(payload, (await readPayment(payment.id)) as never, pluginConfig)
  }
  return outcome
}

/** An admin sets the invoice to `status` from a page that is up to date. */
const setInvoiceStatus = async (invoice: Doc, status: string) => {
  const current = await form('invoices', invoice.id)
  const response = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { status, updatedAt: current.updatedAt })
  expect(response.status).toBe(200)
  expect((await readInvoice(invoice.id)).status).toBe(status)
}

const message = (response: { body: { errors?: { message: string }[] } }) => response.body.errors?.[0]?.message ?? ''

const user = async () => {
  const found = (await payload.find({ collection: 'users', limit: 1 })).docs[0] as unknown as Doc
  return { ...found, collection: 'users' } as never
}

describe('a succeeded payment pointed at another invoice', () => {
  test('is refused for a caller of the API, with and without the status in the body, and pays no second invoice', async () => {
    const { invoice: first, payment } = await paidInvoiceWithPayment()
    const second = await openInvoice()

    for (const extra of [{ status: 'succeeded' }, {}]) {
      const current = await form('payments', payment.id)
      const response = await rest('PATCH', `/payments/${payment.id}?depth=0`, { ...extra, invoice: second.id, updatedAt: current.updatedAt })

      expect(response.status).toBe(400)
      expect(message(response)).toMatch(/invoice of a succeeded payment cannot be changed/)
    }

    expect(String((await readPayment(payment.id)).invoice)).toBe(String(first.id))
    expect((await readInvoice(second.id)).status).toBe('open')
    expect((await readInvoice(second.id)).payment ?? null).toBeNull()
    expect((await readInvoice(first.id)).status).toBe('paid')
  })

  test('is refused together with a raised amount, and the amount alone as well', async () => {
    const { invoice: small, payment } = await paidInvoiceWithPayment(10)
    const large = await openInvoice(5000)
    const current = await form('payments', payment.id)

    const both = await rest('PATCH', `/payments/${payment.id}`, { amount: large.amount, invoice: large.id, status: 'succeeded', updatedAt: current.updatedAt })
    const amountOnly = await rest('PATCH', `/payments/${payment.id}`, { amount: large.amount, updatedAt: current.updatedAt })

    expect(both.status).toBe(400)
    expect(amountOnly.status).toBe(400)
    expect(message(amountOnly)).toMatch(/amount of a succeeded payment cannot be changed/)
    expect((await readPayment(payment.id)).amount).toBe(small.amount)
    expect((await readInvoice(large.id)).status).toBe('open')
  })

  test('is refused for a partially refunded and a refunded payment too', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const other = await openInvoice()
    await payload.create({ collection: 'refunds', data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: `re_part_${payment.id}`, status: 'succeeded' } as never })
    expect((await readPayment(payment.id)).status).toBe('partially_refunded')
    expect((await rest('PATCH', `/payments/${payment.id}`, { invoice: other.id })).status).toBe(400)

    await payload.create({ collection: 'refunds', data: { amount: invoice.amount - 1000, currency: 'EUR', payment: payment.id, providerId: `re_rest_${payment.id}`, status: 'succeeded' } as never })
    expect((await readPayment(payment.id)).status).toBe('refunded')
    expect((await rest('PATCH', `/payments/${payment.id}`, { invoice: other.id })).status).toBe(400)
    expect((await rest('PATCH', `/payments/${payment.id}`, { amount: 1 })).status).toBe(400)
  })

  test('the whole form saved back with the invoice and amount it has is no change', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const current = await form('payments', payment.id)

    const response = await rest('PATCH', `/payments/${payment.id}?depth=0`, { ...current, description: 'checked' })

    expect(response.status).toBe(200)
    expect((await readPayment(payment.id)).description).toBe('checked')
    expect(String((await readPayment(payment.id)).invoice)).toBe(String(invoice.id))
  })

  test('a form opened before another change is told to reload, not that the invoice cannot be changed', async () => {
    const { payment } = await paidInvoiceWithPayment()
    const second = await openInvoice()
    const held = await form('payments', payment.id)
    await payload.update({ id: payment.id, collection: 'payments', data: { description: 'changed meanwhile' } as never })

    const response = await rest('PATCH', `/payments/${payment.id}`, { ...held, invoice: second.id })

    expect(response.status).toBe(409)
    expect(message(response)).toMatch(/Reload it/)
  })

  test('a payment that was not collected can still be pointed at another invoice and have its amount changed', async () => {
    const first = await openInvoice()
    const second = await openInvoice(7000)
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: first.amount, currency: 'EUR', invoice: first.id, provider: 'test', status: 'pending' } as never,
    })) as unknown as Doc

    const response = await rest('PATCH', `/payments/${payment.id}?depth=0`, { amount: second.amount, invoice: second.id })

    expect(response.status).toBe(200)
    expect(String((await readPayment(payment.id)).invoice)).toBe(String(second.id))
    expect((await readPayment(payment.id)).amount).toBe(second.amount)
  })

  test("the host's own code can do it once the first invoice no longer records the payment, and that does not pay the other invoice either", async () => {
    const { invoice: first, payment } = await paidInvoiceWithPayment()
    const second = await openInvoice()

    // A payment stays with the invoice that records it, for the host's code as well.
    await expect(
      payload.update({ id: payment.id, collection: 'payments', data: { invoice: second.id, status: 'succeeded' } as never }),
    ).rejects.toMatchObject({ status: 400 })
    await payload.update({ id: first.id, collection: 'invoices', data: { payment: null } as never })

    await payload.update({ id: payment.id, collection: 'payments', data: { invoice: second.id, status: 'succeeded' } as never })

    expect(String((await readPayment(payment.id)).invoice)).toBe(String(second.id))
    expect((await readInvoice(second.id)).status).toBe('open')
    expect((await readInvoice(first.id)).status).toBe('paid')

    // With access control on, the host says for which update it allows it.
    const third = await openInvoice()
    const refusedUpdate = payload.update({ id: payment.id, collection: 'payments', data: { invoice: third.id } as never, overrideAccess: false, user: await user() })
    await expect(refusedUpdate).rejects.toMatchObject({ status: 400 })
    await payload.update({
      id: payment.id,
      collection: 'payments',
      context: { billingAllowStatusBack: true },
      data: { amount: 9000, invoice: third.id } as never,
      overrideAccess: false,
      user: await user(),
    })
    expect(String((await readPayment(payment.id)).invoice)).toBe(String(third.id))
    expect((await readPayment(payment.id)).amount).toBe(9000)
    expect((await readInvoice(third.id)).status).toBe('open')
  })
})

describe('an invoice that was reopened on purpose', () => {
  test.each(['open', 'draft'])('stays %s when the payment form is saved afterwards, with the status it always sends', async (status) => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await setInvoiceStatus(invoice, status)

    const held = await form('payments', payment.id)
    expect(held.status).toBe('succeeded')
    const saved = await rest('PATCH', `/payments/${payment.id}?depth=0`, { ...held, description: 'a note' })
    const again = await rest('PATCH', `/payments/${payment.id}?depth=0`, { status: 'succeeded', updatedAt: saved.body.doc?.updatedAt })

    expect([saved.status, again.status]).toEqual([200, 200])
    expect((await readInvoice(invoice.id)).status).toBe(status)
  })

  test("stays open when the host's own code writes the status the payment already has", async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await setInvoiceStatus(invoice, 'open')

    await payload.update({ id: payment.id, collection: 'payments', data: { description: 'synced', status: 'succeeded' } as never })

    expect((await readInvoice(invoice.id)).status).toBe('open')
  })

  test('is paid again when the provider reports the payment again', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await setInvoiceStatus(invoice, 'open')

    expect(await providerReports(payment)).toBe('updated')

    const stored = await readInvoice(invoice.id)
    expect(stored.status).toBe('paid')
    expect(String(stored.payment)).toBe(String(payment.id))
  })

  test("is paid again by the plugin's status write alone, without the step after it", async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await setInvoiceStatus(invoice, 'open')

    await applyPaymentStatus(payload, payment.id, 'succeeded', { provider: 'test', raw: {}, timestamp: new Date().toISOString() }, pluginConfig)

    expect((await readInvoice(invoice.id)).status).toBe('paid')
  })

  test('is paid again when the status of its payment changes to succeeded', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await setInvoiceStatus(invoice, 'open')
    const current = await form('payments', payment.id)
    const failed = await rest('PATCH', `/payments/${payment.id}?depth=0`, { status: 'failed', updatedAt: current.updatedAt })
    expect(failed.status).toBe(200)
    expect((await readInvoice(invoice.id)).status).toBe('open')

    const succeeded = await rest('PATCH', `/payments/${payment.id}?depth=0`, { status: 'succeeded', updatedAt: failed.body.doc?.updatedAt })

    expect(succeeded.status).toBe(200)
    expect((await readInvoice(invoice.id)).status).toBe('paid')
  })
})

describe('a payment with refunds that went through', () => {
  const refund = (payment: Doc, amount: number, status = 'succeeded') =>
    payload.create({
      collection: 'refunds',
      data: { amount, currency: 'EUR', payment: payment.id, providerId: `re_${payment.id}_${amount}_${status}`, status } as never,
    })

  test('cannot be set back to succeeded by a caller of the API, and its reopened invoice stays open', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await refund(payment, invoice.amount)
    expect((await readPayment(payment.id)).status).toBe('refunded')
    await setInvoiceStatus(invoice, 'open')
    const current = await form('payments', payment.id)

    const response = await rest('PATCH', `/payments/${payment.id}`, { status: 'succeeded', updatedAt: current.updatedAt })

    expect(response.status).toBe(400)
    expect(message(response)).toMatch(/cannot be set back to succeeded.*add up to 5000 of its amount of 5000/)
    expect((await readPayment(payment.id)).status).toBe('refunded')
    expect((await readInvoice(invoice.id)).status).toBe('open')
  })

  // A part of the money went back: `succeeded` would say that all of it is there, and the
  // change of status would mark a reopened invoice paid again for the full amount.
  test('a partially refunded payment cannot either, and its reopened invoice stays open', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await refund(payment, 1000)
    expect((await readPayment(payment.id)).status).toBe('partially_refunded')
    await setInvoiceStatus(invoice, 'open')
    const current = await form('payments', payment.id)

    const response = await rest('PATCH', `/payments/${payment.id}`, { status: 'succeeded', updatedAt: current.updatedAt })

    expect(response.status).toBe(400)
    expect(message(response)).toMatch(/cannot be set back to succeeded.*add up to 1000 of its amount of 5000/)
    expect((await readPayment(payment.id)).status).toBe('partially_refunded')
    expect((await readInvoice(invoice.id)).status).toBe('open')
  })

  test('a payment whose only refund did not go through, and one marked refunded by hand without refunds, can', async () => {
    const partly = await paidInvoiceWithPayment()
    await refund(partly.payment, 1000, 'failed')
    await payload.update({ id: partly.payment.id, collection: 'payments', data: { status: 'partially_refunded' } as never })
    const partlyForm = await form('payments', partly.payment.id)
    expect((await rest('PATCH', `/payments/${partly.payment.id}`, { status: 'succeeded', updatedAt: partlyForm.updatedAt })).status).toBe(200)

    const byHand = await paidInvoiceWithPayment()
    await payload.update({ id: byHand.payment.id, collection: 'payments', data: { status: 'refunded' } as never })
    const byHandForm = await form('payments', byHand.payment.id)
    expect((await rest('PATCH', `/payments/${byHand.payment.id}`, { status: 'succeeded', updatedAt: byHandForm.updatedAt })).status).toBe(200)
    expect((await readPayment(byHand.payment.id)).status).toBe('succeeded')
  })

  test("the host's own code decides for itself", async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    await refund(payment, invoice.amount)

    await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })

    expect((await readPayment(payment.id)).status).toBe('succeeded')
  })
})
