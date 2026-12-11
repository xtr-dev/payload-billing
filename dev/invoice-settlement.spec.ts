// When a payment succeeds, its linked invoice is marked paid only if the payment is in the
// invoice's currency and for at least the invoice's amount. Nothing else ties a payment's
// amount to its invoice: the host passes both, so a checkout bug (or a staff member linking the
// wrong payment) could otherwise close a 100 EUR invoice with a 1 cent USD payment.
//
// Both ways a payment's success reaches the invoice are covered: the payments collection hook
// (any update of the payment, including the test provider and the admin panel) and
// `updateInvoiceOnPaymentSuccess`, which the Stripe and Mollie webhooks call after
// `updatePaymentStatus`.
//
// The other direction no longer exists: marking an invoice paid by hand leaves its payment
// alone, because only the provider knows whether that payment was collected.
import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { Invoice, Payment } from '../src/index'

import { useBillingPlugin } from '../src/plugin/index'
import { updateInvoiceOnPaymentSuccess, updatePaymentStatus } from '../src/providers/utils'
import { invoiceSettlementMismatch } from '../src/utils/invoiceSettlement'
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
  useBillingPlugin(payload)!.config.hooks = {}
  warnings = []
  vi.spyOn(getPluginLogger(payload), 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(String(args[0]))
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

interface Money {
  amount: number
  currency: string
}

/**
 * A pending test-provider payment and an open invoice that points at it. Creating the invoice
 * with `payment` set links the payment back, so the two reference each other as they do after
 * a host's checkout.
 */
const createPair = async (paid: Money, invoiced: Money, taxAmount = 0) => {
  const created = (await payload.create({
    collection: 'payments',
    data: { ...paid, provider: 'test' } as any,
  })) as unknown as Payment
  const invoice = (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: invoiced.currency,
      customerInfo: { name: 'Invoice settlement', email: 'invoice-settlement@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: invoiced.amount }],
      payment: created.id,
      status: 'open',
      taxAmount,
    } as any,
    depth: 0,
  })) as unknown as Invoice
  // Read again: the payment got its `invoice` link after `created` was returned
  return { invoice, payment: await reloadPayment(created.id) }
}

const reloadPayment = async (id: Payment['id']) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment

const reloadInvoice = async (id: Invoice['id']) =>
  (await payload.findByID({ id, collection: 'invoices', depth: 0 })) as unknown as Invoice

/** Settles the payment the way an admin edit or the test provider does: a plain update. */
const succeedThroughCollection = async (payment: Payment) => {
  await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as any })
}

/** Settles the payment the way the Stripe and Mollie webhooks do. */
const succeedThroughWebhookHelper = async (payment: Payment) => {
  const pluginConfig = useBillingPlugin(payload)!.config
  await expect(updatePaymentStatus(payload, payment.id, 'succeeded', {} as any, pluginConfig)).resolves.toBe(true)
  await updateInvoiceOnPaymentSuccess(payload, payment, pluginConfig)
}

const mismatchWarning = (payment: Payment, invoice: Invoice, paid: Money, invoiced: Money) =>
  `Payment ${payment.id} (${paid.amount} ${paid.currency}) succeeded, but does not cover its invoice ${invoice.id} ` +
  `(${invoiced.amount} ${invoiced.currency}); the invoice was not marked paid`

describe.each([
  { name: 'the payments collection hook', context: ['Payments Collection'], succeed: succeedThroughCollection },
  {
    name: 'updatePaymentStatus followed by updateInvoiceOnPaymentSuccess',
    // The status update runs the collection hook, and the helper then checks again itself
    context: ['Payments Collection', 'Payment Update'],
    succeed: succeedThroughWebhookHelper,
  },
])('a payment that succeeds through $name', ({ context, succeed }) => {
  test.each([
    { name: 'the same amount and currency', paid: { amount: 10000, currency: 'EUR' } },
    { name: 'a larger amount in the same currency', paid: { amount: 12500, currency: 'EUR' } },
  ])('marks its invoice paid for $name', async ({ paid }) => {
    const { invoice, payment } = await createPair(paid, { amount: 10000, currency: 'EUR' })

    await succeed(payment)

    expect((await reloadPayment(payment.id)).status).toBe('succeeded')
    const stored = await reloadInvoice(invoice.id)
    expect(stored.status).toBe('paid')
    expect(stored.paidAt).toBeTruthy()
    expect(stored.payment).toBe(payment.id)
    expect(warnings).toEqual([])
  })

  test.each([
    { name: '1 cent in USD on a 100 EUR invoice', paid: { amount: 1, currency: 'USD' } },
    { name: 'the right amount in another currency', paid: { amount: 10000, currency: 'USD' } },
    { name: 'one cent too little in the right currency', paid: { amount: 9999, currency: 'EUR' } },
  ])('leaves its invoice open for $name, and says why', async ({ paid }) => {
    const invoiced = { amount: 10000, currency: 'EUR' }
    const { invoice, payment } = await createPair(paid, invoiced)

    await succeed(payment)

    // The payment is the provider's fact and is recorded whatever the invoice says
    expect((await reloadPayment(payment.id)).status).toBe('succeeded')
    const stored = await reloadInvoice(invoice.id)
    expect(stored.status).toBe('open')
    expect(stored.paidAt ?? null).toBeNull()
    expect(warnings).toEqual(
      context.map((name) => `[${name}] ${mismatchWarning(payment, invoice, paid, invoiced)}`),
    )
  })

  test('compares with the invoice total including tax, not the subtotal', async () => {
    // 10000 subtotal + 2100 tax: a payment of the subtotal alone is short by the tax
    const short = await createPair({ amount: 10000, currency: 'EUR' }, { amount: 10000, currency: 'EUR' }, 2100)
    expect(short.invoice.amount).toBe(12100)
    await succeed(short.payment)
    expect((await reloadInvoice(short.invoice.id)).status).toBe('open')

    const full = await createPair({ amount: 12100, currency: 'EUR' }, { amount: 10000, currency: 'EUR' }, 2100)
    await succeed(full.payment)
    expect((await reloadInvoice(full.invoice.id)).status).toBe('paid')
  })

  test('treats currency codes that differ only in case as the same currency', async () => {
    const { invoice, payment } = await createPair({ amount: 10000, currency: 'EUR' }, { amount: 10000, currency: 'EUR' })
    // Currency codes are upper-cased when a document is created, but an update stores what it is given
    await payload.update({ id: invoice.id, collection: 'invoices', data: { currency: 'eur' } as any })
    expect((await reloadInvoice(invoice.id)).currency).toBe('eur')

    await succeed(payment)

    expect((await reloadInvoice(invoice.id)).status).toBe('paid')
    expect(warnings).toEqual([])
  })
})

