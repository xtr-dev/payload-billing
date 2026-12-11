import { beforeEach, describe, expect, test, vi } from 'vitest'

import { createPaymentsCollection } from '../src/collections/payments'
import { billingPlugin } from '../src/plugin'
import type { BillingPluginConfig } from '../src/plugin/config'
import type { PaymentProvider } from '../src/providers/types'

const getHooks = (config: BillingPluginConfig = {}) => {
  const collection = createPaymentsCollection(config)

  const beforeChange = collection.hooks!.beforeChange![0] as any

  return {
    afterChange: collection.hooks!.afterChange![0] as any,
    // Payload hands every hook the collection's config. The hook validates a new payment's
    // fields against it before calling the provider; these tests are about the rest of the
    // hook, so the collection they pass has no fields to validate.
    beforeChange: (args: Record<string, unknown>) =>
      beforeChange({ collection: { slug: 'payments', fields: [], hooks: { beforeChange: [beforeChange] } }, ...args }),
  }
}

const createPayload = () => {
  const logger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }

  return {
    // The hooks ask the database adapter whether the request is in a transaction. This one
    // keeps no transactions, like SQLite by default.
    db: {},
    logger: {
      child: vi.fn(() => logger),
    },
    // The linked invoice exists, for the amount and in the currency of the payments these
    // tests settle, unless a test says otherwise; the afterChange hook reads it before
    // deciding whether to mark it paid.
    findByID: vi.fn(({ id }) => Promise.resolve({ id, amount: 1000, currency: 'EUR' })),
    update: vi.fn(),
  } as any
}

const initializeBilling = async (
  payload: any,
  providers: PaymentProvider[],
) => {
  const config = billingPlugin({ providers })({} as any)
  await config.onInit!(payload)
}

describe('payments beforeChange hook', () => {
  const testPaymentProvider: PaymentProvider = {
    key: 'test',
    initPayment: (_payload, payment) => {
      payment.providerId = `test_pay_${Date.now()}`
      payment.checkoutUrl = `https://example.test/checkout/${payment.providerId}`
      return payment
    },
  }

  test('uppercases currency in place on create', async () => {
    const payload = createPayload()
    await initializeBilling(payload, [testPaymentProvider])
    const data = { amount: 100, currency: 'eur', provider: 'test' }

    const result = await getHooks().beforeChange({
      data,
      operation: 'create',
      req: { payload },
    })

    expect(result).toBeUndefined()
    expect(data.currency).toBe('EUR')
  })

  test.each(['EURO', 'euro'])(
    'rejects invalid currency %s after coercion',
    async (currency) => {
      const data = { amount: 100, currency, provider: 'test' }

      await expect(
        getHooks().beforeChange({
          data,
          operation: 'create',
          req: { payload: createPayload() },
        }),
      ).rejects.toThrow('Currency must be a valid ISO 4217 code')
    },
  )

  test('rejects fractional minor units', async () => {
    const data = { amount: 10.5, currency: 'EUR', provider: 'test' }

    await expect(
      getHooks().beforeChange({
        data,
        operation: 'create',
        req: { payload: createPayload() },
      }),
    ).rejects.toThrow('Amount must be an integer (in cents)')
  })

  test('allows zero through hook validation', async () => {
    const payload = createPayload()
    await initializeBilling(payload, [testPaymentProvider])
    const data = { amount: 0, currency: 'EUR', provider: 'test' }

    await expect(
      getHooks().beforeChange({ data, operation: 'create', req: { payload } }),
    ).resolves.toBeUndefined()
  })

  test('keeps provider mutations on the payment data', async () => {
    const payload = createPayload()
    await initializeBilling(payload, [testPaymentProvider])
    const data: Record<string, any> = {
      amount: 100,
      currency: 'EUR',
      provider: 'test',
    }

    await getHooks().beforeChange({
      data,
      operation: 'create',
      req: { payload },
    })

    expect(data.providerId).toMatch(/^test_pay_/)
    expect(data.checkoutUrl).toBe(
      `https://example.test/checkout/${data.providerId}`,
    )
  })

  test('reports when the billing singleton is not initialized', async () => {
    const data = { amount: 100, currency: 'EUR', provider: 'test' }

    await expect(
      getHooks().beforeChange({
        data,
        operation: 'create',
        req: { payload: createPayload() },
      }),
    ).rejects.toThrow('Billing plugin not initialized')
  })

  test('rejects a provider that is not registered', async () => {
    const payload = createPayload()
    await initializeBilling(payload, [testPaymentProvider])
    const data = { amount: 100, currency: 'EUR', provider: 'stripe' }

    await expect(
      getHooks().beforeChange({ data, operation: 'create', req: { payload } }),
    ).rejects.toThrow('Provider stripe not found.')
  })

  test.each([
    { expected: 4, originalDoc: { version: 3 } },
    { expected: 2, originalDoc: {} },
  ])(
    'sets the next version to $expected',
    async ({ expected, originalDoc }) => {
      const data: Record<string, any> = {}

      await getHooks().beforeChange({
        data,
        operation: 'update',
        originalDoc,
        req: { payload: createPayload() },
      })

      expect(data.version).toBe(expected)
    },
  )

  test('preserves an explicitly supplied version', async () => {
    const data = { version: 9 }

    await getHooks().beforeChange({
      data,
      operation: 'update',
      originalDoc: { version: 3 },
      req: { payload: createPayload() },
    })

    expect(data.version).toBe(9)
  })
})

