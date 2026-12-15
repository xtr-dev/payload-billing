// A payment is the payment of at most one invoice. The two documents point at each other
// (`invoice.payment` and `payment.invoice`), and the rule is one sentence for both fields: an
// invoice records only a payment that points at that invoice, and a payment keeps pointing at
// the invoice that records it. A payment has one `invoice`, so no second invoice can record it.
//
// Without the rule one collected payment could be recorded on two paid invoices: mark a
// second invoice paid with the same payment, and the books show money twice that arrived once.
//
// The rule is about the data, so it holds for every caller: REST, the admin panel, GraphQL and
// the host's own code through the Local API. Several payments may still point at one invoice
// (a second attempt to pay it); only one of them is the invoice's recorded payment.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { getPluginLogger, linkRecordedPayments } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { warnAboutPendingUpgradeSteps } from '../src/upgrade'
import { errorPaths, restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'one-payment-one-invoice' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'one-payment-one-invoice' })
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
  status: 'open',
}

const readInvoice = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

const openInvoice = async (extra: Record<string, unknown> = {}) =>
  (await payload.create({ collection: 'invoices', data: { ...invoiceData, ...extra } as never })) as unknown as Doc

const newPayment = async (extra: Record<string, unknown> = {}) =>
  (await payload.create({
    collection: 'payments',
    data: { amount: 5000, currency: 'EUR', provider: 'test', status: 'pending', ...extra } as never,
  })) as unknown as Doc

/** A payment that was collected without an invoice: paid at the provider, linked to nothing. */
const collectedPayment = async () => {
  const payment = await newPayment()
  return (await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })) as unknown as Doc
}

/** An invoice that its payment has paid, as a provider's report leaves the two. */
const paidInvoiceWithPayment = async () => {
  const invoice = await openInvoice()
  const payment = await newPayment({ invoice: invoice.id })
  await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })
  const paid = await readInvoice(invoice.id)
  expect([paid.status, paid.payment]).toEqual(['paid', payment.id])
  return { invoice: paid, payment: await readPayment(payment.id) }
}

/**
 * Stores one of the two links past every hook, to put two documents in a state that an
 * earlier version of the plugin left behind: there an invoice that was marked paid by hand
 * with a payment did not write itself into that payment, and nothing kept a second invoice
 * from recording the same payment.
 */
const storeLink = async (
  collection: 'invoices' | 'payments',
  id: number | string,
  field: 'invoice' | 'payment',
  linked: null | number | string,
): Promise<void> => {
  const db = payload.db as unknown as {
    collections: Record<string, { updateOne: (filter: unknown, update: unknown, options: unknown) => Promise<unknown> }>
    drizzle: unknown
    execute: (args: { drizzle: unknown; raw: string }) => Promise<unknown>
    name: string
  }
  if (db.name === 'mongoose') {
    await db.collections[collection].updateOne({ _id: id }, { $set: { [field]: linked } }, { timestamps: false })
  } else {
    const literal = (value: null | number | string) => (value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value}'`)
    await db.execute({ drizzle: db.drizzle, raw: `UPDATE "${collection}" SET "${field}_id" = ${literal(linked)} WHERE "id" = ${literal(id)}` })
  }
  const stored = (await payload.findByID({ id, collection, depth: 0 })) as unknown as Doc
  expect(stored[field] ?? null).toBe(linked)
}

/** An invoice that records `paymentId` while that payment points nowhere, as an earlier version left a hand-settled invoice. */
const recordedWithoutLinkBack = async (paymentId: number | string, extra: Record<string, unknown> = {}) => {
  const invoice = await openInvoice(extra)
  await storeLink('invoices', invoice.id, 'payment', paymentId)
  return invoice
}

/** The ids of the invoices that record `paymentId` as their payment. */
const invoicesRecording = async (paymentId: number | string) =>
  (
    await payload.find({ collection: 'invoices', depth: 0, limit: 100, pagination: false, where: { payment: { equals: paymentId } } })
  ).docs.map((invoice) => invoice.id)

const message = (response: { body: { errors?: { message: string }[] } }) => response.body.errors?.[0]?.message ?? ''

/** Every invoice that records a payment is the invoice that payment points at. */
const expectOneInvoice = async (paymentId: number | string, invoiceId: number | string) => {
  expect(await invoicesRecording(paymentId)).toEqual([invoiceId])
  expect((await readPayment(paymentId)).invoice).toBe(invoiceId)
}