describe('a paid invoice whose payment is refunded afterwards', () => {
  test('stays paid after a partial refund', async () => {
    const { invoice, payment } = await createPair({ amount: 10000, currency: 'EUR' }, { amount: 10000, currency: 'EUR' })
    await succeedThroughCollection(payment)
    const paidAt = (await reloadInvoice(invoice.id)).paidAt

    await payload.create({
      collection: 'refunds',
      data: { amount: 4000, currency: 'EUR', payment: payment.id, providerId: `re_partial_${payment.id}`, status: 'succeeded' } as any,
    })

    // The refund leaves 6000 of the 10000 with the merchant; the invoice is not looked at again
    expect((await reloadPayment(payment.id)).status).toBe('partially_refunded')
    const stored = await reloadInvoice(invoice.id)
    expect(stored.status).toBe('paid')
    expect(stored.paidAt).toBe(paidAt)
    expect(warnings).toEqual([])
  })
})

describe('an invoice marked paid by hand', () => {
  test.each(['pending', 'processing'] as const)('leaves its %s payment as it is', async (status) => {
    const { invoice, payment } = await createPair({ amount: 10000, currency: 'EUR' }, { amount: 10000, currency: 'EUR' })
    if (status !== 'pending') {
      await payload.update({ id: payment.id, collection: 'payments', data: { status } as any })
    }
    const before = await reloadPayment(payment.id)

    const updated = (await payload.update({
      id: invoice.id,
      collection: 'invoices',
      data: { status: 'paid' } as any,
      depth: 0,
    })) as unknown as Invoice

    expect(updated.status).toBe('paid')
    expect(updated.paidAt).toBeTruthy()
    const after = await reloadPayment(payment.id)
    expect(after.status).toBe(status)
    // Not written at all: an update would have bumped the version
    expect(after.version).toBe(before.version)
    expect(after.updatedAt).toBe(before.updatedAt)
  })

  test('is not reopened when its payment later succeeds for too little', async () => {
    const paid = { amount: 2500, currency: 'EUR' }
    const invoiced = { amount: 10000, currency: 'EUR' }
    const { invoice, payment } = await createPair(paid, invoiced)
    await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'paid' } as any })

    await succeedThroughCollection(payment)

    expect((await reloadInvoice(invoice.id)).status).toBe('paid')
    expect(warnings).toEqual([`[Payments Collection] ${mismatchWarning(payment, invoice, paid, invoiced)}`])
  })
})

describe('invoiceSettlementMismatch', () => {
  const payment = { id: 'pay1', amount: 10000, currency: 'EUR' }
  const invoice = { id: 'inv1', amount: 10000, currency: 'EUR' }

  test.each([
    { name: 'equal amount and currency', invoice, payment },
    { name: 'a larger payment', invoice, payment: { ...payment, amount: 10001 } },
    { name: 'currency codes in different case', invoice: { ...invoice, currency: 'eur' }, payment },
    { name: 'a currency code with surrounding spaces', invoice, payment: { ...payment, currency: ' EUR ' } },
    { name: 'an invoice of zero', invoice: { ...invoice, amount: 0 }, payment: { ...payment, amount: 1 } },
  ])('finds no mismatch for $name', ({ invoice, payment }) => {
    expect(invoiceSettlementMismatch(payment, invoice)).toBeNull()
  })

  test.each([
    { name: 'a smaller payment', invoice, payment: { ...payment, amount: 9999 }, text: '(9999 EUR)' },
    { name: 'another currency', invoice, payment: { ...payment, currency: 'USD' }, text: '(10000 USD)' },
    // An amount the plugin cannot read is not an amount the payment can be shown to cover
    { name: 'an invoice without an amount', invoice: { ...invoice, amount: null }, payment, text: '(no amount EUR)' },
    { name: 'an invoice without a currency', invoice: { ...invoice, currency: undefined }, payment, text: '(10000 no currency)' },
    { name: 'a payment amount that is not a number', invoice, payment: { ...payment, amount: Number.NaN }, text: '(no amount EUR)' },
  ])('reports $name, naming both documents', ({ invoice, payment, text }) => {
    const mismatch = invoiceSettlementMismatch(payment, invoice as any)

    expect(mismatch).toContain('Payment pay1')
    expect(mismatch).toContain('invoice inv1')
    expect(mismatch).toContain(text)
  })
})