describe('payments afterChange hook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const runAfterChange = async ({
    config = {},
    doc = { id: 'pay1', amount: 1000, currency: 'EUR', invoice: 'inv1', status: 'succeeded' },
    operation = 'update',
    payload = createPayload(),
    previousDoc = { status: 'pending' },
  }: Record<string, any> = {}) => {
    await getHooks(config).afterChange({
      doc,
      operation,
      previousDoc,
      req: { payload },
    })
    return payload
  }

  test('marks a linked invoice paid when a payment succeeds', async () => {
    const payload = await runAfterChange()

    expect(payload.update).toHaveBeenCalledTimes(1)
    expect(payload.update).toHaveBeenCalledWith({
      collection: 'invoices',
      id: 'inv1',
      // The invoice also records which payment paid it
      data: { payment: 'pay1', status: 'paid' },
      // The hook's request, so the update joins the transaction of the request that triggered it
      req: expect.objectContaining({ payload }),
    })
  })

  test('uses the configured invoice collection slug', async () => {
    const payload = await runAfterChange({
      config: { collections: { invoices: 'bills' } },
    })

    expect(payload.update).toHaveBeenCalledWith({
      collection: 'bills',
      id: 'inv1',
      data: { payment: 'pay1', status: 'paid' },
      req: expect.objectContaining({ payload }),
    })
  })

  test('does not rewrite the invoice when success status is unchanged', async () => {
    const payload = await runAfterChange({
      previousDoc: { status: 'succeeded' },
    })

    expect(payload.update).not.toHaveBeenCalled()
  })

  test('extracts an invoice id from a populated relationship', async () => {
    const payload = await runAfterChange({
      doc: { id: 'pay1', amount: 1000, currency: 'EUR', invoice: { id: 'inv1' }, status: 'succeeded' },
    })

    expect(payload.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'inv1' }),
    )
  })

  test('does nothing without a linked invoice', async () => {
    const payload = await runAfterChange({
      doc: { id: 'pay1', status: 'succeeded' },
    })

    expect(payload.update).not.toHaveBeenCalled()
  })

  test('skips the invoice update when the invoice does not exist', async () => {
    const payload = createPayload()
    payload.findByID.mockResolvedValue(null)

    await runAfterChange({ payload })

    expect(payload.findByID).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'inv1', collection: 'invoices', disableErrors: true }),
    )
    expect(payload.update).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'a smaller amount', invoice: { amount: 1001, currency: 'EUR' } },
    { name: 'another currency', invoice: { amount: 1000, currency: 'USD' } },
  ])('does not update the invoice when the payment has $name', async ({ invoice }) => {
    const payload = createPayload()
    payload.findByID.mockResolvedValue({ id: 'inv1', ...invoice })

    // The warning this logs is asserted against a real database in invoice-settlement.spec.ts
    await runAfterChange({ payload })

    expect(payload.update).not.toHaveBeenCalled()
  })

  test('does not reject when updating the invoice fails', async () => {
    const payload = createPayload()
    payload.update.mockRejectedValue(new Error('database unavailable'))

    await expect(runAfterChange({ payload })).resolves.toBe(payload)
  })

  // 'paid' is an invoice status, not a payment status: only 'succeeded' marks the invoice paid
  test('does not treat paid as a successful payment status', async () => {
    const payload = await runAfterChange({
      doc: { id: 'pay1', invoice: 'inv1', status: 'paid' },
    })

    expect(payload.update).not.toHaveBeenCalled()
  })
})
