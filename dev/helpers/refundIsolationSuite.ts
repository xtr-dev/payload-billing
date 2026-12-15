// Refunds on Postgres when the host raised the isolation level of Payload's transactions
// (`transactionOptions: { isolationLevel: 'repeatable read' }` or `'serializable'`).
//
// At those levels a transaction keeps reading the database as it was when its first statement
// ran. A request that waits for another refund of the same payment therefore does not see that
// refund once it is committed, which the default level (`read committed`) does show it. What
// Postgres offers instead is a serialization failure: it ends the transaction that writes a
// row another transaction has changed since. The plugin has to make two refunds of one payment
// meet on such a row, and answer the failure by trying again (its own calls) or by telling the
// caller to (a request over REST). A wrong figure must never be stored.
//
// The overlap is forced: hooks of the test hold a refund back between the plugin's own work
// and the commit, which is where two requests on two servers overlap by chance.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../../src/plugin/types/index'

import { refundPayment } from '../../src/index'
import { billingPlugin } from '../../src/plugin'
import { testProvider } from '../../src/providers/test'
import { usesPostgres } from './databaseAdapter'
import { staffUsers, withStaffWrites } from './staffAccess'
import { testEmailAdapter } from './testEmailAdapter'

/** How long the test's hooks hold a refund back before its transaction can commit, in milliseconds. */
const HOLD_MS = 150
const hold = () => new Promise((resolve) => setTimeout(resolve, HOLD_MS))

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}

/**
 * Declares the tests for one isolation level. Each level has a spec file of its own, because
 * Payload's REST handler keeps one instance per process and a spec file is one process.
 * Skipped on other databases: only Postgres has these levels.
 */
