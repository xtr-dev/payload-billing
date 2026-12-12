// Pending payments used to stay pending for good: a customer who abandoned a checkout left a
// payment that nothing ever closed. `expirePendingPayments` (and the job the
// `pendingPaymentExpiry` option registers for it) cancels payments that have been pending for
// longer than a threshold, but only after asking the provider what became of each, because a
// payment whose webhook was missed looks exactly like an abandoned one in the database:
//
// - what the provider reports is stored first, through the normal status path, so a payment
//   that was paid becomes `succeeded` and settles its invoice;
// - only a payment the provider still reports as open is marked `canceled`;
// - a provider that cannot be asked is skipped, `processing` payments are left alone, a failure
//   for one payment does not stop the others, and two runs do not cancel a payment twice;
// - a payment that is paid after the sweep canceled it (the provider is not told to cancel) is
//   not lost: the webhook moves it to `succeeded` and the invoice is paid.
//
// Own database: the config adds Mollie, Stripe and two stand-in providers, and a host hook.
import type { CollectionAfterChangeHook, Config, Payload } from 'payload'

import crypto, { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mollie = {
  paymentRefunds: { create: vi.fn(), page: vi.fn() },
  payments: { create: vi.fn(), get: vi.fn() },
}
vi.mock('@mollie/api-client', () => ({ default: () => mollie }))

import type { Invoice, Payment, PaymentProvider } from '../src/index'

import { PAYMENT_EXPIRY_TASK_SLUG, billingPlugin, expirePendingPayments } from '../src/index'
import { mollieProvider } from '../src/providers/mollie'
import { stripeProvider } from '../src/providers/stripe'
import { applyPaymentStatus } from '../src/providers/utils'
import { databaseAdapter, usesTransactions } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-pending-payment-expiry-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

const WEBHOOK_SECRET = 'whsec_expiry_test'
const HOUR = 60 * 60 * 1000

const emptyConfig = (): Config => ({ collections: [] }) as unknown as Config

describe('pendingPaymentExpiry config', () => {
  test('registers no task unless the option is set', () => {
    expect(billingPlugin({})(emptyConfig()).jobs).toBeUndefined()
    expect(billingPlugin({ pendingPaymentExpiry: false })(emptyConfig()).jobs).toBeUndefined()
  })

  test('registers the task scheduled every hour on the default queue', () => {
    const tasks = billingPlugin({ pendingPaymentExpiry: true })(emptyConfig()).jobs?.tasks
    expect(tasks?.map((task) => task.slug)).toEqual([PAYMENT_EXPIRY_TASK_SLUG])
    expect(tasks?.[0].schedule).toEqual([{ cron: '0 * * * *', queue: 'default' }])
  })

  test('takes a queue and a schedule, or no schedule, and keeps the tasks that are already there', () => {
    const config = emptyConfig()
    config.jobs = { tasks: [{ slug: 'hostTask', handler: () => ({ output: {} }) }] }
    const tasks = billingPlugin({
      pendingPaymentExpiry: { afterHours: 2, queue: 'billing', schedule: '*/15 * * * *' },
      refundJobs: true,
    })(config).jobs?.tasks
    expect(tasks?.map((task) => task.slug)).toEqual([
      'hostTask',
      'billingProcessRefund',
      'billingRefundSweep',
      PAYMENT_EXPIRY_TASK_SLUG,
    ])
    expect(tasks?.[3].schedule).toEqual([{ cron: '*/15 * * * *', queue: 'billing' }])

    const unscheduled = billingPlugin({ pendingPaymentExpiry: { schedule: false } })(emptyConfig()).jobs?.tasks
    expect(unscheduled?.[0].schedule).toBeUndefined()
  })

  test('a disabled plugin keeps the task registered (schema stays) but unscheduled', () => {
    const tasks = billingPlugin({ disabled: true, pendingPaymentExpiry: true })(emptyConfig()).jobs?.tasks
    expect(tasks?.map((task) => task.slug)).toEqual([PAYMENT_EXPIRY_TASK_SLUG])
    expect(tasks?.[0].schedule).toBeUndefined()
  })

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses afterHours %s at startup', (afterHours) => {
    expect(() => billingPlugin({ pendingPaymentExpiry: { afterHours } })(emptyConfig())).toThrow(
      'pendingPaymentExpiry.afterHours must be a positive number of hours',
    )
  })
})