describe('an update of an invoice that names a payment', () => {
  test('writes the invoice into the payment, and a second invoice cannot be marked paid with it', async () => {
    const payment = await collectedPayment()
    const [first, second] = [await openInvoice(), await openInvoice()]

    const paid = await rest('PATCH', `/invoices/${first.id}?depth=0`, { payment: payment.id, status: 'paid', updatedAt: first.updatedAt })
    expect(message(paid)).toBe('')
    expect(paid.status).toBe(200)
    await expectOneInvoice(payment.id, first.id)

    const again = await rest('PATCH', `/invoices/${second.id}?depth=0`, { payment: payment.id, status: 'paid', updatedAt: second.updatedAt })
    expect(again.status).toBe(400)
    expect(message(again)).toContain('another invoice')
    const untouched = await readInvoice(second.id)
    expect([untouched.status, untouched.payment ?? null]).toEqual(['open', null])
    await expectOneInvoice(payment.id, first.id)
  })

  test("is refused for the host's own code as well when the payment is another invoice's payment", async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const other = await openInvoice()

    await expect(
      payload.update({ id: other.id, collection: 'invoices', data: { payment: payment.id, status: 'paid' } as never }),
    ).rejects.toMatchObject({ status: 400 })

    expect((await readInvoice(other.id)).status).toBe('open')
    await expectOneInvoice(payment.id, invoice.id)
  })

  test('is refused when another invoice records the payment and the payment does not point back, as data from an earlier version can be', async () => {
    const payment = await collectedPayment()
    const first = await recordedWithoutLinkBack(payment.id)
    const second = await openInvoice()

    const response = await rest('PATCH', `/invoices/${second.id}?depth=0`, { payment: payment.id, status: 'paid', updatedAt: second.updatedAt })

    expect(response.status).toBe(400)
    expect(await invoicesRecording(payment.id)).toEqual([first.id])
  })

  test('for many invoices at once gives the payment to one of them', async () => {
    const payment = await collectedPayment()
    const invoices = [await openInvoice(), await openInvoice(), await openInvoice()]
    const where = invoices.map((invoice, index) => `where[id][in][${index}]=${invoice.id}`).join('&')

    const response = await rest('PATCH', `/invoices?depth=0&${where}`, { payment: payment.id, status: 'paid' })

    expect(response.body.docs?.length).toBe(1)
    expect(response.body.errors?.length).toBe(2)
    const recording = await invoicesRecording(payment.id)
    expect(recording.length).toBe(1)
    await expectOneInvoice(payment.id, recording[0])
    const statuses = (await Promise.all(invoices.map((invoice) => readInvoice(invoice.id)))).map((invoice) => invoice.status)
    expect(statuses.filter((status) => status === 'paid').length).toBe(1)
  })

  test('sending the payment the invoice has, as a form with every field does, is no new link', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const before = await readPayment(payment.id)

    const saved = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: 'checked', payment: payment.id, status: 'paid', updatedAt: invoice.updatedAt })

    expect(saved.status).toBe(200)
    // The payment was not written: a form that holds it stays current.
    expect((await readPayment(payment.id)).updatedAt).toBe(before.updatedAt)
  })
})

describe('a payment id that no payment can have', () => {
  // Text where the database has numbers, or text that is no ObjectId. The read of such a
  // payment can fail in the database; the answer is still the one for a payment that does
  // not exist, at the field.
  test.each([['not-an-id'], [987_654_321]])('is refused at the field on an update and on a new invoice (%s)', async (id) => {
    const invoice = await openInvoice()

    const updated = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { payment: id, updatedAt: invoice.updatedAt })
    expect(updated.status).toBe(400)
    expect(errorPaths(updated)).toEqual(['payment'])
    expect((await readInvoice(invoice.id)).payment ?? null).toBeNull()

    const created = await rest('POST', '/invoices?depth=0', { ...invoiceData, payment: id })
    expect(created.status).toBe(400)
    expect(errorPaths(created)).toEqual(['payment'])
  })
})

