// Invoices whose `taxAmount` or `discountAmount` holds "not a number". 0.16.0 stored that when
// it was sent text ('abc') or a JavaScript NaN for the field, and counted the figure as 0 in
// the `amount` it stored. After the upgrade such an invoice must keep working: it can be
// read, edited, have its status changed and be paid, with the unreadable figure counted as 0
// as before. `repairUnreadableInvoiceFigures` writes the 0 into the database for all of them.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import type { Invoice, Payment } from '../src/plugin/types/index'

import { getPluginLogger, repairUnreadableInvoiceFigures } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { warnAboutPendingUpgradeSteps } from '../src/upgrade'
import { usesMongoDB } from './helpers/databaseAdapter'
import { restClient } from './helpers/restClient'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

beforeAll(async () => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: 'legacy-unreadable-figures' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'legacy-unreadable-figures' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload.db.destroy?.()
})

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}

type Field = 'discountAmount' | 'taxAmount'

/** Writes "not a number" into a figure of a stored invoice, past the hooks, the way 0.16.0 left it. */
const makeUnreadable = async (invoice: Invoice, field: Field) => {
  const db = payload.db as unknown as {
    collections: Record<string, { base: { Types: { ObjectId: new (id: string) => unknown } }; collection: { updateOne: (...args: unknown[]) => Promise<unknown> } }>
    drizzle: unknown
    execute: (args: { drizzle: unknown; raw: string }) => Promise<unknown>
  }
  if (usesMongoDB) {
    const model = db.collections.invoices
    await model.collection.updateOne({ _id: new model.base.Types.ObjectId(String(invoice.id)) }, { $set: { [field]: Number.NaN } })
    return
  }
  const column = field === 'taxAmount' ? 'tax_amount' : 'discount_amount'
  await db.execute({ drizzle: db.drizzle, raw: `UPDATE "invoices" SET "${column}" = 'NaN' WHERE "id" = ${Number(invoice.id)}` })
}

/**
 * An invoice of 5600 plus 100 tax as 0.16.0 stored it after `field` was sent as text: the
 * unreadable figure counted as 0 in `amount`.
 */
const legacyInvoice = async (field: Field, status = 'draft'): Promise<Invoice> => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: {
      ...base,
      items: [{ description: 'A', quantity: 2, unitAmount: 2800 }],
      status,
      ...(field === 'discountAmount' ? { taxAmount: 100 } : {}),
    } as never,
  })) as unknown as Invoice
  await makeUnreadable(invoice, field)
  return invoice
}

const amountOf = (field: Field) => (field === 'taxAmount' ? 5600 : 5700)

const read = async (invoice: Invoice) => (await rest('GET', `/invoices/${String(invoice.id)}`)).body as Record<string, any>

describe.each(['taxAmount', 'discountAmount'] as const)('an invoice with an unreadable %s', (field) => {
  test('is read with the field empty and its amount as stored', async () => {
    const invoice = await legacyInvoice(field)

    const stored = await read(invoice)

    expect(stored[field]).toBeNull()
    expect(stored.amount).toBe(amountOf(field))
  })

  test('takes a notes-only update, a status change and a Local API update; the figure becomes 0 and the amount stays', async () => {
    const invoice = await legacyInvoice(field)

    const notes = await rest('PATCH', `/invoices/${String(invoice.id)}`, { notes: 'still editable' })
    expect(notes.status, JSON.stringify(notes.body)).toBe(200)
    expect(notes.body.doc).toMatchObject({ [field]: 0, amount: amountOf(field), notes: 'still editable', subtotal: 5600 })

    const second = await legacyInvoice(field)
    const status = await rest('PATCH', `/invoices/${String(second.id)}`, { status: 'open' })
    expect(status.status, JSON.stringify(status.body)).toBe(200)
    expect(status.body.doc).toMatchObject({ [field]: 0, amount: amountOf(field), status: 'open' })

    const third = await legacyInvoice(field)
    const updated = (await payload.update({
      id: third.id,
      collection: 'invoices',
      data: { dueDate: '2027-02-01T12:00:00.000Z' } as never,
    })) as unknown as Invoice
    expect(updated).toMatchObject({ [field]: 0, amount: amountOf(field) })
  })

  test('is marked paid when its payment succeeds', async () => {
    const invoice = await legacyInvoice(field, 'open')
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: amountOf(field), currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
    })) as unknown as Payment

    const settled = (await payload.update({
      id: payment.id,
      collection: 'payments',
      data: { status: 'succeeded' } as never,
    })) as unknown as Payment

    expect(settled.status).toBe('succeeded')
    const paid = await read(invoice)
    expect(paid).toMatchObject({ [field]: 0, amount: amountOf(field), status: 'paid' })
    expect(paid.paidAt).toBeTruthy()
  })

  test('takes a change of another figure without the unreadable one being sent', async () => {
    const invoice = await legacyInvoice(field)
    const other = field === 'taxAmount' ? { discountAmount: 600 } : { taxAmount: 300 }

    const response = await rest('PATCH', `/invoices/${String(invoice.id)}`, other)

    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.doc).toMatchObject(
      field === 'taxAmount' ? { amount: 5000, discountAmount: 600, taxAmount: 0 } : { amount: 5900, discountAmount: 0, taxAmount: 300 },
    )
  })
})

describe('repairUnreadableInvoiceFigures', () => {
  test('counts the invoices that need it, writes 0 for the unreadable figures and nothing else, and is safe to run again', async () => {
    // Earlier tests may have left some behind; start from a clean state.
    await repairUnreadableInvoiceFigures.run(payload)
    expect(await repairUnreadableInvoiceFigures.check(payload)).toBe(0)

    const tax = await legacyInvoice('taxAmount')
    const discount = await legacyInvoice('discountAmount')
    const untouched = (await payload.create({
      collection: 'invoices',
      data: { ...base, discountAmount: 50, items: [{ description: 'A', quantity: 1, unitAmount: 1000 }], taxAmount: 210 } as never,
    })) as unknown as Invoice
    const before = await read(tax)

    expect(await repairUnreadableInvoiceFigures.check(payload)).toBe(2)
    expect(await repairUnreadableInvoiceFigures.run(payload)).toBe(2)

    expect(await repairUnreadableInvoiceFigures.check(payload)).toBe(0)
    expect(await repairUnreadableInvoiceFigures.run(payload)).toBe(0)
    expect(await read(tax)).toMatchObject({ amount: 5600, discountAmount: 0, subtotal: 5600, taxAmount: 0, updatedAt: before.updatedAt })
    expect(await read(discount)).toMatchObject({ amount: 5700, discountAmount: 0, subtotal: 5600, taxAmount: 100 })
    expect(await read(untouched)).toMatchObject({ amount: 1160, discountAmount: 50, taxAmount: 210 })
  })

  test('names the version it belongs to and has an id of its own', () => {
    expect(repairUnreadableInvoiceFigures).toMatchObject({ id: 'repair-unreadable-invoice-figures', sinceVersion: '0.17.0' })
  })

  test('a start with invoices that need it logs one warning that names the function; without them, none', async () => {
    // The plugin logs through its own child of Payload's logger.
    const warn = vi.spyOn(getPluginLogger(payload) as { warn: (message: string) => void }, 'warn').mockImplementation(() => undefined)
    try {
      await legacyInvoice('taxAmount')
      await warnAboutPendingUpgradeSteps(payload)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('repairUnreadableInvoiceFigures.run(payload)')

      warn.mockClear()
      await repairUnreadableInvoiceFigures.run(payload)
      await warnAboutPendingUpgradeSteps(payload)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
