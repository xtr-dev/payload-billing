// A payment can succeed for an invoice that was voided or written off (`uncollectible`) in the
// meantime: the customer still had the checkout open. The money is real, but the invoice was
// closed on purpose, so its status is not changed. The invoice records the money instead, in
// `payment` and `paidAt`, and a warning is logged; the host finds such invoices with one query
// and refunds the payment or changes the status itself.
//
// Also covered: what a payment does to an invoice that already records another payment (it is
// never relinked without a word), and what a later manual change of the status does.
//
// Both ways a payment's success reaches the invoice are run: the payments collection hook and
// `updateInvoiceOnPaymentSuccess`, which the provider webhooks call after the status write.
import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { Invoice, Payment } from '../src/index'

import { createInvoicesCollection } from '../src/collections/invoices'
import { useBillingPlugin } from '../src/plugin/index'
import { updateInvoiceOnPaymentSuccess, updatePaymentStatus } from '../src/providers/utils'
import { getPluginLogger } from '../src/utils/logger'

let payload: Payload
let warnings: string[]

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  await payload.db.destroy?.()
  await rm(`${vitestSqlitePath()}`, { force: true })
  await rm(`${vitestSqlitePath()}-wal`, { force: true })
  await rm(`${vitestSqlitePath()}-shm`, { force: true })
})

beforeEach(() => {
  warnings = []
  vi.spyOn(getPluginLogger(payload), 'warn').mockImplementation((...args: unknown[]) => {
    // Without the logger's context prefix ("[Payments Collection] "), which differs per route
    warnings.push(String(args[0]).replace(/^\[[^\]]+\] /, ''))
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const newPayment = async (amount = 10000, invoice?: Invoice) =>
  (await payload.create({
    collection: 'payments',
    data: { amount, currency: 'EUR', provider: 'test', ...(invoice ? { invoice: invoice.id } : {}) } as any,
    depth: 0,
  })) as unknown as Payment

/**
 * An invoice of 100 EUR in `status`, with two pending payments that point at it. The payments
 * are started while the invoice is open and the invoice gets its status afterwards, which is
 * how a closed or paid invoice comes to have an open payment: starting a payment for an invoice
 * that is already void, uncollectible or paid is refused.
 */
const invoiceWithPayment = async (status: Invoice['status'], paid = 10000) => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customerInfo: { name: 'Closed invoice', email: 'closed-invoice@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: 10000 }],
      status: 'open',
    } as any,
    depth: 0,
  })) as unknown as Invoice
  const payment = await newPayment(paid, invoice)
  const second = await newPayment(paid, invoice)
  if (status !== 'open') {
    await payload.update({ id: invoice.id, collection: 'invoices', data: { status } as any })
  }
  return { invoice, payment, second }
}

const reloadInvoice = async (invoice: Invoice) =>
  (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice

const reloadPayment = async (payment: Payment) =>
  (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment

const setStatus = (invoice: Invoice, status: Invoice['status']) =>
  payload.update({ id: invoice.id, collection: 'invoices', data: { status } as any })

/** Settles the payment the way an admin edit does: a plain update. */
const succeedThroughCollection = async (payment: Payment) => {
  await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as any })
}

/** Settles the payment the way the Stripe and Mollie webhooks do. */
const succeedThroughWebhookHelper = async (payment: Payment) => {
  const pluginConfig = useBillingPlugin(payload)!.config
  await expect(updatePaymentStatus(payload, payment.id, 'succeeded', {} as any, pluginConfig)).resolves.toBe(true)
  await updateInvoiceOnPaymentSuccess(payload, payment, pluginConfig)
}

/** The query the docs give a host for finding closed invoices that money arrived for. */
const closedInvoicesWithPayment = async () =>
  (
    await payload.find({
      collection: 'invoices',
      depth: 0,
      pagination: false,
      where: {
        and: [{ status: { in: ['void', 'uncollectible'] } }, { payment: { exists: true } }],
      },
    })
  ).docs.map((doc) => doc.id)

