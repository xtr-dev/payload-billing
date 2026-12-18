// Stripe saved payment methods with a mocked Stripe client: a first payment creates or reuses
// the Stripe customer and asks to keep the payment method (setup_future_usage off_session),
// its payment method is stored once it succeeds, and a renewal charges that payment method
// off session, mapping a decline to failed and a bank that wants the customer to pending.
import { beforeEach, describe, expect, test, vi } from 'vitest'

const stripe = {
  customers: { create: vi.fn() },
  paymentIntents: { create: vi.fn() },
}
vi.mock('stripe', () => ({
  default: class {
    customers = stripe.customers
    paymentIntents = stripe.paymentIntents
  },
}))

import { stripeProvider } from '../src/providers/stripe'

const makePayload = (): any => ({ logger: { child: () => ({ debug() {}, error() {}, info() {}, warn() {} }) } })

let provider: ReturnType<typeof stripeProvider>
let payload: any

beforeEach(async () => {
  vi.clearAllMocks()
  provider = stripeProvider({ secretKey: 'sk_test_x' })
  payload = makePayload()
  await provider.onInit(payload)
})

const intent = (over: Record<string, unknown> = {}) => ({ client_secret: 'secret', id: 'pi_1', status: 'requires_payment_method', ...over })

/** An error as the Stripe SDK throws it for a declined off-session charge. */
const declined = (code: string, paymentIntent: Record<string, unknown>) =>
  Object.assign(new Error('Your card was declined.'), { code, payment_intent: paymentIntent, type: 'StripeCardError' })

describe('stripe recurring payments', () => {
  test('says it supports them', () => {
    expect(provider.supportsRecurring).toBe(true)
  })

  test('a first payment creates the customer and keeps the payment method for later', async () => {
    stripe.customers.create.mockResolvedValue({ id: 'cus_new' })
    stripe.paymentIntents.create.mockResolvedValue(intent())
    const payment = await provider.initPayment(payload, { amount: 1500, currency: 'EUR', recurring: { mode: 'first' } } as any)

    expect(stripe.customers.create).toHaveBeenCalledWith({})
    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_new', setup_future_usage: 'off_session' }),
    )
    expect(payment).toMatchObject({ providerId: 'pi_1', recurring: { customerId: 'cus_new', mode: 'first' } })
  })

  test('a first payment for a known customer reuses it', async () => {
    stripe.paymentIntents.create.mockResolvedValue(intent())
    await provider.initPayment(payload, { amount: 1500, currency: 'EUR', recurring: { customerId: 'cus_known', mode: 'first' } } as any)
    expect(stripe.customers.create).not.toHaveBeenCalled()
    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_known' }))
  })

  test('a renewal charges the saved payment method off session', async () => {
    stripe.paymentIntents.create.mockResolvedValue(intent({ id: 'pi_2', status: 'succeeded' }))
    const payment = await provider.initPayment(payload, {
      amount: 1500,
      currency: 'EUR',
      recurring: { customerId: 'cus_known', mandateId: 'pm_1', mode: 'renewal' },
    } as any)

    const params = stripe.paymentIntents.create.mock.calls[0][0]
    expect(params).toMatchObject({ confirm: true, customer: 'cus_known', off_session: true, payment_method: 'pm_1' })
    expect(params).not.toHaveProperty('automatic_payment_methods')
    expect(payment).toMatchObject({ providerId: 'pi_2', status: 'succeeded' })
  })

  test('a declined renewal is failed', async () => {
    stripe.paymentIntents.create.mockRejectedValue(
      declined('card_declined', intent({ id: 'pi_3', last_payment_error: { code: 'card_declined' } })),
    )
    const payment = await provider.initPayment(payload, {
      amount: 1500,
      currency: 'EUR',
      recurring: { customerId: 'cus_known', mandateId: 'pm_1', mode: 'renewal' },
    } as any)
    expect(payment).toMatchObject({ providerId: 'pi_3', status: 'failed' })
  })

  test('a renewal the bank wants the customer to confirm is pending', async () => {
    stripe.paymentIntents.create.mockRejectedValue(
      declined('authentication_required', intent({ id: 'pi_4', last_payment_error: { code: 'authentication_required' } })),
    )
    const payment = await provider.initPayment(payload, {
      amount: 1500,
      currency: 'EUR',
      recurring: { customerId: 'cus_known', mandateId: 'pm_1', mode: 'renewal' },
    } as any)
    expect(payment).toMatchObject({ providerId: 'pi_4', status: 'pending' })
  })

  test('another Stripe error is thrown', async () => {
    stripe.paymentIntents.create.mockRejectedValue(Object.assign(new Error('No such customer'), { type: 'StripeInvalidRequestError' }))
    await expect(
      provider.initPayment(payload, { amount: 1500, currency: 'EUR', recurring: { customerId: 'cus_x', mandateId: 'pm_1', mode: 'renewal' } } as any),
    ).rejects.toThrow('No such customer')
  })

  test('a renewal without a customer and a payment method is refused', async () => {
    await expect(
      provider.initPayment(payload, { amount: 1500, currency: 'EUR', recurring: { mode: 'renewal' } } as any),
    ).rejects.toMatchObject({ data: { errors: [{ path: 'recurring.mandateId' }] }, status: 400 })
  })
})
