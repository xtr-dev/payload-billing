// Credit lines: an invoice line with a negative unit amount, such as a credit for the unused
// part of a plan. The invoice total stays 0 or more, the tax is calculated per rate with the
// credit's own rate, and a refund of such an invoice splits its tax by the invoice's tax total.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { APIError, buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../src/plugin/types/index'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { calculateRefundTax } from '../src/utils/tax'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload

beforeAll(async () => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: 'credit-lines' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'credit-lines' })
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { email: 'jane@example.com', name: 'Jane Doe' },
}

const createInvoice = (data: Record<string, unknown>) =>
  payload.create({ collection: 'invoices', data: { ...base, ...data } as never }) as unknown as Promise<Invoice>

const charge = (unitAmount: number, extra: Record<string, unknown> = {}) => ({ description: 'Kiln plan, 18 to 31 Dec', quantity: 1, unitAmount, ...extra })
const credit = (unitAmount: number, extra: Record<string, unknown> = {}) => ({ description: 'Credit for unused time on Studio plan', quantity: 1, unitAmount, ...extra })

const refusedOn = async (run: Promise<unknown>, path: string) => {
  const error = await run.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(APIError)
  const errors = ((error as APIError).data as { errors?: { path: string }[] } | null)?.errors ?? []
  expect(errors.map((entry) => entry.path)).toContain(path)
}

describe('an invoice with a credit line', () => {
  test('subtracts the credit, at one rate', async () => {
    const invoice = await createInvoice({ items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 21 })] })
    expect(invoice.items.map((item) => item.totalAmount)).toEqual([1355, -677])
    // 21% of 678 is 142.38.
    expect(invoice).toMatchObject({ amount: 820, subtotal: 678, taxAmount: 142 })
  })

  test('calculates the tax of each rate on its own lines', async () => {
    const invoice = await createInvoice({ items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 9 })] })
    // 21% of 1355 is 284.55; 9% of -677 is -60.93.
    expect(invoice.taxBreakdown?.map(({ netAmount, rate, taxAmount }) => ({ netAmount, rate, taxAmount }))).toEqual([
      { netAmount: 1355, rate: 21, taxAmount: 285 },
      { netAmount: -677, rate: 9, taxAmount: -61 },
    ])
    expect(invoice).toMatchObject({ amount: 902, subtotal: 678, taxAmount: 224 })
  })

  test('works with prices that include tax', async () => {
    const invoice = await createInvoice({ items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 21 })], pricesIncludeTax: true })
    // 678 × 21 / 121 is 117.67.
    expect(invoice).toMatchObject({ amount: 678, subtotal: 678, taxAmount: 118 })
  })

  test('may bring the total to exactly 0', async () => {
    const invoice = await createInvoice({ items: [charge(999, { taxRate: 21 }), credit(-999, { taxRate: 21 })] })
    expect(invoice).toMatchObject({ amount: 0, subtotal: 0, taxAmount: 0 })
  })

  test('is refused when the credit is larger than the rest', async () => {
    await refusedOn(createInvoice({ items: [charge(45), credit(-1355)] }), 'amount')
    await refusedOn(createInvoice({ items: [charge(1000, { taxRate: 0 }), credit(-990, { taxRate: 21 })] }), 'amount')
  })

  test('takes a discount when no rate has a negative total', async () => {
    const invoice = await createInvoice({ discountAmount: 78, items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 21 })] })
    expect(invoice).toMatchObject({ amount: 726, taxAmount: 126 })
  })

  test('refuses a discount when a rate has a negative total', async () => {
    await refusedOn(createInvoice({ discountAmount: 10, items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 9 })] }), 'discountAmount')
  })

  test('keeps refusing a fractional or oversized credit', async () => {
    await refusedOn(createInvoice({ items: [charge(1000), credit(-0.5)] }), 'items.1.unitAmount')
    await refusedOn(createInvoice({ items: [charge(1000), credit(-Number.MAX_SAFE_INTEGER - 2)] }), 'items.1.unitAmount')
  })

  test('is paid by a payment of its amount', async () => {
    const invoice = await createInvoice({ items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 9 })], status: 'open' })
    await payload.create({
      collection: 'payments',
      data: { amount: invoice.amount!, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'succeeded' } as never,
    })
    const paid = (await payload.findByID({ id: invoice.id, collection: 'invoices' })) as unknown as Invoice
    expect(paid.status).toBe('paid')
  })
})

describe('the tax of a refund of an invoice with a credit line', () => {
  const invoice = {
    amount: 902,
    taxAmount: 224,
    taxBreakdown: [
      { netAmount: 1355, rate: 21, taxAmount: 285 },
      { netAmount: -677, rate: 9, taxAmount: -61 },
    ],
  }

  test('follows the tax total, without rows', () => {
    expect(calculateRefundTax(902, invoice)).toEqual({ taxAmount: 224, taxBreakdown: [] })
    expect(calculateRefundTax(451, invoice)).toEqual({ taxAmount: 112, taxBreakdown: [] })
  })

  test('is what a refund document stores', async () => {
    const stored = await createInvoice({ items: [charge(1355, { taxRate: 21 }), credit(-677, { taxRate: 9 })], status: 'open' })
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: stored.amount!, currency: 'EUR', invoice: stored.id, provider: 'test', status: 'succeeded' } as never,
    })) as unknown as Payment
    const refund = (await payload.create({
      collection: 'refunds',
      data: { amount: 902, currency: 'EUR', payment: payment.id, providerId: 're_credit_lines', status: 'succeeded' } as never,
    })) as unknown as Refund
    expect(refund.taxAmount).toBe(224)
  })
})