describe('a new invoice that names a payment', () => {
  test('is refused when the payment is the payment of another invoice, over REST and from the host', async () => {
    const payment = await collectedPayment()
    const first = await rest('POST', '/invoices?depth=0', { ...invoiceData, payment: payment.id, status: 'paid' })
    expect(first.status).toBe(201)
    await expectOneInvoice(payment.id, first.body.doc!.id)

    const second = await rest('POST', '/invoices?depth=0', { ...invoiceData, payment: payment.id, status: 'paid' })
    expect(second.status).toBe(400)
    expect(message(second)).toContain('another invoice')

    await expect(payload.create({ collection: 'invoices', data: { ...invoiceData, payment: payment.id, status: 'paid' } as never })).rejects.toMatchObject({
      status: 400,
    })
    await expectOneInvoice(payment.id, first.body.doc!.id)
  })

  test('from the host takes over a payment that only points at another invoice, which does not record it', async () => {
    const attempted = await openInvoice()
    const payment = await newPayment({ invoice: attempted.id })

    const invoice = await openInvoice({ payment: payment.id })

    await expectOneInvoice(payment.id, invoice.id)
    expect((await readInvoice(attempted.id)).payment ?? null).toBeNull()
  })
})

describe('an update of a payment that an invoice records', () => {
  test('cannot take the payment away from that invoice, with or without the current updatedAt', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const other = await openInvoice()

    const unlinked = await rest('PATCH', `/payments/${payment.id}?depth=0`, { invoice: null, updatedAt: payment.updatedAt })
    expect(unlinked.status).toBe(400)
    expect(message(unlinked)).toContain('payment of an invoice')

    // The invoice stays paid by its payment, so no other invoice gets that payment.
    const marked = await rest('PATCH', `/invoices/${other.id}?depth=0`, { payment: payment.id, status: 'paid', updatedAt: other.updatedAt })
    expect(marked.status).toBe(400)
    expect((await readInvoice(invoice.id)).status).toBe('paid')
    await expectOneInvoice(payment.id, invoice.id)
  })

  test("cannot move it to another invoice from the host's own code either", async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const other = await openInvoice()

    await expect(payload.update({ id: payment.id, collection: 'payments', data: { invoice: other.id } as never })).rejects.toMatchObject({ status: 400 })
    await expect(payload.update({ id: payment.id, collection: 'payments', data: { invoice: null } as never })).rejects.toMatchObject({ status: 400 })

    await expectOneInvoice(payment.id, invoice.id)
  })

  test('for many payments at once leaves a recorded payment where it is', async () => {
    // A payment that is not collected yet, so that only this rule stands in the way.
    const payment = await newPayment()
    const invoice = await openInvoice()
    await payload.update({ id: invoice.id, collection: 'invoices', data: { payment: payment.id } as never })
    const loose = await newPayment()
    const other = await openInvoice()

    const response = await rest('PATCH', `/payments?depth=0&where[id][in][0]=${payment.id}&where[id][in][1]=${loose.id}`, { invoice: other.id })

    expect(response.body.docs?.map((doc) => doc.id)).toEqual([loose.id])
    await expectOneInvoice(payment.id, invoice.id)
    expect((await readPayment(loose.id)).invoice).toBe(other.id)
  })

  test('with other fields, and with the invoice it has, is saved as before', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()

    const saved = await rest('PATCH', `/payments/${payment.id}?depth=0`, { description: 'checked', invoice: invoice.id, status: 'succeeded', updatedAt: payment.updatedAt })

    expect(message(saved)).toBe('')
    expect(saved.status).toBe(200)
    await expectOneInvoice(payment.id, invoice.id)
  })

  test('is free again once the invoice no longer records the payment: the way to move a payment', async () => {
    const { invoice, payment } = await paidInvoiceWithPayment()
    const other = await openInvoice()

    // Emptying `payment` on the invoice keeps its status: it is then paid without a recorded payment.
    const cleared = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { payment: null, updatedAt: invoice.updatedAt })
    expect(message(cleared)).toBe('')
    expect(cleared.status).toBe(200)
    expect((await readInvoice(invoice.id)).status).toBe('paid')
    expect((await readPayment(payment.id)).invoice).toBe(invoice.id)

    const current = await readPayment(payment.id)
    const unlinked = await rest('PATCH', `/payments/${payment.id}?depth=0`, { invoice: null, updatedAt: current.updatedAt })
    expect(message(unlinked)).toBe('')
    expect(unlinked.status).toBe(200)

    const marked = await rest('PATCH', `/invoices/${other.id}?depth=0`, { payment: payment.id, status: 'paid', updatedAt: other.updatedAt })
    expect(marked.status).toBe(200)
    await expectOneInvoice(payment.id, other.id)
  })

  test('that points nowhere while an invoice records it (data from an earlier version) can only be pointed at that invoice', async () => {
    const payment = await newPayment()
    const recording = await recordedWithoutLinkBack(payment.id)
    const other = await openInvoice()

    const elsewhere = await rest('PATCH', `/payments/${payment.id}?depth=0`, { invoice: other.id })
    expect(elsewhere.status).toBe(400)
    expect((await readPayment(payment.id)).invoice ?? null).toBeNull()

    const back = await rest('PATCH', `/payments/${payment.id}?depth=0`, { invoice: recording.id })
    expect(message(back)).toBe('')
    expect(back.status).toBe(200)
    await expectOneInvoice(payment.id, recording.id)
  })
})

