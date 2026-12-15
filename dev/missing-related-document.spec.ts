// A hook that keeps a related document in step (payment -> invoice, invoice -> payment,
// refund -> payment) finds that document missing: the write that triggered the hook goes
// through and a warning is logged. Without that, on a database with transactions the failed
// update of the missing document would roll the triggering write back, and a provider's
// "paid" webhook would be refused because someone deleted an invoice.
//
// Any other failure of the same side effects still fails the request on a database with
// transactions (the Postgres and MongoDB runs) and is logged on one without (SQLite's default).
import type { CollectionBeforeChangeHook, Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { Invoice, Payment, Refund, RefundHookArgs } from '../src/index'

import { useBillingPlugin } from '../src/plugin/index'
import { updateInvoiceOnPaymentSuccess, updatePaymentStatus } from '../src/providers/utils'
import { getPluginLogger } from '../src/utils/logger'
import { stopEnforcingForeignKeys } from './helpers/danglingReference'
import { usesTransactions } from './helpers/databaseAdapter'

let payload: Payload
let warnings: string[]

beforeAll(async () => {
  payload = await getPayload({ config })
  // From here on a deleted document's id stays behind in the documents pointing at it
  await stopEnforcingForeignKeys(payload)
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

const createPayment = async (data: Partial<Payment> = {}) =>
  (await payload.create({
    collection: 'payments',
    data: { amount: 1000, currency: 'EUR', provider: 'test', ...data } as any,
  })) as unknown as Payment

const createInvoiceFor = async (payment: Payment) =>
  (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      // An invoice is USD unless told otherwise, and only a payment in its currency settles it
      currency: payment.currency,
      customerInfo: { name: 'Missing documents', email: 'missing-documents@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: payment.amount }],
      payment: payment.id,
    } as any,
  })) as unknown as Invoice

const reloadPayment = async (id: Payment['id']) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment

/** A payment that still carries the id of an invoice that has been removed. */
const paymentWithDeletedInvoice = async () => {
  const payment = await createPayment()
  const invoice = await createInvoiceFor(payment)
  await payload.delete({ id: invoice.id, collection: 'invoices' })
  // Reloaded: the payment was linked to the invoice after `payment` was read
  const linked = await reloadPayment(payment.id)
  expect(linked.invoice).toBe(invoice.id)
  return { invoice, payment: linked }
}

describe('a payment whose invoice was deleted', () => {
  test('can be marked succeeded; a warning says no invoice was marked paid', async () => {
    const { invoice, payment } = await paymentWithDeletedInvoice()

    const updated = (await payload.update({
      id: payment.id,
      collection: 'payments',
      data: { status: 'succeeded' } as any,
    })) as unknown as Payment

    expect(updated.status).toBe('succeeded')
    expect((await reloadPayment(payment.id)).status).toBe('succeeded')
    expect(warnings).toEqual([
      `[Payments Collection] Payment ${payment.id} succeeded, but its invoice ${invoice.id} does not exist; no invoice was marked paid`,
    ])
  })

  test('is settled by the status update a provider webhook makes, and the invoice step after it does not throw', async () => {
    const { invoice, payment } = await paymentWithDeletedInvoice()
    const pluginConfig = useBillingPlugin(payload)!.config

    await expect(updatePaymentStatus(payload, payment.id, 'succeeded', {} as any, pluginConfig)).resolves.toBe(true)
    await expect(updateInvoiceOnPaymentSuccess(payload, payment, pluginConfig)).resolves.toBeUndefined()

    expect((await reloadPayment(payment.id)).status).toBe('succeeded')
    expect(warnings).toEqual([
      `[Payments Collection] Payment ${payment.id} succeeded, but its invoice ${invoice.id} does not exist; no invoice was marked paid`,
      `[Payment Update] Payment ${payment.id} succeeded, but its invoice ${invoice.id} does not exist; no invoice was marked paid`,
    ])
  })
})

describe('an invoice whose payment was deleted', () => {
  test('can be marked paid; the payment is not looked for, so nothing is logged', async () => {
    const payment = await createPayment()
    const invoice = await createInvoiceFor(payment)
    await payload.delete({ id: payment.id, collection: 'payments' })

    const updated = (await payload.update({
      id: invoice.id,
      collection: 'invoices',
      data: { status: 'paid' } as any,
      depth: 0,
    })) as unknown as Invoice

    expect(updated.status).toBe('paid')
    const stored = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(stored.status).toBe('paid')
    // Marking an invoice paid never touches its payment, so a missing one goes unnoticed
    expect(warnings).toEqual([])
  })
})

describe('an invoice created for a payment that does not exist', () => {
  test('is stored; a warning says no payment was linked back', async () => {
    const payment = await createPayment()
    await payload.delete({ id: payment.id, collection: 'payments' })

    const invoice = await createInvoiceFor(payment)

    const stored = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(stored.payment).toBe(payment.id)
    expect(warnings).toEqual([
      `[Invoices Collection] Invoice ${invoice.id} points at payment ${payment.id}, which does not exist; no payment was linked back`,
    ])
  })
})

describe('a refund whose payment was deleted', () => {
  test('can be recorded with its provider refund id', async () => {
    const payment = await createPayment()
    await payload.delete({ id: payment.id, collection: 'payments' })

    const refund = (await payload.create({
      collection: 'refunds',
      data: { amount: 400, currency: 'EUR', payment: payment.id, providerId: `re_recorded_${payment.id}`, status: 'succeeded' } as any,
      depth: 0,
    })) as unknown as Refund

    const stored = (await payload.findByID({ id: refund.id, collection: 'refunds', depth: 0 })) as unknown as Refund
    expect(stored.status).toBe('succeeded')
    expect(warnings).toEqual([`[Refunds] Payment ${payment.id} does not exist; its refund status was not updated`])
  })

  test('cannot be reserved for payout, because there is no payment to refund', async () => {
    const payment = await createPayment()
    await payload.delete({ id: payment.id, collection: 'payments' })

    // Counted over the whole collection: SQLite hands a deleted row's id to the next row, so
    // an earlier test's refund can carry this payment's id.
    const before = (await payload.count({ collection: 'refunds' })).totalDocs

    await expect(
      payload.create({ collection: 'refunds', data: { amount: 400, payment: payment.id } as any }),
    ).rejects.toThrow()
    expect((await payload.count({ collection: 'refunds' })).totalDocs).toBe(before)
  })

  test('can still change status; the refund callbacks get no payment', async () => {
    const payment = await createPayment()
    await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as any })
    const refund = (await payload.create({
      collection: 'refunds',
      data: { amount: 400, currency: 'EUR', payment: payment.id, providerId: `re_gone_${payment.id}`, status: 'processing' } as any,
    })) as unknown as Refund
    await payload.delete({ id: payment.id, collection: 'payments' })

    const calls: RefundHookArgs[] = []
    useBillingPlugin(payload)!.config.hooks = { onRefundSucceeded: (args) => void calls.push(args) }

    const updated = (await payload.update({
      id: refund.id,
      collection: 'refunds',
      data: { status: 'succeeded' } as any,
      depth: 0,
    })) as unknown as Refund

    expect(updated.status).toBe('succeeded')
    const stored = (await payload.findByID({ id: refund.id, collection: 'refunds', depth: 0 })) as unknown as Refund
    expect(stored.status).toBe('succeeded')
    expect(calls).toHaveLength(1)
    expect(calls[0].payment).toBeNull()
    expect(warnings).toEqual([`[Refunds] Payment ${payment.id} does not exist; its refund status was not updated`])
  })
})

