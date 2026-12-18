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

/** The whole answer of the status endpoint: the outcome with the scenario and method it names. */
const sessionReport = async (payment: Payment) => {
  const response = await handler('/payload-billing/test/status/:id')({
    payload,
    url: `http://localhost/api/payload-billing/test/status/${payment.providerId}`,
  })
  return (await response.json()) as { method?: string; scenario?: string; status: string }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Picks a scenario on the checkout page and waits until the provider has processed it. The
 * session reports `pending` from the moment the scenario is picked until it is processed, so
 * for scenarios that end as `pending` the wait is the scenario's delay plus a margin instead.
 */
const processScenario = async (payment: Payment, scenarioId: string, method = 'ideal') => {
  const response = await handler('/payload-billing/test/process')({
    json: () => Promise.resolve({ method, providerId: payment.providerId, scenarioId }),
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

// The status endpoint answers with an outcome, a scenario name and a method. They have to belong
// together: the scenario and method named are the ones that gave the payment the outcome
// reported, not whatever was picked last on a checkout page that keeps working after the payment
// has settled.
describe('what the status endpoint names as scenario and method', () => {
  test('a scenario that is not applied leaves the scenario and method that settled the payment', async () => {
    const payment = await newPayment()
    await processScenario(payment, 'instant-success', 'ideal')
    expect(await sessionReport(payment)).toEqual({ method: 'iDEAL', scenario: 'Instant Success', status: 'paid' })

    await processScenario(payment, 'declined-payment', 'creditcard')

    expect((await reload(payment.id)).status).toBe('succeeded')
    expect(await sessionReport(payment)).toEqual({ method: 'iDEAL', scenario: 'Instant Success', status: 'paid' })
  })

  test('a scenario that is applied replaces them', async () => {
    const payment = await newPayment()
    await processScenario(payment, 'declined-payment', 'creditcard')
    expect(await sessionReport(payment)).toEqual({ method: 'Credit Card', scenario: 'Declined Payment', status: 'failed' })

    await processScenario(payment, 'instant-success', 'paypal')
    expect(await sessionReport(payment)).toEqual({ method: 'PayPal', scenario: 'Instant Success', status: 'paid' })
  })

  test('while a scenario waits for its delay, the answer is pending with that scenario', async () => {
    const payment = await newPayment()
    await processScenario(payment, 'instant-success', 'ideal')

    const response = await handler('/payload-billing/test/process')({
      json: () => Promise.resolve({ method: 'paypal', providerId: payment.providerId, scenarioId: 'declined-payment' }),
      payload,
    })
    expect(response.status).toBe(200)
    expect(await sessionReport(payment)).toEqual({ method: 'PayPal', scenario: 'Declined Payment', status: 'pending' })
  })

  // Each call to the process endpoint starts a timer of its own. A scenario with a long delay
  // that is followed by one with a short delay must still apply its own outcome when its timer
  // fires, not the outcome of the scenario picked after it.
  test('two scenarios picked shortly after each other each apply their own outcome', async () => {
    const payment = await newPayment()
    const pick = (scenarioId: string, method: string) =>
      handler('/payload-billing/test/process')({
        json: () => Promise.resolve({ method, providerId: payment.providerId, scenarioId }),
        payload,
      })
    // Delayed Success takes 3000 ms and Cancelled Payment 1000 ms, so the cancellation is
    // written first and the success two seconds later
    await pick('delayed-success', 'ideal')
    await pick('cancelled-payment', 'creditcard')

    const deadline = Date.now() + 20_000
    while ((await reload(payment.id)).status !== 'succeeded') {
      if (Date.now() > deadline) {throw new Error('Delayed Success was not applied in time')}
      await wait(100)
    }
    // The session is updated right after the payment is written
    await wait(500)
    expect(await sessionReport(payment)).toEqual({ method: 'iDEAL', scenario: 'Delayed Success', status: 'paid' })
  })
})

// The Stripe and Mollie webhooks point an invoice at the payment that paid it. The test provider
// stands in for them during development, so a checkout written against it has to find the same
// link: `invoice.payment` set when the payment covers the invoice, and left alone when not.
describe('a paid scenario and the invoice of the payment', () => {
  /** An open invoice and a test payment that points at it; the invoice has no payment yet. */
  const invoiceWithPayment = async (invoiced: number, paid: number) => {
    const invoice = (await payload.create({
      collection: 'invoices',
      data: {
        billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
        currency: 'EUR',
        customerInfo: { name: 'Invoice link', email: 'invoice-link@example.com' },
        items: [{ description: 'Item', quantity: 1, unitAmount: invoiced }],
        status: 'open',
      } as any,
      depth: 0,
    })) as unknown as Invoice
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: paid, currency: 'EUR', invoice: invoice.id, provider: 'test' } as any,
      depth: 0,
    })) as unknown as Payment
    return { invoice, payment }
  }

  const reloadInvoice = async (invoice: Invoice) =>
    (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice

  test('marks the invoice paid and sets invoice.payment', async () => {
    const { invoice, payment } = await invoiceWithPayment(2500, 2500)
    expect((await reloadInvoice(invoice)).payment ?? null).toBeNull()

    await processScenario(payment, 'instant-success')

    const paid = await reloadInvoice(invoice)
    expect(paid.status).toBe('paid')
    expect(paid.payment).toEqual(payment.id)
  })

  test('leaves an invoice the payment does not cover open and without a payment', async () => {
    const { invoice, payment } = await invoiceWithPayment(2500, 2499)

    await processScenario(payment, 'instant-success')

    expect((await reload(payment.id)).status).toBe('succeeded')
    const open = await reloadInvoice(invoice)
    expect(open.status).toBe('open')
    expect(open.payment ?? null).toBeNull()
  })

  test('a scenario that does not pay leaves the invoice without a payment', async () => {
    const { invoice, payment } = await invoiceWithPayment(2500, 2500)

    await processScenario(payment, 'declined-payment')

    const open = await reloadInvoice(invoice)
    expect(open.status).toBe('open')
    expect(open.payment ?? null).toBeNull()
  })
})

// The endpoint identifies the payment by its id at the test provider (`payment.providerId`,
// `test_pay_…`). The body field for it is `providerId`; `paymentId` is its older name and is
// still accepted, because custom checkout pages post it.
describe('the body of POST /payload-billing/test/process', () => {
  const process = (body: Record<string, unknown>) =>
    handler('/payload-billing/test/process')({ json: () => Promise.resolve(body), payload })

  const settled = async (payment: Payment) => {
    const deadline = Date.now() + 15_000
    while ((await sessionStatus(payment)) === 'pending') {
      if (Date.now() > deadline) {throw new Error('The scenario was not processed in time')}
      await wait(50)
    }
    return (await reload(payment.id)).status
  }

  test.each(['providerId', 'paymentId'])('takes the provider payment id as %s', async (field) => {
    const payment = await newPayment()
    const response = await process({ [field]: payment.providerId, method: 'ideal', scenarioId: 'instant-success' })
    expect(response.status).toBe(200)
    expect(await settled(payment)).toBe('succeeded')
  })

  test('takes both fields when they agree and refuses them when they differ', async () => {
    const payment = await newPayment()
    const other = await newPayment()

    const differing = await process({
      method: 'ideal',
      paymentId: other.providerId,
      providerId: payment.providerId,
      scenarioId: 'instant-success',
    })
    expect(differing.status).toBe(400)
    expect(((await differing.json()) as { error: string }).error).toMatch(/must be the same value/)
    await wait(300)
    expect((await reload(payment.id)).status).toBe('pending')
    expect((await reload(other.id)).status).toBe('pending')

    const agreeing = await process({
      method: 'ideal',
      paymentId: payment.providerId,
      providerId: payment.providerId,
      scenarioId: 'instant-success',
    })
    expect(agreeing.status).toBe(200)
    expect(await settled(payment)).toBe('succeeded')
  })

  test('answers a payment document id with a message that names the field to send', async () => {
    const payment = await newPayment()
    for (const field of ['providerId', 'paymentId']) {
      const response = await process({ [field]: String(payment.id), method: 'ideal', scenarioId: 'instant-success' })
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toMatch(/providerId \(test_pay_…\), not its document id/)
    }
    const missing = await process({ method: 'ideal', scenarioId: 'instant-success' })
    expect(missing.status).toBe(400)
    expect(((await missing.json()) as { error: string }).error).toMatch(/providerId is required/)
  })
})

// Sessions live in memory: a restart, or the hourly clean-up, loses them, and the status
// endpoint then rebuilds one from the stored payment. A payment written straight to the database
// has no session, which is the state after a restart. The rebuilt session must report what the
// payment is, or a checkout page that polls keeps showing "pending" for a paid payment.
describe('GET /payload-billing/test/status/:id for a payment without a session in memory', () => {
  const storedPayment = async (status: Payment['status'], raw?: Record<string, unknown>) => {
    const providerId = `test_pay_restart_${status}_${Date.now()}`
    await payload.db.create({
      collection: 'payments',
      data: {
        amount: 2500,
        currency: 'EUR',
        provider: 'test',
        providerData: raw ? { provider: 'test', raw, timestamp: new Date().toISOString() } : undefined,
        providerId,
        status,
      },
    })
    return { providerId } as Payment
  }

  test('reports a succeeded payment as paid, with the scenario and method it was paid with', async () => {
    const payment = await storedPayment('succeeded', { method: 'ideal', scenario: 'Instant Success', status: 'paid' })
    expect(await sessionReport(payment)).toEqual({ method: 'iDEAL', scenario: 'Instant Success', status: 'paid' })
  })

  test('reports a failed payment as failed', async () => {
    expect((await sessionReport(await storedPayment('failed'))).status).toBe('failed')
  })

  test('reports a pending payment as pending, without a scenario', async () => {
    expect(await sessionReport(await storedPayment('pending'))).toEqual({ status: 'pending' })
  })
})