describe('a new payment for an invoice', () => {
  test('is a second attempt when the invoice records another payment, and becomes its payment only by succeeding', async () => {
    const invoice = await openInvoice()
    const first = await newPayment({ invoice: invoice.id, status: 'failed' })
    await payload.update({ id: invoice.id, collection: 'invoices', data: { payment: first.id } as never })

    const second = await rest('POST', '/payments?depth=0', { amount: 5000, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' })
    expect(second.status).toBe(201)
    expect((await readInvoice(invoice.id)).payment).toBe(first.id)
    expect((await readPayment(second.body.doc!.id)).invoice).toBe(invoice.id)

    await payload.update({ id: second.body.doc!.id, collection: 'payments', data: { status: 'succeeded' } as never })

    const paid = await readInvoice(invoice.id)
    expect([paid.status, paid.payment]).toEqual(['paid', second.body.doc!.id])
    // The first attempt still points at the invoice; it is not the invoice's payment.
    expect((await readPayment(first.id)).invoice).toBe(invoice.id)
    expect(await invoicesRecording(first.id)).toEqual([])
  })

  test('created as succeeded settles its invoice and is its one payment', async () => {
    const invoice = await openInvoice()
    const created = await rest('POST', '/payments?depth=0', { amount: 5000, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'succeeded' })
    expect(created.status).toBe(201)
    expect((await readInvoice(invoice.id)).status).toBe('paid')
    await expectOneInvoice(created.body.doc!.id, invoice.id)
    // The settlement did not write the payment a second time: the answer is the stored document.
    expect((await readPayment(created.body.doc!.id)).updatedAt).toBe(created.body.doc!.updatedAt)
  })
})

describe('requests at the same moment', () => {
  const ROUNDS = 6

  test('two invoices marked paid with one payment: never both', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const payment = await collectedPayment()
      const invoices = [await openInvoice(), await openInvoice()]

      const responses = await Promise.all(
        invoices.map((invoice) => rest('PATCH', `/invoices/${invoice.id}?depth=0`, { payment: payment.id, status: 'paid', updatedAt: invoice.updatedAt })),
      )

      const stored = (await invoicesRecording(payment.id)).map(String)
      expect(stored.length, `round ${round}: ${responses.map((response) => response.status).join(', ')}`).toBe(1)
      expect(responses.filter((response) => response.status === 200).map((response) => String(response.body.doc?.id))).toEqual(stored)
      expect(String((await readPayment(payment.id)).invoice)).toBe(stored[0])
    }
  })

  test('two new invoices with one payment: one is stored with it', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const payment = await collectedPayment()

      const responses = await Promise.all([0, 1].map(() => rest('POST', '/invoices?depth=0', { ...invoiceData, payment: payment.id, status: 'paid' })))

      const stored = (await invoicesRecording(payment.id)).map(String)
      expect(stored.length, `round ${round}: ${responses.map((response) => response.status).join(', ')}`).toBe(1)
      expect(responses.filter((response) => response.status === 201).map((response) => String(response.body.doc?.id))).toEqual(stored)
      expect(String((await readPayment(payment.id)).invoice)).toBe(stored[0])
    }
  })

  test('a payment pointed at one invoice while another invoice records it: the two never disagree', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const payment = await newPayment()
      const [recording, target] = [await openInvoice(), await openInvoice()]

      const [recorded, moved] = await Promise.all([
        rest('PATCH', `/invoices/${recording.id}?depth=0`, { payment: payment.id, updatedAt: recording.updatedAt }),
        rest('PATCH', `/payments/${payment.id}?depth=0`, { invoice: target.id, updatedAt: payment.updatedAt }),
      ])

      const stored = await invoicesRecording(payment.id)
      const pointsAt = (await readPayment(payment.id)).invoice ?? null
      const outcome = `round ${round}: invoice ${recorded.status}, payment ${moved.status}`
      expect(stored.length <= 1, outcome).toBe(true)
      // Whichever request won, an invoice that records the payment is the one it points at.
      if (stored.length === 1) {
        expect(pointsAt, outcome).toBe(stored[0])
      }
      expect([recorded.status, moved.status].includes(200), outcome).toBe(true)
    }
  })
})

