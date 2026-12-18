// Mollie saved payment methods with a mocked Mollie client: a first payment creates or reuses
// the Mollie customer and asks for a mandate (sequenceType first), a renewal charges the
// mandate without the customer (sequenceType recurring), and the mandate of a paid first
// payment is stored on the payment.
import { beforeEach, describe, expect, test, vi } from 'vitest'

const client = {
  customers: { create: vi.fn() },
  paymentRefunds: { page: vi.fn() },
  payments: { create: vi.fn(), get: vi.fn() },
}
vi.mock('@mollie/api-client', () => ({ default: () => client }))

import { mollieProvider } from '../src/providers/mollie'

const molliePayment = (over: Record<string, unknown> = {}) => ({
  _links: { checkout: { href: 'https://mollie.test/checkout' } },
  id: 'tr_1',
  status: 'open',
  ...over,
})

let provider: ReturnType<typeof mollieProvider>
let payload: any

beforeEach(async () => {
  vi.clearAllMocks()
  payload = {}
  provider = mollieProvider({ apiKey: 'test_key', redirectUrl: 'https://example.com/back', webhookUrl: 'https://example.com/hook' })
  await provider.onInit(payload)
})

describe('mollie recurring payments', () => {
  test('says it supports them', () => {
    expect(provider.supportsRecurring).toBe(true)
  })

  test('a first payment creates the customer and asks for a mandate', async () => {
    client.customers.create.mockResolvedValue({ id: 'cst_new' })
    client.payments.create.mockResolvedValue(molliePayment())
    const payment: any = { amount: 1500, currency: 'EUR', description: 'Studio plan', id: 7, recurring: { mode: 'first' } }

    const result = await provider.initPayment(payload, payment)

    expect(client.customers.create).toHaveBeenCalledWith({ metadata: { billingPaymentId: 7 } })
    expect(client.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cst_new', sequenceType: 'first' }),
    )
    expect(result).toMatchObject({ checkoutUrl: 'https://mollie.test/checkout', providerId: 'tr_1', recurring: { customerId: 'cst_new', mode: 'first' } })
  })

  test('a first payment for a known customer reuses it', async () => {
    client.payments.create.mockResolvedValue(molliePayment())
    await provider.initPayment(payload, { amount: 1500, currency: 'EUR', id: 8, recurring: { customerId: 'cst_known', mode: 'first' } } as any)
    expect(client.customers.create).not.toHaveBeenCalled()
    expect(client.payments.create).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cst_known', sequenceType: 'first' }))
  })

  test('a renewal charges the mandate without a checkout page', async () => {
    client.payments.create.mockResolvedValue(molliePayment({ _links: {}, id: 'tr_2', status: 'pending' }))
    const result = await provider.initPayment(payload, {
      amount: 1500,
      currency: 'EUR',
      id: 9,
      recurring: { customerId: 'cst_known', mandateId: 'mdt_1', mode: 'renewal' },
    } as any)

    const request = client.payments.create.mock.calls[0][0]
    expect(request).toMatchObject({ customerId: 'cst_known', mandateId: 'mdt_1', sequenceType: 'recurring', webhookUrl: 'https://example.com/hook' })
    expect(request.redirectUrl).toBeUndefined()
    expect(result).toMatchObject({ checkoutUrl: null, providerId: 'tr_2' })
  })

  test('a renewal without a customer and a mandate is refused', async () => {
    await expect(
      provider.initPayment(payload, { amount: 1500, currency: 'EUR', id: 10, recurring: { mode: 'renewal' } } as any),
    ).rejects.toMatchObject({ data: { errors: [{ path: 'recurring.mandateId' }] }, status: 400 })
    expect(client.payments.create).not.toHaveBeenCalled()
  })

  test('a payment without recurring is a one-off payment, as before', async () => {
    client.payments.create.mockResolvedValue(molliePayment())
    await provider.initPayment(payload, { amount: 1500, currency: 'EUR', id: 11 } as any)
    const request = client.payments.create.mock.calls[0][0]
    expect(request.sequenceType).toBeUndefined()
    expect(request.customerId).toBeUndefined()
  })
})

describe('the mandate of a first payment', () => {
  const runSync = async (stored: any, mollie: Record<string, unknown>) => {
    const updates: any[] = []
    const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }
    const sp: any = {
      db: {},
      find: vi.fn(async () => ({ docs: [] })),
      findByID: vi.fn(async () => stored),
      logger: { child: () => logger },
      update: vi.fn(async (args: any) => {
        updates.push(args)
        if (args.collection === 'payments') {Object.assign(stored, args.data)}
        return stored
      }),
    }
    await provider.onInit(sp)
    client.payments.get.mockResolvedValue({ id: 'tr_1', ...mollie })
    client.paymentRefunds.page.mockResolvedValue([])
    await provider.syncPayment(sp, { providers: [provider] } as any, stored)
    return updates.filter((update) => update.collection === 'payments' && update.data.recurring)
  }

  test('is stored on the payment once it is paid', async () => {
    const stored: any = { amount: 1500, currency: 'EUR', id: 7, providerId: 'tr_1', recurring: { customerId: 'cst_new', mode: 'first' }, status: 'pending', version: 1 }
    const writes = await runSync(stored, { customerId: 'cst_new', mandateId: 'mdt_1', sequenceType: 'first', status: 'paid' })
    expect(writes).toHaveLength(1)
    expect(stored.recurring).toEqual({ customerId: 'cst_new', mandateId: 'mdt_1', mode: 'first' })
    expect(stored.status).toBe('succeeded')
  })

  test('is not stored for a payment that failed, or a second time', async () => {
    const failed: any = { amount: 1500, currency: 'EUR', id: 7, providerId: 'tr_1', recurring: { customerId: 'cst_new', mode: 'first' }, status: 'pending', version: 1 }
    expect(await runSync(failed, { customerId: 'cst_new', mandateId: 'mdt_1', status: 'failed' })).toHaveLength(0)

    const saved: any = { amount: 1500, currency: 'EUR', id: 8, providerId: 'tr_1', recurring: { customerId: 'cst_new', mandateId: 'mdt_1', mode: 'first' }, status: 'succeeded', version: 1 }
    expect(await runSync(saved, { customerId: 'cst_new', mandateId: 'mdt_1', status: 'paid' })).toHaveLength(0)
  })
})
