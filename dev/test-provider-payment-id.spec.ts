// A test payment's provider id is a capability: the checkout page and POST /test/process settle
// the payment for whoever presents it, without authentication. The id used to end in nine
// characters of Math.random(), which is not a secret: the generator's later output can be
// computed from a few earlier values, and a checkout URL shows one. The random part now comes
// from node:crypto.
import { afterEach, expect, test, vi } from 'vitest'

import { testProvider } from '../src/providers/test.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const newProviderId = async () => {
  const provider = testProvider({ enabled: true })!
  const payment: any = { amount: 1234, currency: 'eur' }
  // initPayment sets providerId on the payment it is given
  await provider.initPayment(null as any, payment)
  return payment.providerId as string
}

test('the id keeps its test_pay_<milliseconds>_ prefix and ends in 128 random bits', async () => {
  expect(await newProviderId()).toMatch(/^test_pay_\d{13}_[0-9a-f]{32}$/)
})

test('the id does not depend on Math.random', async () => {
  // With Math.random and the clock both fixed, the old id was the same for every payment
  vi.spyOn(Math, 'random').mockReturnValue(0.123456789)
  vi.spyOn(Date, 'now').mockReturnValue(1797000000000)

  const first = await newProviderId()
  const second = await newProviderId()

  expect(first).not.toBe(second)
  expect(Math.random).not.toHaveBeenCalled()
})
