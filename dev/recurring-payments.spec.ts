// Payments that save a payment method for later charges (`recurring.mode: 'first'`) and
// payments that charge a saved one without the customer (`'renewal'`), with the test provider.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { APIError, buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { PaymentProvider } from '../src/index'
import type { Invoice, Payment } from '../src/plugin/types/index'

import { billingPlugin, settleTestPayment, testProvider } from '../src/index'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload

// A provider of the host's own that cannot charge saved payment methods.
const manualProvider: PaymentProvider = { initPayment: (_payload, payment) => payment, key: 'manual' }

beforeAll(async () => {
  const config = await buildConfig({
    admin: { user: 'users' },
    collections: [{ slug: 'users', auth: true, fields: [] }],
    db: testDatabaseAdapter({ name: 'recurring-payments' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: { payments: { access: { create: () => true } } },
        providers: [testProvider({ enabled: true }), manualProvider],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'recurring-payments' })
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const createPayment = (data: Record<string, unknown>, options: Record<string, unknown> = {}) =>
  payload.create({
    collection: 'payments',
    data: { amount: 1500, currency: 'EUR', provider: 'test', status: 'pending', ...data } as never,
    ...options,
  }) as unknown as Promise<Payment>

const read = async (id: Payment['id']) => (await payload.findByID({ collection: 'payments', id })) as unknown as Payment

const refusedOn = async (run: Promise<unknown>, path: string) => {
  const error = await run.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(APIError)
  const errors = ((error as APIError).data as { errors?: { path: string }[] } | null)?.errors ?? []
  expect(errors.map((entry) => entry.path)).toContain(path)
}

describe('a first payment', () => {
  test('goes through the checkout and saves a customer and a mandate when it succeeds', async () => {
    const payment = await createPayment({ recurring: { mode: 'first' } })
    expect(payment.status).toBe('pending')
    expect(payment.checkoutUrl).toBeTruthy()

    await settleTestPayment(payload, { outcome: 'paid', paymentId: payment.id })
    const paid = await read(payment.id)
    expect(paid.status).toBe('succeeded')
    expect(paid.recurring?.customerId).toMatch(/^test_cst_/)
    expect(paid.recurring?.mandateId).toMatch(/^test_mdt_/)
  })

  test('keeps a customer it was given', async () => {
    const payment = await createPayment({ recurring: { customerId: 'test_cst_known', mode: 'first' } })
    await settleTestPayment(payload, { outcome: 'paid', paymentId: payment.id })
    expect((await read(payment.id)).recurring?.customerId).toBe('test_cst_known')
  })

  test('saves no mandate when it fails', async () => {
    const payment = await createPayment({ recurring: { mode: 'first' } })
    await settleTestPayment(payload, { outcome: 'failed', paymentId: payment.id })
    const failed = await read(payment.id)
    expect(failed.status).toBe('failed')
    expect(failed.recurring?.mandateId ?? null).toBeNull()
  })
})

describe('a renewal', () => {
  const mandate = async () => {
    const first = await createPayment({ recurring: { mode: 'first' } })
    await settleTestPayment(payload, { outcome: 'paid', paymentId: first.id })
    return (await read(first.id)).recurring!
  }

  test('is charged without the customer, and pays its invoice', async () => {
    const saved = await mandate()
    const invoice = (await payload.create({
      collection: 'invoices',
      data: {
        billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
        currency: 'EUR',
        customerInfo: { email: 'jane@example.com', name: 'Jane Doe' },
        items: [{ description: 'Studio plan, January', quantity: 1, unitAmount: 1500 }],
        status: 'open',
      } as never,
    })) as unknown as Invoice
    const payment = await createPayment({ invoice: invoice.id, recurring: { customerId: saved.customerId, mandateId: saved.mandateId, mode: 'renewal' } })
    expect(payment.status).toBe('succeeded')
    expect(payment.checkoutUrl ?? null).toBeNull()
    expect(payment.providerId).toMatch(/^test_pay_/)
    expect(((await payload.findByID({ collection: 'invoices', id: invoice.id })) as unknown as Invoice).status).toBe('paid')
  })

  test('fails when the test asks for it', async () => {
    const saved = await mandate()
    const payment = await createPayment({ metadata: { testRenewalOutcome: 'failed' }, recurring: { ...saved, mode: 'renewal' } })
    expect(payment.status).toBe('failed')
  })

  test('waits for the customer when the bank asks them to confirm', async () => {
    const saved = await mandate()
    const payment = await createPayment({ metadata: { testRenewalOutcome: 'pending' }, recurring: { ...saved, mode: 'renewal' } })
    expect(payment.status).toBe('pending')
    expect(payment.checkoutUrl).toBeTruthy()
    await settleTestPayment(payload, { outcome: 'paid', paymentId: payment.id })
    expect((await read(payment.id)).status).toBe('succeeded')
  })

  test('needs a mandate of the test provider', async () => {
    await refusedOn(createPayment({ recurring: { mode: 'renewal' } }), 'recurring.mandateId')
    await refusedOn(createPayment({ recurring: { mandateId: 'mdt_other', mode: 'renewal' } }), 'recurring.mandateId')
  })
})

describe('refusals', () => {
  test('a provider that cannot charge saved payment methods', async () => {
    await refusedOn(createPayment({ provider: 'manual', recurring: { mode: 'first' } }), 'recurring.mode')
  })

  test('recurring sent by an API caller, even one that may create payments', async () => {
    await refusedOn(createPayment({ recurring: { mode: 'first' } }, { overrideAccess: false }), 'recurring')
  })

  test('a payment without recurring is created as before by an API caller', async () => {
    const payment = await createPayment({}, { overrideAccess: false })
    expect(payment.status).toBe('pending')
  })

  test('settleTestPayment on a payment of another provider', async () => {
    const payment = await createPayment({ provider: 'manual' })
    await expect(settleTestPayment(payload, { outcome: 'paid', paymentId: payment.id })).rejects.toThrow(/test provider/)
  })
})
