// One payment is the payment of at most one invoice, also when a request stops halfway.
//
// An invoice that records a payment and the payment that points back at it are two documents,
// written by two statements. The rule between them ("an invoice records only a payment that
// points at that invoice") therefore depends on both statements sharing one fate. A request
// can lose its database transaction in the middle: MongoDB ends a transaction that writes a
// document another transaction has written, and Payload takes the transaction off the request
// when an operation inside it fails. What the request writes after that is stored on its own,
// while what it wrote before is undone. An update of many documents keeps going after one of
// its documents failed, so it is where this happens.
//
// These tests race such requests and stop requests halfway on purpose, and then look at the
// stored documents only: whatever each request was answered, no two invoices record one
// payment, and an invoice that records a payment is the one that payment points at.
import type { CollectionConfig, Payload } from 'payload'

import { testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { RestResponse } from './restClient'

import { billingPlugin } from '../../src/plugin'
import { testProvider } from '../../src/providers/test'
import { restClient } from './restClient'
import { testEmailAdapter } from './testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

/**
 * How often each race is run. A race is lost by chance, so the count decides what a run can
 * show: the default keeps the file short for every run, and `PAYMENT_LINK_RACE_ROUNDS=300`
 * is what to use when this code is changed.
 */
const ROUNDS = Number(process.env.PAYMENT_LINK_RACE_ROUNDS) || 12

/** Values of the invoice field `notes` that make the hooks of this file's host act. */
const END_TRANSACTION_DURING_LINK = 'host: end the transaction as soon as the payment points here'
const END_TRANSACTION_AFTER_LINK = 'host: end the transaction after the payment points here'
const THROW_AFTER_STORE = 'host: refuse after the invoice is stored'
const LOSE_PAYMENT_TO_RIVAL = 'host: give the payment to another invoice first'
/** Value of the payment field `description` that makes the host refuse to point the payment at an invoice. */
const REFUSE_INVOICE = 'host: this payment takes no invoice'

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
  status: 'open',
}

/**
 * Declares the tests for one transaction mode. `usual` is how Payload runs on the database of
 * the test run when nothing is configured: transactions on Postgres and on a MongoDB replica
 * set, none on SQLite. `other` turns that off on Postgres and MongoDB, which is also how
 * MongoDB runs without a replica set. Each mode has a spec file of its own, because Payload's
 * REST handler keeps one instance per process.
 *
 * SQLite has no `other` mode here. With `transactionOptions` every transaction has a
 * connection of its own, and SQLite refuses a transaction that overlaps another one
 * (SQLITE_BUSY) instead of making it wait. Requests at the same moment are refused there
 * before the plugin is asked anything.
 */
