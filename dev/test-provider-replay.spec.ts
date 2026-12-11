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
    json: () => Promise.resolve({ method: 'ideal', providerId: payment.providerId, scenarioId }),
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