describe('an invoice that exists but cannot be updated', () => {
  // The tests above left invoices that record a payment which was deleted. SQLite gives the
  // id of a deleted row to the next one, so a new payment could get the id such an invoice
  // still names, and a payment that another invoice records cannot be given to a new invoice.
  beforeAll(async () => {
    await payload.delete({ collection: 'invoices', where: { id: { exists: true } } })
  })

  /** Runs `run` while every update of the invoice fails, as a host's own validation hook could make it. */
  const whileInvoiceUpdatesFail = async (invoiceId: Invoice['id'], run: () => Promise<void>) => {
    const hooks = payload.collections.invoices.config.hooks.beforeChange
    const failing: CollectionBeforeChangeHook = ({ operation, originalDoc }) => {
      if (operation === 'update' && originalDoc?.id === invoiceId) {
        throw new Error('invoice update refused')
      }
    }
    hooks.push(failing)
    try {
      await run()
    } finally {
      hooks.splice(hooks.indexOf(failing), 1)
    }
  }

  // Only an adapter with transactions takes the payment's new status back
  test.runIf(usesTransactions)('with transactions, the payment is not marked succeeded either', async () => {
    const payment = await createPayment()
    const invoice = await createInvoiceFor(payment)

    await whileInvoiceUpdatesFail(invoice.id, async () => {
      await expect(
        payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as any }),
      ).rejects.toThrow('invoice update refused')
    })

    expect((await reloadPayment(payment.id)).status).toBe('pending')
  })

  test.runIf(!usesTransactions)('without transactions, the payment is marked succeeded and the failure is logged', async () => {
    const payment = await createPayment()
    const invoice = await createInvoiceFor(payment)
    const errors: string[] = []
    vi.spyOn(getPluginLogger(payload), 'error').mockImplementation((...args: unknown[]) => {
      errors.push(String(args[0]))
    })

    await whileInvoiceUpdatesFail(invoice.id, async () => {
      await payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as any })
    })

    expect((await reloadPayment(payment.id)).status).toBe('succeeded')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('[Payments Collection] Failed to update invoice status: Error: invoice update refused')
    // The message says what settles the invoice later.
    expect(errors[0]).toContain('settled when the provider reports the payment again')
  })
})