describe('linkRecordedPayments', () => {
  // Starts from a database in which every recorded payment points back. The tests above
  // left invoices behind as an earlier version would have; the step can repair each of them,
  // so none of the requests at the same moment has left a payment with two invoices.
  beforeAll(async () => {
    await linkRecordedPayments.run(payload)
    expect(await linkRecordedPayments.check(payload)).toBe(0)
  })

  test('writes the invoice into a payment that an invoice records and that points nowhere', async () => {
    const payment = await collectedPayment()
    const invoice = await recordedWithoutLinkBack(payment.id)
    const before = await readPayment(payment.id)

    expect(await linkRecordedPayments.check(payload)).toBe(1)
    const warn = vi.spyOn(getPluginLogger(payload), 'warn').mockImplementation(() => undefined)
    try {
      await warnAboutPendingUpgradeSteps(payload)
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain('linkRecordedPayments.run(payload)')
    } finally {
      warn.mockRestore()
    }
    expect(await linkRecordedPayments.run(payload)).toBe(1)

    await expectOneInvoice(payment.id, invoice.id)
    // Only the link is written: no hook runs and `updatedAt` stays.
    expect((await readPayment(payment.id)).updatedAt).toBe(before.updatedAt)
    expect(await linkRecordedPayments.check(payload)).toBe(0)
    expect(await linkRecordedPayments.run(payload)).toBe(0)
    expect(linkRecordedPayments).toMatchObject({ id: 'link-recorded-payments', safeWhileOldInstancesRun: true, sinceVersion: '0.17.0' })
  })

  test('reports a payment that two invoices record, changes neither, and keeps counting it', async () => {
    const payment = await collectedPayment()
    const first = await recordedWithoutLinkBack(payment.id)
    const second = await recordedWithoutLinkBack(payment.id)
    expect((await invoicesRecording(payment.id)).length).toBe(2)

    const warn = vi.spyOn(getPluginLogger(payload), 'warn').mockImplementation(() => undefined)
    try {
      expect(await linkRecordedPayments.run(payload)).toBe(0)
      const reported = warn.mock.calls.map((call) => String(call[0])).join('\n')
      expect(reported).toContain(`Payment ${String(payment.id)}`)
      expect(reported).toContain(String(first.id))
      expect(reported).toContain(String(second.id))

      // A start does not tell to run the step again for these: that changes nothing.
      warn.mockClear()
      await warnAboutPendingUpgradeSteps(payload)
      const atStart = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('link-recorded-payments')).join('\n')
      expect(atStart).toContain('running it again does not help')
      expect(atStart).toContain('empty `payment` on the invoice it did not pay')
      expect(atStart).not.toContain('linkRecordedPayments.run(payload)')

      // With a payment the step can link next to them, the start names the step and the rest.
      const linkable = await collectedPayment()
      await recordedWithoutLinkBack(linkable.id)
      warn.mockClear()
      await warnAboutPendingUpgradeSteps(payload)
      const mixed = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('link-recorded-payments')).join('\n')
      expect(mixed).toContain('linkRecordedPayments.run(payload)')
      expect(mixed).toContain('It cannot change 2 of them')
      expect(await linkRecordedPayments.run(payload)).toBe(1)
    } finally {
      warn.mockRestore()
    }
    expect((await readPayment(payment.id)).invoice ?? null).toBeNull()
    expect(await linkRecordedPayments.check(payload)).toBe(2)

    // Both invoices still save, and the pair is resolved by taking the payment off one of them.
    const noted = await rest('PATCH', `/invoices/${second.id}?depth=0`, { notes: 'still saved' })
    expect(noted.status).toBe(200)
    const cleared = await rest('PATCH', `/invoices/${second.id}?depth=0`, { payment: null, updatedAt: noted.body.doc?.updatedAt })
    expect(cleared.status).toBe(200)
    expect(await linkRecordedPayments.run(payload)).toBe(1)
    await expectOneInvoice(payment.id, first.id)
    expect(await linkRecordedPayments.check(payload)).toBe(0)
  })
})