describe('expirePendingPayments', () => {
  let payload: Payload
  let sequence = 0

  /**
   * What the stand-in provider `remote` holds per provider payment id: the status it reports,
   * or an error it answers with. A payment it does not know is reported as still open.
   */
  let remote: Map<string, Error | Payment['status']>
  /** Runs inside the stand-in provider's syncPayment, after its status write, to stage a race. */
  let afterRemoteSync: ((payment: Payment) => Promise<void>) | undefined
  /** When set, the stand-in provider reports that it did not store what it found. */
  let remoteStoresNothing: boolean
  const remoteSync = vi.fn()

  // A provider with the same contract as Mollie's syncPayment: ask, store through
  // applyPaymentStatus, answer whether the status was written.
  const remoteProvider: PaymentProvider = {
    key: 'remote',
    initPayment: (_payload, payment) => payment,
    syncPayment: async (instance, pluginConfig, payment) => {
      remoteSync(payment.id)
      const reported = remote.get(String(payment.providerId)) ?? 'pending'
      if (reported instanceof Error) {
        throw reported
      }
      if (remoteStoresNothing) {
        return false
      }
      const outcome = await applyPaymentStatus(
        instance,
        payment.id,
        reported,
        { provider: 'remote', raw: { status: reported }, timestamp: new Date().toISOString() },
        pluginConfig,
      )
      await afterRemoteSync?.(payment)
      return outcome === 'updated'
    },
  }
  // A provider that cannot be asked, like the test provider
  const silentProvider: PaymentProvider = { key: 'silent', initPayment: (_payload, payment) => payment }

  /** How often each payment changed to `canceled`, as a host hook on payments sees it. */
  let cancelTransitions: Map<string, number>
  const countCancels: CollectionAfterChangeHook = ({ doc, previousDoc }) => {
    if (doc.status === 'canceled' && previousDoc?.status !== 'canceled') {
      cancelTransitions.set(String(doc.id), (cancelTransitions.get(String(doc.id)) ?? 0) + 1)
    }
    return doc
  }

  beforeAll(async () => {
    const config = await buildConfig({
      db: databaseAdapter({ name: 'pending-payment-expiry', sqliteUrl: `file:${sqlitePath}` }),
      email: testEmailAdapter,
      graphQL: { disable: true },
      plugins: [
        billingPlugin({
          collections: {
            payments: {
              extend: (collection) => ({
                ...collection,
                hooks: {
                  ...collection.hooks,
                  afterChange: [...(collection.hooks?.afterChange ?? []), countCancels],
                },
              }),
            },
          },
          pendingPaymentExpiry: { afterHours: 6 },
          providers: [
            remoteProvider,
            silentProvider,
            mollieProvider({ apiKey: 'test_not_a_real_key' }),
            stripeProvider({ secretKey: 'sk_test_not_a_real_key', webhookSecret: WEBHOOK_SECRET }),
          ],
        }),
      ],
      secret: 'test-secret_key',
      typescript: { autoGenerate: false },
    })
    payload = await getPayload({ config })
    stripeClient().paymentIntents.retrieve = vi.fn()
    stripeClient().paymentIntents.cancel = vi.fn()
  })

  afterAll(async () => {
    try {
      await payload.db.destroy?.()
    } finally {
      await Promise.all([
        rm(sqlitePath, { force: true }),
        rm(`${sqlitePath}-wal`, { force: true }),
        rm(`${sqlitePath}-shm`, { force: true }),
      ])
    }
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    remote = new Map()
    afterRemoteSync = undefined
    remoteStoresNothing = false
    cancelTransitions = new Map()
    mollie.paymentRefunds.page.mockResolvedValue([])
    // Every test starts without open payments, so a run only meets the ones the test made
    await payload.db.deleteMany({ collection: 'payments', where: { status: { in: ['pending', 'processing'] } } })
  })

  const newInvoice = async () =>
    (await payload.create({
      collection: 'invoices',
      data: {
        billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
        currency: 'EUR',
        customerInfo: { name: 'Expiry', email: 'expiry@example.com' },
        items: [{ description: 'Item', quantity: 1, unitAmount: 5000 }],
        status: 'open',
      } as any,
      depth: 0,
    })) as unknown as Invoice

  /**
   * A payment that was created `ageHours` ago, written below the collection hooks so that its
   * `createdAt` can lie in the past and no provider is called.
   */
  const agedPayment = async (
    ageHours: number,
    { invoice, provider = 'remote', status = 'pending' }: { invoice?: Invoice; provider?: string; status?: Payment['status'] } = {},
  ) => {
    const createdAt = new Date(Date.now() - ageHours * HOUR).toISOString()
    return (await payload.db.create({
      collection: 'payments',
      data: {
        amount: 5000,
        createdAt,
        currency: 'EUR',
        invoice: invoice?.id,
        provider,
        providerData: { provider, raw: { checkout: 'kept' }, timestamp: createdAt },
        providerId: `${provider}_expiry_${process.pid}_${++sequence}`,
        returnToken: randomUUID(),
        status,
        updatedAt: createdAt,
        version: 1,
      },
    })) as unknown as Payment
  }

  const stored = async (payment: Payment) =>
    (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment

  const storedInvoice = async (invoice: Invoice) =>
    (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice

  const ids = (payments: Payment[]) => payments.map((payment) => payment.id)

  /**
   * The Stripe client the provider made in onInit. It is the real SDK, which the webhook tests
   * need for checking signatures, with the PaymentIntent calls replaced in `beforeAll` so that
   * nothing is sent to Stripe.
   */
  const stripeClient = () =>
    (payload as any)[Symbol.for('@xtr-dev/payload-billing/stripe')] as {
      paymentIntents: { cancel: ReturnType<typeof vi.fn>; retrieve: ReturnType<typeof vi.fn> }
    }

  /** What Stripe answers when a PaymentIntent is retrieved, per PaymentIntent id. */
  const stripeReports = (intents: Record<string, Record<string, unknown>>) => {
    stripeClient().paymentIntents.retrieve.mockImplementation((id: string) =>
      Promise.resolve({ id, last_payment_error: null, ...intents[id] }),
    )
  }

  test('cancels a payment that is older than the threshold and still open at the provider', async () => {
    const old = await agedPayment(30)
    const recent = await agedPayment(1)

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(ids(result.canceled)).toEqual([old.id])
    expect(result.updated).toEqual([])
    expect(result.skipped).toEqual([])
    expect(result.failed).toEqual([])
    const canceled = await stored(old)
    expect(canceled.status).toBe('canceled')
    // The provider's data stays, and a timestamp tells this cancel from one the provider made
    expect(canceled.providerData).toMatchObject({ expiredAt: expect.any(String), provider: 'remote' })
    expect(cancelTransitions.get(String(old.id))).toBe(1)

    // The provider is only asked about payments past the threshold
    expect((await stored(recent)).status).toBe('pending')
    expect(remoteSync).toHaveBeenCalledTimes(1)
    expect(remoteSync).toHaveBeenCalledWith(old.id)
  })

  test('takes the threshold from the pendingPaymentExpiry option when none is passed', async () => {
    const sevenHours = await agedPayment(7)
    const fiveHours = await agedPayment(5)

    const result = await expirePendingPayments(payload)

    expect(ids(result.canceled)).toEqual([sevenHours.id])
    expect((await stored(fiveHours)).status).toBe('pending')
  })

  test('stores a payment the provider reports as paid as succeeded, and settles its invoice', async () => {
    const invoice = await newInvoice()
    const payment = await agedPayment(30, { invoice })
    remote.set(String(payment.providerId), 'succeeded')

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(result.canceled).toEqual([])
    expect(ids(result.updated)).toEqual([payment.id])
    expect(result.updated[0].status).toBe('succeeded')
    expect((await stored(payment)).status).toBe('succeeded')
    const paid = await storedInvoice(invoice)
    expect(paid.status).toBe('paid')
    expect(paid.payment).toEqual(payment.id)
    expect(cancelTransitions.size).toBe(0)
  })

  test.each(['failed', 'canceled', 'processing'] as const)(
    'stores the status %s the provider reports and does not cancel on top of it',
    async (reported) => {
      const payment = await agedPayment(30)
      remote.set(String(payment.providerId), reported)

      const result = await expirePendingPayments(payload, { afterHours: 24 })

      expect(result.canceled).toEqual([])
      expect(ids(result.updated)).toEqual([payment.id])
      const after = await stored(payment)
      expect(after.status).toBe(reported)
      // Canceled by the provider, not by the sweep
      expect(after.providerData).not.toHaveProperty('expiredAt')
    },
  )

  test('leaves processing payments alone, however old', async () => {
    const processing = await agedPayment(24 * 30, { status: 'processing' })

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(result).toEqual({ canceled: [], failed: [], skipped: [], updated: [] })
    expect((await stored(processing)).status).toBe('processing')
    expect(remoteSync).not.toHaveBeenCalled()
  })

  test('skips and counts payments of a provider that cannot be asked, and payments without a provider id', async () => {
    const silent = await agedPayment(30, { provider: 'silent' })
    const noProviderId = await agedPayment(30)
    await payload.db.updateOne({ id: noProviderId.id, collection: 'payments', data: { providerId: null } })

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(result.canceled).toEqual([])
    expect(result.failed).toEqual([])
    expect(result.skipped).toEqual([
      { paymentId: silent.id, reason: 'Provider "silent" cannot be asked for a payment\'s status' },
      { paymentId: noProviderId.id, reason: 'The payment has no provider payment id' },
    ])
    for (const payment of [silent, noProviderId]) {
      expect((await stored(payment)).status).toBe('pending')
    }
  })

  test('goes on after a provider error for one payment and reports it', async () => {
    const first = await agedPayment(40)
    const broken = await agedPayment(35)
    const last = await agedPayment(30)
    remote.set(String(broken.providerId), new Error('provider answered 503'))

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(ids(result.canceled)).toEqual([first.id, last.id])
    expect(result.failed).toEqual([{ error: 'provider answered 503', paymentId: broken.id }])
    expect((await stored(broken)).status).toBe('pending')

    // The next run tries the failed one again
    remote.delete(String(broken.providerId))
    const next = await expirePendingPayments(payload, { afterHours: 24 })
    expect(ids(next.canceled)).toEqual([broken.id])
  })

  test('does not cancel when the provider\'s answer could not be stored', async () => {
    const payment = await agedPayment(30)
    remoteStoresNothing = true

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(result.canceled).toEqual([])
    expect(result.skipped).toEqual([
      { paymentId: payment.id, reason: "The provider's status could not be stored; the next run asks again" },
    ])
    expect((await stored(payment)).status).toBe('pending')
  })

  test('does not cancel a payment a webhook moved on between the sync and the cancel', async () => {
    const paidMeanwhile = await agedPayment(30)
    // The provider said "open"; right after, its webhook reports the payment as paid
    afterRemoteSync = async (payment) => {
      await applyPaymentStatus(
        payload,
        payment.id,
        'succeeded',
        { provider: 'remote', raw: {}, timestamp: new Date().toISOString() },
        { providers: [] },
      )
    }

    const result = await expirePendingPayments(payload, { afterHours: 24 })

    expect(result.canceled).toEqual([])
    expect(ids(result.updated)).toEqual([paidMeanwhile.id])
    expect((await stored(paidMeanwhile)).status).toBe('succeeded')
    expect(cancelTransitions.size).toBe(0)
  })

  test('the cancel write is refused for a payment that is no longer pending', async () => {
    // The write the sweep ends with, against a payment that became `processing` after the sweep
    // read it: the general transition rule would allow processing -> canceled
    const payment = await agedPayment(30, { status: 'processing' })

    const outcome = await applyPaymentStatus(
      payload,
      payment.id,
      'canceled',
      { provider: 'remote', raw: {}, timestamp: new Date().toISOString() },
      { providers: [] },
      { onlyFrom: ['pending'] },
    )

    expect(outcome).toBe('refused')
    expect((await stored(payment)).status).toBe('processing')
  })

  test('two runs at the same time cancel each payment once', async () => {
    const payments = await Promise.all([agedPayment(50), agedPayment(45), agedPayment(40), agedPayment(35)])

    const runs = await Promise.all([
      expirePendingPayments(payload, { afterHours: 24 }),
      expirePendingPayments(payload, { afterHours: 24 }),
    ])
    // A payment both runs met at the same moment can be left for the next run by both
    const last = await expirePendingPayments(payload, { afterHours: 24 })

    const canceled = [...runs, last].flatMap((run) => ids(run.canceled))
    expect([...canceled].sort()).toEqual(ids(payments).sort())
    for (const payment of payments) {
      expect((await stored(payment)).status).toBe('canceled')
      expect(cancelTransitions.get(String(payment.id))).toBe(1)
    }
  })

  // Two server processes do not share the in-process bookkeeping of a run, so what keeps them
  // apart is the conditional write alone. Two cancel writes for the same payment stand in for
  // them here. Without transactions that write has a gap (see applyPaymentStatus), so only the
  // outcome is checked there, not the number of writes.
  test('two cancel writes at the same moment leave the payment canceled, written once with transactions', async () => {
    const payment = await agedPayment(30)
    const cancel = () =>
      applyPaymentStatus(
        payload,
        payment.id,
        'canceled',
        { provider: 'remote', raw: {}, timestamp: new Date().toISOString() },
        { providers: [] },
        { onlyFrom: ['pending'] },
      )

    // MongoDB aborts the transaction of the writer that loses, which rejects instead of
    // answering `conflict`
    const outcomes = await Promise.allSettled([cancel(), cancel()])

    expect((await stored(payment)).status).toBe('canceled')
    const written = outcomes.filter((outcome) => outcome.status === 'fulfilled' && outcome.value === 'updated')
    expect(written.length).toBeGreaterThanOrEqual(1)
    if (usesTransactions) {
      expect(written).toHaveLength(1)
      expect(cancelTransitions.get(String(payment.id))).toBe(1)
    }
  })

  describe('with Mollie', () => {
    test('cancels a payment Mollie still reports as open, and stores one Mollie reports as paid or expired', async () => {
      const invoice = await newInvoice()
      const open = await agedPayment(30, { provider: 'mollie' })
      const paid = await agedPayment(30, { invoice, provider: 'mollie' })
      const expired = await agedPayment(30, { provider: 'mollie' })
      const statuses: Record<string, string> = {
        [String(expired.providerId)]: 'expired',
        [String(open.providerId)]: 'open',
        [String(paid.providerId)]: 'paid',
      }
      mollie.payments.get.mockImplementation((id: string) => Promise.resolve({ id, status: statuses[id] }))

      const result = await expirePendingPayments(payload, { afterHours: 24 })

      expect(ids(result.canceled)).toEqual([open.id])
      expect(ids(result.updated)).toEqual([paid.id, expired.id])
      expect(result.failed).toEqual([])
      expect((await stored(open)).providerData).toMatchObject({ expiredAt: expect.any(String), status: 'open' })
      expect((await stored(paid)).status).toBe('succeeded')
      expect((await storedInvoice(invoice)).status).toBe('paid')
      const expiredAtMollie = await stored(expired)
      expect(expiredAtMollie.status).toBe('canceled')
      expect(expiredAtMollie.providerData).not.toHaveProperty('expiredAt')
    })

    test('lists a payment Mollie cannot be asked about as failed and leaves it pending', async () => {
      const payment = await agedPayment(30, { provider: 'mollie' })
      mollie.payments.get.mockRejectedValue(new Error('Mollie is unreachable'))

      const result = await expirePendingPayments(payload, { afterHours: 24 })

      expect(result.failed).toEqual([{ error: 'Mollie is unreachable', paymentId: payment.id }])
      expect((await stored(payment)).status).toBe('pending')
    })
  })

  describe('with Stripe', () => {
    test('cancels a payment Stripe still reports as open, and stores one Stripe reports as paid, declined or canceled', async () => {
      const invoice = await newInvoice()
      const open = await agedPayment(30, { provider: 'stripe' })
      const paid = await agedPayment(30, { invoice, provider: 'stripe' })
      const declined = await agedPayment(30, { provider: 'stripe' })
      const canceledAtStripe = await agedPayment(30, { provider: 'stripe' })
      stripeReports({
        [String(canceledAtStripe.providerId)]: { status: 'canceled' },
        [String(declined.providerId)]: { last_payment_error: { code: 'card_declined' }, status: 'requires_payment_method' },
        [String(open.providerId)]: { status: 'requires_payment_method' },
        [String(paid.providerId)]: { status: 'succeeded' },
      })

      const result = await expirePendingPayments(payload, { afterHours: 24 })

      expect(ids(result.canceled)).toEqual([open.id])
      expect(ids(result.updated)).toEqual([paid.id, declined.id, canceledAtStripe.id])
      expect(result.skipped).toEqual([])
      expect(result.failed).toEqual([])
      const expired = await stored(open)
      expect(expired.status).toBe('canceled')
      expect(expired.providerData).toMatchObject({
        expiredAt: expect.any(String),
        provider: 'stripe',
        raw: { id: open.providerId, status: 'requires_payment_method' },
      })
      expect(cancelTransitions.get(String(open.id))).toBe(1)
      expect((await stored(paid)).status).toBe('succeeded')
      expect((await storedInvoice(invoice)).status).toBe('paid')
      expect((await stored(declined)).status).toBe('failed')
      const atStripe = await stored(canceledAtStripe)
      expect(atStripe.status).toBe('canceled')
      expect(atStripe.providerData).not.toHaveProperty('expiredAt')
      // The PaymentIntent itself stays open at Stripe: the sweep only reads
      expect(stripeClient().paymentIntents.cancel).not.toHaveBeenCalled()
    })

    test('leaves a payment Stripe is processing alone', async () => {
      const payment = await agedPayment(30, { provider: 'stripe' })
      stripeReports({ [String(payment.providerId)]: { status: 'processing' } })

      const result = await expirePendingPayments(payload, { afterHours: 24 })

      expect(result.canceled).toEqual([])
      expect(ids(result.updated)).toEqual([payment.id])
      expect((await stored(payment)).status).toBe('processing')
    })

    test('leaves an authorised payment that waits for capture pending, and stores the capture or the lapsed authorisation later', async () => {
      const invoice = await newInvoice()
      const captured = await agedPayment(30, { invoice, provider: 'stripe' })
      const lapsed = await agedPayment(30, { provider: 'stripe' })
      stripeReports({
        [String(captured.providerId)]: { amount_capturable: 5000, status: 'requires_capture' },
        [String(lapsed.providerId)]: { amount_capturable: 5000, status: 'requires_capture' },
      })

      const held = await expirePendingPayments(payload, { afterHours: 24 })

      expect(held.canceled).toEqual([])
      expect(held.updated).toEqual([])
      expect(held.failed).toEqual([])
      expect(held.skipped).toEqual([
        { paymentId: captured.id, reason: 'The payment is authorised and waits for capture' },
        { paymentId: lapsed.id, reason: 'The payment is authorised and waits for capture' },
      ])
      const authorised = await stored(captured)
      expect(authorised.status).toBe('pending')
      expect(authorised.providerData).toMatchObject({ provider: 'stripe', raw: { status: 'requires_capture' } })
      expect(authorised.providerData).not.toHaveProperty('expiredAt')
      expect(cancelTransitions.size).toBe(0)
      // Authorised is not paid
      expect((await storedInvoice(invoice)).status).toBe('open')

      // The host captures one; Stripe cancels the other when its authorisation runs out
      stripeReports({
        [String(captured.providerId)]: { amount_capturable: 0, status: 'succeeded' },
        [String(lapsed.providerId)]: { cancellation_reason: 'automatic', status: 'canceled' },
      })

      const later = await expirePendingPayments(payload, { afterHours: 24 })

      expect(later.canceled).toEqual([])
      expect(later.skipped).toEqual([])
      expect(ids(later.updated)).toEqual([captured.id, lapsed.id])
      expect((await stored(captured)).status).toBe('succeeded')
      expect((await storedInvoice(invoice)).status).toBe('paid')
      const canceledAtStripe = await stored(lapsed)
      expect(canceledAtStripe.status).toBe('canceled')
      expect(canceledAtStripe.providerData).not.toHaveProperty('expiredAt')
    })

    test('a custom provider keeps its authorised payments out of the sweep through isAwaitingCapture', async () => {
      const authorised = await agedPayment(30)
      const open = await agedPayment(30)
      remoteProvider.isAwaitingCapture = (payment) => payment.id === authorised.id
      try {
        const result = await expirePendingPayments(payload, { afterHours: 24 })

        expect(ids(result.canceled)).toEqual([open.id])
        expect(result.skipped).toEqual([
          { paymentId: authorised.id, reason: 'The payment is authorised and waits for capture' },
        ])
        expect((await stored(authorised)).status).toBe('pending')
      } finally {
        delete remoteProvider.isAwaitingCapture
      }
    })

    test('lists a payment Stripe cannot be asked about as failed and leaves it pending', async () => {
      const payment = await agedPayment(30, { provider: 'stripe' })
      stripeClient().paymentIntents.retrieve.mockRejectedValue(new Error('Stripe is unreachable'))

      const result = await expirePendingPayments(payload, { afterHours: 24 })

      expect(result.failed).toEqual([{ error: 'Stripe is unreachable', paymentId: payment.id }])
      expect((await stored(payment)).status).toBe('pending')
    })
  })

  describe('a payment that is paid after it was canceled', () => {
    /** Delivers a Stripe PaymentIntent event for the payment, signed as Stripe signs it. */
    const deliver = (payment: Payment, type: string, status: string) => {
      const object = { id: payment.providerId, amount: payment.amount, currency: 'eur', status }
      const body = JSON.stringify({ id: `evt_${payment.providerId}`, type, data: { object } })
      const timestamp = Math.floor(Date.now() / 1000)
      const mac = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')
      return handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/payload-billing/stripe/webhook', {
          body,
          headers: { 'stripe-signature': `t=${timestamp},v1=${mac}` },
          method: 'POST',
        }),
      })
    }
    const deliverSucceeded = (payment: Payment) => deliver(payment, 'payment_intent.succeeded', 'succeeded')

    test('becomes succeeded through the webhook and pays its invoice', async () => {
      // The sweep does not cancel the PaymentIntent, so the customer can still pay it
      const invoice = await newInvoice()
      const payment = await agedPayment(30, { invoice, provider: 'stripe' })
      stripeReports({ [String(payment.providerId)]: { status: 'requires_payment_method' } })
      expect(ids((await expirePendingPayments(payload, { afterHours: 24 })).canceled)).toEqual([payment.id])
      expect((await stored(payment)).status).toBe('canceled')
      expect((await storedInvoice(invoice)).status).toBe('open')

      expect((await deliverSucceeded(payment)).status).toBe(200)

      expect((await stored(payment)).status).toBe('succeeded')
      const paid = await storedInvoice(invoice)
      expect(paid.status).toBe('paid')
      expect(paid.payment).toEqual(payment.id)
    })

    test('an authorised payment stays pending through the webhook and pays its invoice once captured', async () => {
      const invoice = await newInvoice()
      const payment = await agedPayment(1, { invoice, provider: 'stripe' })

      expect((await deliver(payment, 'payment_intent.amount_capturable_updated', 'requires_capture')).status).toBe(200)

      const authorised = await stored(payment)
      expect(authorised.status).toBe('pending')
      expect(authorised.providerData).toMatchObject({ raw: { status: 'requires_capture' } })
      expect((await storedInvoice(invoice)).status).toBe('open')

      expect((await deliverSucceeded(payment)).status).toBe(200)

      expect((await stored(payment)).status).toBe('succeeded')
      const paid = await storedInvoice(invoice)
      expect(paid.status).toBe('paid')
      expect(paid.payment).toEqual(payment.id)
    })

    test('with Mollie: a payment the sweep canceled is paid, and the Mollie webhook stores it', async () => {
      const invoice = await newInvoice()
      const payment = await agedPayment(30, { invoice, provider: 'mollie' })
      mollie.payments.get.mockImplementation((id: string) => Promise.resolve({ id, status: 'open' }))
      expect(ids((await expirePendingPayments(payload, { afterHours: 24 })).canceled)).toEqual([payment.id])

      mollie.payments.get.mockImplementation((id: string) => Promise.resolve({ id, status: 'paid' }))
      const response = await handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/payload-billing/mollie/webhook', {
          body: `id=${payment.providerId}`,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          method: 'POST',
        }),
      })

      expect(response.status).toBe(200)
      expect((await stored(payment)).status).toBe('succeeded')
      expect((await storedInvoice(invoice)).status).toBe('paid')
    })
  })

  test('the registered job runs the sweep with the configured threshold', async () => {
    const sevenHours = await agedPayment(7)
    const fiveHours = await agedPayment(5)

    await payload.jobs.queue({ input: {}, task: PAYMENT_EXPIRY_TASK_SLUG as never })
    await payload.jobs.run({ queue: 'default' })

    expect((await stored(sevenHours)).status).toBe('canceled')
    expect((await stored(fiveHours)).status).toBe('pending')
  })
})