describe.each([
  { name: 'the payments collection hook', succeed: succeedThroughCollection },
  { name: 'updatePaymentStatus followed by updateInvoiceOnPaymentSuccess', succeed: succeedThroughWebhookHelper },
])('a payment that succeeds through $name', ({ succeed }) => {
  test.each(['void', 'uncollectible'] as const)(
    'leaves a %s invoice in that status and records the payment and the time on it',
    async (status) => {
      const { invoice, payment } = await invoiceWithPayment(status)
      expect(await closedInvoicesWithPayment()).not.toContain(invoice.id)
      const before = Date.now()

      await succeed(payment)

      expect((await reloadPayment(payment)).status).toBe('succeeded')
      const stored = await reloadInvoice(invoice)
      expect(stored.status).toBe(status)
      expect(stored.payment).toEqual(payment.id)
      expect(new Date(stored.paidAt as string).getTime()).toBeGreaterThanOrEqual(before - 1000)
      expect(warnings).toEqual([
        `Payment ${payment.id} (10000 EUR) succeeded for invoice ${invoice.id}, which is ${status}; the invoice keeps that status, ` +
          'and its payment and paidAt record the money. Refund the payment or change the status of the invoice',
      ])
      expect(await closedInvoicesWithPayment()).toContain(invoice.id)
    },
  )

  test('leaves a void invoice untouched when the payment does not cover it', async () => {
    const { invoice, payment } = await invoiceWithPayment('void', 9999)

    await succeed(payment)

    const stored = await reloadInvoice(invoice)
    expect(stored.status).toBe('void')
    expect(stored.payment ?? null).toBeNull()
    expect(stored.paidAt ?? null).toBeNull()
    expect(warnings.every((warning) => warning.includes('does not cover its invoice'))).toBe(true)
    expect(warnings.length).toBeGreaterThan(0)
    expect(await closedInvoicesWithPayment()).not.toContain(invoice.id)
  })

  test('does not replace the payment a void invoice already records', async () => {
    const { invoice, payment: first, second } = await invoiceWithPayment('void')
    await succeed(first)
    const recorded = await reloadInvoice(invoice)
    warnings = []

    await succeed(second)

    const stored = await reloadInvoice(invoice)
    expect(stored.payment).toEqual(first.id)
    expect(stored.paidAt).toBe(recorded.paidAt)
    expect(stored.status).toBe('void')
    expect(new Set(warnings)).toEqual(
      new Set([
        `Payment ${second.id} (10000 EUR) succeeded for invoice ${invoice.id}, which is void and already records payment ${first.id}; ` +
          'the invoice was left as it is',
      ]),
    )
  })

  test('does not replace the payment that paid an invoice', async () => {
    const { invoice, payment: first, second } = await invoiceWithPayment('open')
    await succeed(first)
    const paid = await reloadInvoice(invoice)
    expect(paid.status).toBe('paid')
    expect(paid.payment).toEqual(first.id)
    warnings = []

    await succeed(second)

    const stored = await reloadInvoice(invoice)
    expect(stored.payment).toEqual(first.id)
    expect(stored.paidAt).toBe(paid.paidAt)
    expect(new Set(warnings)).toEqual(
      new Set([
        `Payment ${second.id} (10000 EUR) succeeded for invoice ${invoice.id}, which is already paid by payment ${first.id}; ` +
          'the invoice was left as it is',
      ]),
    )
  })

  test('an open invoice that points at a payment that never paid is paid by the one that does', async () => {
    const { invoice, payment: abandoned } = await invoiceWithPayment('open')
    await payload.update({ id: invoice.id, collection: 'invoices', data: { payment: abandoned.id } as any })
    const retry = await newPayment(10000, invoice)

    await succeed(retry)

    const stored = await reloadInvoice(invoice)
    expect(stored.status).toBe('paid')
    expect(stored.payment).toEqual(retry.id)
    expect(warnings).toEqual([])
  })

  test('marking the void invoice paid afterwards keeps the payment and the time the money arrived', async () => {
    const { invoice, payment } = await invoiceWithPayment('void')
    await succeed(payment)
    const recorded = await reloadInvoice(invoice)

    await setStatus(invoice, 'paid')

    const stored = await reloadInvoice(invoice)
    expect(stored.status).toBe('paid')
    expect(stored.payment).toEqual(payment.id)
    expect(stored.paidAt).toBe(recorded.paidAt)
    expect(await closedInvoicesWithPayment()).not.toContain(invoice.id)
  })

  test('reopening the void invoice keeps the record, and a new payment then pays it', async () => {
    const { invoice, payment } = await invoiceWithPayment('void')
    await succeed(payment)
    const recorded = await reloadInvoice(invoice)

    await setStatus(invoice, 'open')
    const reopened = await reloadInvoice(invoice)
    expect(reopened.status).toBe('open')
    expect(reopened.payment).toEqual(payment.id)
    expect(reopened.paidAt).toBe(recorded.paidAt)
    // Reopening changes nothing on the payment, which stays a paid payment to refund or keep
    expect((await reloadPayment(payment)).status).toBe('succeeded')

    await new Promise((resolve) => setTimeout(resolve, 20))
    const next = await newPayment(10000, invoice)
    await succeed(next)

    const stored = await reloadInvoice(invoice)
    expect(stored.status).toBe('paid')
    expect(stored.payment).toEqual(next.id)
    expect(new Date(stored.paidAt as string).getTime()).toBeGreaterThan(new Date(recorded.paidAt as string).getTime())
    // The earlier payment is still a paid payment, so replacing it on the invoice is said out loud
    expect(new Set(warnings.filter((warning) => warning.includes(`Payment ${next.id} `)))).toEqual(
      new Set([
        `Payment ${next.id} (10000 EUR) succeeded for invoice ${invoice.id}, which recorded payment ${payment.id} before; ` +
          `the invoice is now paid by payment ${next.id}`,
      ]),
    )
  })
})

// The admin panel hides `payment` and `paidAt` on an invoice that is not paid. A closed invoice
// that money arrived for has both, and staff have to see them to decide what to do with it.
describe('the admin conditions of payment and paidAt', () => {
  const fields = createInvoicesCollection({}).fields as Array<{ admin?: { condition?: (data: any) => boolean }; name?: string }>
  const shown = (name: string, data: Record<string, unknown>) =>
    fields.find((field) => field.name === name)!.admin!.condition!(data)

  test.each(['payment', 'paidAt'])('%s is shown on a paid invoice and on any invoice that has a value for it', (name) => {
    expect(shown(name, { status: 'paid' })).toBe(true)
    expect(shown(name, { [name]: name === 'payment' ? 12 : '2026-01-01T00:00:00.000Z', status: 'void' })).toBe(true)
    expect(shown(name, { status: 'void' })).toBe(false)
    expect(shown(name, { status: 'open' })).toBe(false)
  })
})