export const describeRefundsAtIsolationLevel = (isolationLevel: 'repeatable read' | 'serializable') =>
  describe.skipIf(!usesPostgres)(`refunds of one payment at the same moment, Postgres at ${isolationLevel}`, () => {
    let payload: Payload
    let token: string
    /** What the provider was asked to pay out, per payment. */
    const asked = new Map<string, number>()

    beforeAll(async () => {
      const provider = testProvider({ defaultDelay: 0, enabled: true })!
      const sendRefund = provider.refundPayment!
      provider.refundPayment = async (instance, args) => {
        const key = String(args.payment.id)
        asked.set(key, (asked.get(key) ?? 0) + args.amount)
        return sendRefund(instance, args)
      }
      const name = `refund-isolation-${isolationLevel.replace(' ', '-')}`
      const config = await buildConfig({
        admin: { user: 'users' },
        collections: [staffUsers],
        db: testDatabaseAdapter({ name, postgres: { transactionOptions: { isolationLevel } } }),
        email: testEmailAdapter,
        graphQL: { disable: true },
        plugins: [
          billingPlugin({
            collections: withStaffWrites({
              refunds: {
                extend: (collection) => ({
                  ...collection,
                  hooks: {
                    ...collection.hooks,
                    // After the plugin's own hooks: the split is calculated (beforeChange) and the
                    // payment's status derived (afterChange) by the time these wait.
                    afterChange: [...(collection.hooks?.afterChange ?? []), hold],
                    beforeChange: [...(collection.hooks?.beforeChange ?? []), hold],
                    // This host trusts whoever may write refunds to say that one was paid
                    // out, which a caller of the API cannot do otherwise. It is what lets two
                    // REST requests settle refunds at the same moment below.
                    beforeOperation: [
                      ...(collection.hooks?.beforeOperation ?? []),
                      ({ args, req }) => {
                        req.context.billingAllowStatusBack = true
                        return args
                      },
                    ],
                  },
                }),
              },
            }),
            providers: [provider],
          }),
        ],
        secret: 'test-secret_key',
        typescript: { autoGenerate: false },
      })
      payload = await getPayload({ config, key: name })
      const email = `staff-${process.pid}-${Date.now()}@example.com`
      await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as never })
      token = (await payload.login({ collection: 'users', data: { email, password: 'test-password' } })).token as string
    })

    afterAll(async () => {
      await payload.db.destroy?.()
    })

    const send = async (method: 'PATCH' | 'POST', url: string, body: unknown) => {
      const response = await handleEndpoints({
        config: payload.config,
        request: new Request(`http://localhost/api${url}`, {
          body: JSON.stringify(body),
          headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
          method,
        }),
      })
      return { body: (await response.json()) as { errors?: { message: string }[] }, status: response.status }
    }
    const post = (url: string, body: unknown) => send('POST', url, body)

    /**
     * A succeeded payment of 20888 for an invoice with 2550 tax in three rates. Halves and
     * quarters of it do not divide evenly, so a refund that is split as the first one when it
     * is not shows in the sums.
     */
    const paidInvoice = async (): Promise<{ invoice: Invoice; payment: Payment }> => {
      const invoice = (await payload.create({
        collection: 'invoices',
        data: {
          ...base,
          items: [
            { description: 'A', quantity: 1, taxRate: 21, unitAmount: 10001 },
            { description: 'B', quantity: 1, taxRate: 9, unitAmount: 5003 },
            { description: 'C', quantity: 1, taxRate: 0, unitAmount: 3334 },
          ],
          status: 'open',
        } as never,
      })) as unknown as Invoice
      expect([invoice.amount, invoice.taxAmount]).toEqual([20888, 2550])
      const payment = (await payload.create({
        collection: 'payments',
        data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'succeeded' } as never,
      })) as unknown as Payment
      return { invoice, payment }
    }

    const refundsOf = async (payment: Payment): Promise<Refund[]> =>
      (await payload.find({ collection: 'refunds', depth: 0, limit: 50, sort: 'createdAt', where: { payment: { equals: payment.id } } }))
        .docs as unknown as Refund[]

    const statusOf = async (payment: Payment) =>
      ((await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })) as unknown as Payment).status

    /** Net and tax per rate, added up over refunds: comparable with the invoice's own rows. */
    const rowSums = (refunds: Refund[], rows: number) =>
      Array.from({ length: rows }, (_, index) => [
        refunds.reduce((sum, refund) => sum + (refund.taxBreakdown?.[index]?.netAmount ?? 0), 0),
        refunds.reduce((sum, refund) => sum + (refund.taxBreakdown?.[index]?.taxAmount ?? 0), 0),
      ])

    test.each([2, 4])('%i refundPayment calls that together refund the whole payment: every split counts the others', async (callers) => {
      const { invoice, payment } = await paidInvoice()

      const returned = await Promise.all(
        Array.from({ length: callers }, () => refundPayment(payload, { amount: payment.amount / callers, paymentId: payment.id })),
      )

      expect(returned.map((refund) => refund.status)).toEqual(Array.from({ length: callers }, () => 'succeeded'))
      const stored = await refundsOf(payment)
      expect(stored.map((refund) => refund.status)).toEqual(returned.map(() => 'succeeded'))
      expect(stored.reduce((sum, refund) => sum + (refund.taxAmount ?? 0), 0)).toBe(invoice.taxAmount)
      expect(rowSums(stored, 3)).toEqual((invoice.taxBreakdown ?? []).map((row) => [row.netAmount, row.taxAmount]))
      // Both refunds settled at the same moment, and the payment's status counts both.
      expect(await statusOf(payment)).toBe('refunded')
      expect(asked.get(String(payment.id))).toBe(payment.amount)
    })

    test('refundPayment calls that together exceed the payment: the provider is never asked for more than was paid', async () => {
      const { payment } = await paidInvoice()
      const amount = Math.round(payment.amount * 0.6)

      const returned = await Promise.allSettled(Array.from({ length: 3 }, () => refundPayment(payload, { amount, paymentId: payment.id })))

      // A call that lost is either refused before anything is stored, or its reservation is
      // stored and marked failed. None is left pending, and none fails with a database error.
      const outcomes = returned.map((result) =>
        result.status === 'fulfilled' ? result.value.status : `refused ${(result.reason as { status?: number }).status}`,
      )
      expect(outcomes.filter((outcome) => outcome === 'succeeded').length).toBeLessThanOrEqual(1)
      expect(outcomes.filter((outcome) => !['failed', 'refused 400', 'succeeded'].includes(outcome))).toEqual([])
      const stored = await refundsOf(payment)
      const succeeded = stored.filter((refund) => refund.status === 'succeeded')
      expect(stored.filter((refund) => refund.status === 'pending' || refund.status === 'processing')).toEqual([])
      expect(asked.get(String(payment.id)) ?? 0).toBe(succeeded.length * amount)
      expect(await statusOf(payment)).toBe(succeeded.length === 1 ? 'partially_refunded' : 'succeeded')
    })

    test('two refunds recorded over REST: the one that cannot count the other is told to try again, and then counts it', async () => {
      const { invoice, payment } = await paidInvoice()
      const record = (providerId: string) =>
        post('/refunds', { amount: payment.amount / 2, currency: 'EUR', payment: payment.id, providerId, status: 'succeeded' })
      const suffix = `${process.pid}_${isolationLevel.replace(' ', '_')}`

      const answers = await Promise.all([record(`re_iso_${suffix}_a`), record(`re_iso_${suffix}_b`)])

      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 503])
      const refused = answers.find((answer) => answer.status === 503)!
      expect(refused.body.errors?.[0]?.message).toMatch(/Try again/)
      expect(await refundsOf(payment)).toHaveLength(1)
      expect(await statusOf(payment)).toBe('partially_refunded')

      const again = await record(`re_iso_${suffix}_c`)
      expect(again.status).toBe(201)
      const stored = await refundsOf(payment)
      expect(stored.reduce((sum, refund) => sum + (refund.taxAmount ?? 0), 0)).toBe(invoice.taxAmount)
      expect(rowSums(stored, 3)).toEqual((invoice.taxBreakdown ?? []).map((row) => [row.netAmount, row.taxAmount]))
      expect(await statusOf(payment)).toBe('refunded')
    })

    test('two refunds marked succeeded over REST at the same moment: one is told to try again, and the status counts both in the end', async () => {
      const payment = (await payload.create({
        collection: 'payments',
        data: { amount: 5000, currency: 'EUR', provider: 'test', status: 'succeeded' } as never,
      })) as unknown as Payment
      // Records kept by hand (`manual`), which the plugin never sends to the provider.
      // Created one after the other: two creates at the same moment would meet as well, and
      // this test is about the moment the two refunds settle.
      const record = async () => {
        const answer = await post('/refunds', { amount: 2500, currency: 'EUR', manual: true, payment: payment.id })
        expect(answer.status).toBe(201)
        return answer.body as { doc?: Refund }
      }
      const first = await record()
      const second = await record()
      const settle = (refund: { doc?: Refund }) => send('PATCH', `/refunds/${String(refund.doc?.id)}`, { status: 'succeeded' })

      const answers = await Promise.all([settle(first), settle(second)])

      // The second request waited for the first one's write of the payment and was ended by
      // Postgres. It gets a 503, not the 500 a database error is answered with otherwise.
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 503])
      expect(answers.find((answer) => answer.status === 503)?.body.errors?.[0]?.message).toMatch(/Try again/)
      expect(await statusOf(payment)).toBe('partially_refunded')

      const refused = answers[0].status === 503 ? first : second
      expect((await settle(refused)).status).toBe(200)
      expect(await statusOf(payment)).toBe('refunded')
    })

    test('two refunds of a payment without an invoice settle at the same moment: the status counts both', async () => {
      const payment = (await payload.create({
        collection: 'payments',
        data: { amount: 5000, currency: 'EUR', provider: 'test', status: 'succeeded' } as never,
      })) as unknown as Payment

      const returned = await Promise.all([
        refundPayment(payload, { amount: 2500, paymentId: payment.id }),
        refundPayment(payload, { amount: 2500, paymentId: payment.id }),
      ])

      expect(returned.map((refund) => refund.status)).toEqual(['succeeded', 'succeeded'])
      expect((await refundsOf(payment)).map((refund) => refund.status)).toEqual(['succeeded', 'succeeded'])
      expect(await statusOf(payment)).toBe('refunded')
    })
  })