export const describePaymentLinkRaces = (mode: 'other' | 'usual') => {
  const adapter = testAdapterName()
  const transactions = mode === 'usual' && adapter !== 'sqlite'

  describe.skipIf(mode === 'other' && adapter === 'sqlite')(`a payment and its invoice when a request stops halfway, ${adapter} ${transactions ? 'with' : 'without'} transactions`, () => {
    let payload: Payload
    let rest: Awaited<ReturnType<typeof restClient>>
    /** The invoice the host's hook gives the payment to, see LOSE_PAYMENT_TO_RIVAL. */
    let rival: number | string | undefined

    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

    /**
     * What a host can add to invoices that stops a request halfway:
     *
     * - a field hook that ends the request's transaction between the write of the payment and
     *   the write of the invoice. Field hooks of one document run side by side, so this hook
     *   runs while the plugin links the payment. It ends the transaction the way any hook can
     *   by accident: an operation with the request that fails, and whose error is caught.
     * - a collection hook that throws after the invoice is stored.
     * - a collection hook that gives the payment to another invoice before a new invoice is
     *   stored, which is how a new invoice loses a payment to an update at the same moment.
     */
    const hostHooks = (collection: CollectionConfig): CollectionConfig => ({
      ...collection,
      fields: [
        ...collection.fields,
        {
          name: 'hostNote',
          type: 'text',
          hooks: {
            beforeChange: [
              async ({ data, originalDoc, req }) => {
                const notes: unknown = data?.notes
                if ((notes !== END_TRANSACTION_DURING_LINK && notes !== END_TRANSACTION_AFTER_LINK) || !originalDoc || !data?.payment) {
                  return undefined
                }
                for (let attempt = 0; attempt < 400; attempt += 1) {
                  const payment = (await req.payload.findByID({ id: data.payment, collection: 'payments', depth: 0, req })) as unknown as Doc
                  if (String(payment.invoice) === String(originalDoc.id)) {
                    break
                  }
                  await wait(5)
                }
                if (notes === END_TRANSACTION_AFTER_LINK) {
                  await wait(60)
                }
                // An id no invoice has: Payload ends the request's transaction for the failed read.
                const missing = adapter === 'mongodb' ? 'aaaaaaaaaaaaaaaaaaaaaaaa' : 2_000_000_000
                await req.payload.findByID({ id: missing, collection: 'invoices', req }).catch(() => undefined)
                return undefined
              },
            ],
          },
        },
      ],
      hooks: {
        ...collection.hooks,
        afterChange: [
          ...(collection.hooks?.afterChange ?? []),
          ({ doc }) => {
            if (doc.notes === THROW_AFTER_STORE) {
              throw new Error('The host refuses this invoice')
            }
          },
        ],
        beforeChange: [
          ...(collection.hooks?.beforeChange ?? []),
          async ({ data, operation, req }) => {
            if (operation === 'create' && data.notes === LOSE_PAYMENT_TO_RIVAL && rival !== undefined) {
              // Without the request: another request, committed before this one goes on.
              await req.payload.update({ id: rival, collection: 'invoices', data: { payment: data.payment } as never })
            }
            return data
          },
        ],
      },
    })

    /** A hook of the host on payments that throws when such a payment is pointed at an invoice. */
    const hostPaymentHooks = (collection: CollectionConfig): CollectionConfig => ({
      ...collection,
      hooks: {
        ...collection.hooks,
        beforeChange: [
          ...(collection.hooks?.beforeChange ?? []),
          ({ data, originalDoc }) => {
            if (originalDoc?.description === REFUSE_INVOICE && data.invoice) {
              throw new Error('The host refuses this payment an invoice')
            }
            return data
          },
        ],
      },
    })

    beforeAll(async () => {
      const config = await buildConfig({
        collections: [],
        db: testDatabaseAdapter({ name: `payment-link-race-${mode}`, transactions }),
        email: testEmailAdapter,
        graphQL: { disable: true },
        plugins: [billingPlugin({ collections: { invoices: { extend: hostHooks }, payments: { extend: hostPaymentHooks } }, providers: [testProvider({ enabled: true })] })],
        secret: 'test-secret_key',
        typescript: { autoGenerate: false },
      })
      payload = await getPayload({ config, key: `payment-link-race-${mode}` })
      rest = await restClient(payload)
    })

    afterAll(async () => {
      await payload?.db.destroy?.()
    })

    const readInvoice = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
    const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>
    const openInvoice = async (extra: Record<string, unknown> = {}) =>
      (await payload.create({ collection: 'invoices', data: { ...invoiceData, ...extra } as never })) as unknown as Doc
    const newPayment = async (status: 'pending' | 'succeeded' = 'pending', extra: Record<string, unknown> = {}) => {
      const payment = (await payload.create({
        collection: 'payments',
        data: { amount: 5000, currency: 'EUR', provider: 'test', status: 'pending', ...extra } as never,
      })) as unknown as Doc
      return status === 'pending'
        ? payment
        : ((await payload.update({ id: payment.id, collection: 'payments', data: { status } as never })) as unknown as Doc)
    }
    const invoicesRecording = async (paymentId: number | string) =>
      (
        await payload.find({ collection: 'invoices', depth: 0, limit: 100, pagination: false, where: { payment: { equals: paymentId } } })
      ).docs as unknown as Doc[]
    const countInvoices = async () => (await payload.count({ collection: 'invoices' })).totalDocs
    const errorsOf = (response: RestResponse) => (response.body.errors ?? []).map((error) => error.message).join(' | ')

    /**
     * The rule, read from the stored documents: at most one invoice records the payment, and
     * it is the invoice the payment points at. With `paid`, also that no invoice of the round
     * was left `paid` without the payment it was to be paid with. Returns the invoice that
     * records the payment, if any.
     */
    const expectRuleHolds = async (paymentId: number | string, outcome: string, paidWith: (number | string)[] = []) => {
      const recording = await invoicesRecording(paymentId)
      const pointsAt = (await readPayment(paymentId)).invoice ?? null
      expect(
        recording.map((invoice) => invoice.id),
        `${outcome}: invoices that record the payment, which points at ${String(pointsAt)}`,
      ).toEqual(recording.length === 0 ? [] : [pointsAt])
      for (const id of paidWith) {
        const invoice = await readInvoice(id)
        if (invoice.status === 'paid') {
          expect(invoice.payment, `${outcome}: invoice ${String(id)} is paid`).toBe(paymentId)
        }
      }
      return recording[0]?.id
    }

    /** `status` and `payment` of an update that marks an invoice paid with the payment, or only records it. */
    const linkData = (paymentId: number | string, paid: boolean) => ({ payment: paymentId, ...(paid ? { status: 'paid' } : {}) })

    describe.each([
      { name: 'records the payment', paid: false },
      { name: 'marks the invoices paid with the payment', paid: true },
    ])('an update of two invoices that $name, at the moment a third invoice does the same', ({ paid }) => {
      test(`after ${ROUNDS} rounds no payment is recorded by two invoices`, { timeout: 30_000 + ROUNDS * 2_000 }, async () => {
        const outcomes: Record<string, number> = {}
        for (let round = 0; round < ROUNDS; round += 1) {
          const payment = await newPayment(paid ? 'succeeded' : 'pending')
          const [first, second, third] = [await openInvoice(), await openInvoice(), await openInvoice()]

          const [many, single] = await Promise.all([
            rest('PATCH', `/invoices?depth=0&where[id][in]=${first.id},${second.id}`, linkData(payment.id, paid)),
            rest('PATCH', `/invoices/${third.id}?depth=0`, linkData(payment.id, paid)),
          ])

          const answered = [...(many.body.docs ?? []).map((doc) => doc.id as number | string), ...(single.status === 200 ? [third.id] : [])]
          const outcome = `round ${round}: many ${many.status} (${errorsOf(many)}), single ${single.status} (${errorsOf(single)})`
          const recording = await expectRuleHolds(payment.id, outcome, [first.id, second.id, third.id])
          // An invoice a request was told it updated is the one that has the payment.
          expect(answered, outcome).toEqual(recording === undefined ? [] : [recording])
          const key = `many ${many.status}, single ${single.status}`
          outcomes[key] = (outcomes[key] ?? 0) + 1
        }
        // Shown with `--reporter verbose`; says which way the rounds went.
        console.info(`update of two against update of one (${paid ? 'paid' : 'pending'}), ${ROUNDS} rounds:`, JSON.stringify(outcomes))
      })
    })

    test(
      `an update of two payments that points them at an invoice, at the moment another invoice records one of them (${ROUNDS} rounds)`,
      { timeout: 30_000 + ROUNDS * 2_000 },
      async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const [payment, other] = [await newPayment(), await newPayment()]
          const [target, recording] = [await openInvoice(), await openInvoice()]

          const [many, single] = await Promise.all([
            rest('PATCH', `/payments?depth=0&where[id][in]=${payment.id},${other.id}`, { invoice: target.id }),
            rest('PATCH', `/invoices/${recording.id}?depth=0`, { payment: payment.id }),
          ])

          const outcome = `round ${round}: many ${many.status} (${errorsOf(many)}), single ${single.status} (${errorsOf(single)})`
          await expectRuleHolds(payment.id, outcome)
          await expectRuleHolds(other.id, outcome)
          expect((await readInvoice(recording.id)).payment === payment.id, outcome).toBe(single.status === 200)
        }
      },
    )

    describe.each([
      { name: 'records it', paid: false },
      { name: 'marks them paid with it', paid: true },
    ])('one update that gives one payment to two invoices and $name', ({ paid }) => {
      test('one invoice gets the payment, and the other is told that the request named it twice', async () => {
        const payment = await newPayment(paid ? 'succeeded' : 'pending')
        const invoices = [await openInvoice(), await openInvoice()]

        const many = await rest('PATCH', `/invoices?depth=0&where[id][in]=${invoices.map((invoice) => invoice.id).join(',')}`, linkData(payment.id, paid))

        const outcome = `${many.status} (${errorsOf(many)})`
        const recording = await expectRuleHolds(payment.id, outcome, invoices.map((invoice) => invoice.id))
        expect(recording, outcome).toBeDefined()
        expect((many.body.docs ?? []).map((doc) => doc.id), outcome).toEqual([recording])
        expect(many.body.errors, outcome).toHaveLength(1)
        // No other request was involved, so the answer does not blame one.
        expect(many.body.errors![0].message).toContain('gives this payment to more than one invoice')
        expect(many.body.errors![0].message).not.toContain('Another request')
        if (paid) {
          const loser = invoices.find((invoice) => invoice.id !== recording)!
          expect((await readInvoice(loser.id)).status).toBe('open')
        }
      })
    })

    test('the host gives one payment to three invoices in one update: one of them gets it', async () => {
      const payment = await newPayment()
      const invoices = [await openInvoice(), await openInvoice(), await openInvoice()]

      // Without `overrideAccess: false` this is the host's own code, which may take a payment
      // over from an invoice that does not record it. Not from an invoice of the same update.
      const many = await payload.update({
        collection: 'invoices',
        data: { payment: payment.id } as never,
        depth: 0,
        where: { id: { in: invoices.map((invoice) => invoice.id) } },
      })

      const recording = await expectRuleHolds(payment.id, JSON.stringify(many.errors))
      expect(many.docs.map((doc) => doc.id)).toEqual([recording])
      expect(many.errors).toHaveLength(2)
      for (const error of many.errors) {
        expect(error.message).toContain('gives this payment to more than one invoice')
      }
    })

    describe('a hook of the host on payments that refuses the invoice', () => {
      test('fails an update of the invoice, which is stored without the payment or not at all', async () => {
        const payment = await newPayment('pending', { description: REFUSE_INVOICE })
        const invoice = await openInvoice()

        const updated = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: 'changed', payment: payment.id })

        expect(updated.status).toBe(500)
        expect(await expectRuleHolds(payment.id, `${updated.status}`)).toBeUndefined()
        expect((await readInvoice(invoice.id)).notes ?? null).toBeNull()
      })

      test('fails a new invoice, which is not stored', async () => {
        const payment = await newPayment('pending', { description: REFUSE_INVOICE })
        const before = await countInvoices()

        const created = await rest('POST', '/invoices?depth=0', { ...invoiceData, payment: payment.id })

        expect(created.status).toBe(500)
        expect(await countInvoices()).toBe(before)
        expect(await expectRuleHolds(payment.id, `${created.status}`)).toBeUndefined()
      })
    })

    describe('a hook of the host that stops the request', () => {
      test.each([
        { name: 'while the plugin writes the payment', notes: END_TRANSACTION_DURING_LINK, paid: false },
        { name: 'after the plugin wrote the payment', notes: END_TRANSACTION_AFTER_LINK, paid: false },
        { name: 'after the plugin wrote the payment, for an invoice marked paid', notes: END_TRANSACTION_AFTER_LINK, paid: true },
      ])('ends the transaction $name: the invoice does not keep a payment that does not point at it', async ({ notes, paid }) => {
        const payment = await newPayment(paid ? 'succeeded' : 'pending')
        const invoice = await openInvoice()

        const updated = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...linkData(payment.id, paid), notes })

        const outcome = `${updated.status} (${errorsOf(updated)})`
        const recording = await expectRuleHolds(payment.id, outcome, [invoice.id])
        const stored = await readInvoice(invoice.id)
        if (recording === undefined) {
          // The request lost its transaction, and says that it failed.
          expect(updated.status, outcome).toBeGreaterThanOrEqual(400)
          expect([stored.status, stored.payment ?? null], outcome).toEqual(['open', null])
        } else {
          // Without a transaction there was nothing to end: both documents are stored.
          expect(updated.status, outcome).toBe(200)
          expect(recording).toBe(invoice.id)
        }
      })

      test('throws after an invoice is stored with a payment: both documents are stored or neither', async () => {
        const payment = await newPayment()
        const invoice = await openInvoice()

        const updated = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: THROW_AFTER_STORE, payment: payment.id })

        expect(updated.status).toBe(500)
        const recording = await expectRuleHolds(payment.id, `${updated.status}`)
        // With a transaction the whole update is undone. Without one the invoice and the
        // payment are both stored, and they agree.
        expect(recording).toBe(transactions ? undefined : invoice.id)
      })

      test('throws for one invoice of an update of two that name one payment', async () => {
        const payment = await newPayment()
        const invoices = [await openInvoice(), await openInvoice()]

        const many = await rest('PATCH', `/invoices?depth=0&where[id][in]=${invoices.map((invoice) => invoice.id).join(',')}`, {
          notes: THROW_AFTER_STORE,
          payment: payment.id,
        })

        await expectRuleHolds(payment.id, `${many.status} (${errorsOf(many)})`)
        expect(many.body.docs ?? []).toEqual([])
      })
    })

    describe('a new invoice that names a payment another invoice takes at the same moment', () => {
      test.each([{ status: 'paid' }, { status: 'open' }])('is refused and not stored ($status)', async ({ status }) => {
        const payment = await newPayment(status === 'paid' ? 'succeeded' : 'pending')
        rival = (await openInvoice()).id
        const before = await countInvoices()

        const created = await payload
          .create({ collection: 'invoices', data: { ...invoiceData, notes: LOSE_PAYMENT_TO_RIVAL, payment: payment.id, status } as never })
          .then(
            (doc) => ({ doc: doc as unknown as Doc, error: undefined }),
            (error: { message: string; status?: number }) => ({ doc: undefined, error }),
          )

        expect(created.doc).toBeUndefined()
        // On MongoDB with transactions the database ends the request for the other one's
        // write, which is answered "try again".
        expect(created.error?.status).toBe(adapter === 'mongodb' && transactions ? 503 : 409)
        // A caller that tries again must not end up with two invoices.
        expect(await countInvoices()).toBe(before)
        expect(created.error?.message).not.toContain('stored')
        expect(await expectRuleHolds(payment.id, 'create refused')).toBe(rival)
      })

      test(`in a race with an update, is stored with the payment or not at all (${ROUNDS} rounds)`, { timeout: 30_000 + ROUNDS * 2_000 }, async () => {
        rival = undefined
        for (let round = 0; round < ROUNDS; round += 1) {
          const payment = await newPayment('succeeded')
          const existing = await openInvoice()
          const before = await countInvoices()

          const [created, updated] = await Promise.all([
            payload.create({ collection: 'invoices', data: { ...invoiceData, payment: payment.id, status: 'paid' } as never }).then(
              (doc) => ({ doc: doc as unknown as Doc, error: undefined }),
              (error: { message: string; status?: number }) => ({ doc: undefined, error }),
            ),
            payload.update({ id: existing.id, collection: 'invoices', data: { payment: payment.id, status: 'paid' } as never }).then(
              (doc) => ({ doc: doc as unknown as Doc, error: undefined }),
              (error: { message: string; status?: number }) => ({ doc: undefined, error }),
            ),
          ])

          const outcome = `round ${round}: create ${created.error?.message ?? 'stored'}, update ${updated.error?.message ?? 'stored'}`
          const recording = await expectRuleHolds(payment.id, outcome, [existing.id])
          expect(await countInvoices(), outcome).toBe(before + (created.doc ? 1 : 0))
          expect(recording, outcome).toBe(created.doc ? created.doc.id : updated.doc ? existing.id : undefined)
        }
      })
    })
  })
}
