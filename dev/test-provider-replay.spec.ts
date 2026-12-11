// POST /payload-billing/test/process stands in for a provider webhook, and it can be called
// again for a payment that has already settled (the checkout URL keeps working). It must
// therefore follow the same rules as the Stripe and Mollie webhooks: a settled payment never
// moves back, so replaying the endpoint with "declined" cannot turn a paid payment into a failed
// one while its invoice stays paid. Runs the handlers Payload registered from the dev config
// against a real database, with the default scenarios and their real delays.
import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment } from '../src/index'

import { refundPayment } from '../src/index'

let payload: Payload

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  await payload.db.destroy?.()
  await rm(`${vitestSqlitePath()}`, { force: true })
  await rm(`${vitestSqlitePath()}-wal`, { force: true })
  await rm(`${vitestSqlitePath()}-shm`, { force: true })
})

const handler = (path: string) =>
  payload.config.endpoints.find((endpoint) => endpoint.path === path)!.handler as (req: any) => Promise<Response>

const newPayment = async () =>
  (await payload.create({
    collection: 'payments',
    data: { amount: 2500, currency: 'EUR', provider: 'test' } as any,
  })) as unknown as Payment

const reload = async (id: Payment['id']) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment

const sessionStatus = async (payment: Payment) => {
  const response = await handler('/payload-billing/test/status/:id')({
    payload,
    url: `http://localhost/api/payload-billing/test/status/${payment.providerId}`,
  })
  return ((await response.json()) as { status: string }).status
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Picks a scenario on the checkout page and waits until the provider has processed it. The
 * session reports `pending` from the moment the scenario is picked until it is processed, so
 * for scenarios that end as `pending` the wait is the scenario's delay plus a margin instead.
 */
const processScenario = async (payment: Payment, scenarioId: string) => {
  const response = await handler('/payload-billing/test/process')({
    json: () => Promise.resolve({ method: 'ideal', paymentId: payment.providerId, scenarioId }),
    payload,
  })
  expect(response.status).toBe(200)
  const { delay } = (await response.json()) as { delay: number }
  if (scenarioId === 'pending-payment') {
    await wait(delay + 1500)
    return
  }
  const deadline = Date.now() + delay + 15_000
  while ((await sessionStatus(payment)) === 'pending') {
    if (Date.now() > deadline) {throw new Error(`Scenario ${scenarioId} was not processed in time`)}
    await wait(50)
  }
}

describe('the default scenarios on an open payment', () => {
  test.concurrent.each([
    ['instant-success', 'succeeded', 'paid'],
    ['delayed-success', 'succeeded', 'paid'],
    ['cancelled-payment', 'canceled', 'cancelled'],
    ['declined-payment', 'failed', 'failed'],
    ['expired-payment', 'canceled', 'expired'],
    ['pending-payment', 'pending', 'pending'],
  ] as const)('%s leaves the payment %s', async (scenarioId, status, reported) => {
    const payment = await newPayment()
    await processScenario(payment, scenarioId)
    expect((await reload(payment.id)).status).toBe(status)
    expect(await sessionStatus(payment)).toBe(reported)
  })
})

describe('replaying the process endpoint on a settled payment', () => {
  test('a succeeded payment is not moved to failed, and its invoice stays paid', async () => {
    const payment = await newPayment()
    const invoice = (await payload.create({
      collection: 'invoices',
      data: {
        billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
        // An invoice is USD unless told otherwise, and only a payment in its currency settles it
        currency: payment.currency,
        customerInfo: { name: 'Replay', email: 'replay@example.com' },
        items: [{ description: 'Item', quantity: 1, unitAmount: payment.amount }],
        payment: payment.id,
      } as any,
    })) as unknown as Invoice

    await processScenario(payment, 'instant-success')
    expect((await reload(payment.id)).status).toBe('succeeded')
    const paidInvoice = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(paidInvoice.status).toBe('paid')

    await processScenario(payment, 'declined-payment')

    expect((await reload(payment.id)).status).toBe('succeeded')
    // The checkout page polls this: it must report what the payment is, not what was asked for
    expect(await sessionStatus(payment)).toBe('paid')
    const invoiceAfter = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(invoiceAfter.status).toBe('paid')
  })

  test.each(['cancelled-payment', 'expired-payment', 'pending-payment'])(
    'a succeeded payment stays succeeded after %s',
    async (scenarioId) => {
      const payment = await newPayment()
      await processScenario(payment, 'instant-success')
      await processScenario(payment, scenarioId)
      expect((await reload(payment.id)).status).toBe('succeeded')
    },
  )

  test('a refunded payment stays refunded', async () => {
    const payment = await newPayment()
    await processScenario(payment, 'instant-success')
    await refundPayment(payload, { paymentId: payment.id })
    expect((await reload(payment.id)).status).toBe('refunded')

    await processScenario(payment, 'declined-payment')
    expect((await reload(payment.id)).status).toBe('refunded')
    await processScenario(payment, 'instant-success')
    expect((await reload(payment.id)).status).toBe('refunded')
  })

  test('a declined payment can still be paid, as a customer retrying at a real provider can', async () => {
    const payment = await newPayment()
    await processScenario(payment, 'declined-payment')
    expect((await reload(payment.id)).status).toBe('failed')

    await processScenario(payment, 'instant-success')
    expect((await reload(payment.id)).status).toBe('succeeded')
    expect(await sessionStatus(payment)).toBe('paid')
  })

  test('processing the same outcome twice keeps the payment succeeded', async () => {
    const payment = await newPayment()
    await processScenario(payment, 'instant-success')
    await processScenario(payment, 'instant-success')
    expect((await reload(payment.id)).status).toBe('succeeded')
  })
})
