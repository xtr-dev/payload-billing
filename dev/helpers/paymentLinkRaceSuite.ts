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
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import type { RestResponse } from './restClient'

import { billingPlugin } from '../../src/plugin'
import { testProvider } from '../../src/providers/test'
import { restClient } from './restClient'
import { staffUsers, withStaffWrites } from './staffAccess'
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
/** Value of the payment field `description` that makes a hook of the host end the transaction after the payment is written. */
const END_TRANSACTION_AFTER_PAYMENT = 'host: end the transaction after this payment is written'
/** Value of the payment field `description` of an ordinary save of a payment: a note, nothing about its invoice. */
const ORDINARY_SAVE = 'host: an ordinary save of this payment'
/** How long the host's slow hook holds an invoice between its validation and its write, in milliseconds. */
const SLOW_HOOK_MS = 150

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
    /**
     * Invoices whose updates a hook of the host holds for a while before they are written: an
     * ordinary slow hook (a call to another service). It sits between the plugin's look at
     * the payment and the plugin's write of it, which is where another request gets in.
     */
    const slow = new Set<string>()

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
          async ({ data, operation, originalDoc, req }) => {
            if (originalDoc && slow.has(String(originalDoc.id))) {
              await wait(SLOW_HOOK_MS)
            }
            if (operation === 'create' && data.notes === LOSE_PAYMENT_TO_RIVAL && rival !== undefined) {
              // Without the request: another request, committed before this one goes on.
              await req.payload.update({ id: rival, collection: 'invoices', data: { payment: data.payment } as never })
            }
            return data
          },
        ],
      },
    })

    /**
     * A place where a hook of the host holds an update of a payment until the test lets it
     * go on, which puts the requests of a test in an order that otherwise takes luck.
     */
    type Gate = { arrived: Promise<void>; open: () => void }
    const gates = new Map<string, { arrive: () => void; opened: Promise<void> }>()
    const gate = (key: string): Gate => {
      let arrive = () => {}
      let open = () => {}
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve
      })
      const opened = new Promise<void>((resolve) => {
        open = resolve
      })
      gates.set(key, { arrive, opened })
      return { arrived, open }
    }
    const passGate = async (key: string): Promise<void> => {
      const held = gates.get(key)
      if (held) {
        gates.delete(key)
        held.arrive()
        await held.opened
      }
    }
    /** Payments whose update a hook of the host holds for a moment when it changes the invoice: a call to another system. */
    const slowMoves = new Set<string>()

    /**
     * Hooks of the host on payments: one that throws when such a payment is pointed at an
     * invoice, one that ends the transaction, and the gates above. The gates stand before the
     * plugin's own hooks, as the hooks of a host do that are added in front.
     */
    const hostPaymentHooks = (collection: CollectionConfig): CollectionConfig => ({
      ...collection,
      hooks: {
        ...collection.hooks,
        afterChange: [
          async ({ doc, operation }) => {
            if (operation === 'update' && doc.description === ORDINARY_SAVE) {
              await passGate(`stored:${String(doc.id)}`)
            }
            return doc
          },
          ...(collection.hooks?.afterChange ?? []),
          async ({ doc, operation, req }) => {
            if (operation === 'update' && doc.description === END_TRANSACTION_AFTER_PAYMENT) {
              // An id no invoice has: Payload ends the request's transaction for the failed read.
              const missing = adapter === 'mongodb' ? 'aaaaaaaaaaaaaaaaaaaaaaaa' : 2_000_000_000
              await req.payload.findByID({ id: missing, collection: 'invoices', req }).catch(() => undefined)
            }
            return doc
          },
        ],
        beforeChange: [
          ...(collection.hooks?.beforeChange ?? []),
          async ({ data, originalDoc }) => {
            if (originalDoc?.description === REFUSE_INVOICE && data.invoice) {
              throw new Error('The host refuses this payment an invoice')
            }
            if (originalDoc && slowMoves.has(String(originalDoc.id)) && data.invoice !== undefined && String(data.invoice) !== String(originalDoc.invoice)) {
              await wait(25)
            }
            return data
          },
        ],
        beforeValidate: [
          async ({ data, operation, originalDoc }) => {
            if (operation === 'update' && originalDoc && data) {
              if (data.description === ORDINARY_SAVE) {
                await passGate(`read:${String(originalDoc.id)}`)
              }
              if (data.invoice !== undefined && data.invoice !== null) {
                await passGate(`move:${String(originalDoc.id)}:${String(data.invoice)}`)
              }
            }
            return data
          },
          ...(collection.hooks?.beforeValidate ?? []),
        ],
      },
    })

    beforeAll(async () => {
      const config = await buildConfig({
        collections: [staffUsers],
        db: testDatabaseAdapter({ name: `payment-link-race-${mode}`, transactions }),
        email: testEmailAdapter,
        graphQL: { disable: true },
        plugins: [billingPlugin({ collections: withStaffWrites({ invoices: { extend: hostHooks }, payments: { extend: hostPaymentHooks } }), providers: [testProvider({ enabled: true })] })],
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

    // The host's own code may take a payment over from an invoice it points at, as long as
    // that invoice does not record it. Whether it records it is a question about the invoice,
    // and the takeover is a write of the payment. Both requests have to meet on the payment
    // itself, or one of them asks while the other has not stored its answer yet.
    describe('the host takes a payment over from an invoice at the moment that invoice starts to record it', () => {
      /** Rounds for the variants with the slow hook, which take its delay each. */
      const SLOW_ROUNDS = Math.max(4, Math.ceil(ROUNDS / 4))

      const takeover = async (
        rounds: number,
        setUp: () => Promise<{ from: Doc; payment: Doc }>,
        record: (from: Doc, payment: Doc) => Promise<string>,
        { paid, slowSide }: { paid: boolean; slowSide?: 'recording' | 'taking' },
      ) => {
        const outcomes: Record<string, number> = {}
        for (let round = 0; round < rounds; round += 1) {
          const { from, payment } = await setUp()
          const to = await openInvoice()
          if (slowSide) {
            slow.add(String(slowSide === 'taking' ? to.id : from.id))
          }
          // The slow side starts first; the other request runs inside its delay.
          const delay = slowSide ? 30 : round % 5
          // A request that never answers is a finding of its own, and is named as one
          // instead of running into the time limit of the whole test.
          const answered = <T>(side: string, request: Promise<T>): Promise<T> =>
            Promise.race([
              request,
              wait(20_000).then(() => {
                throw new Error(`round ${round}: the request that is ${side} did not answer within 20 seconds`)
              }),
            ])
          const [taken, recorded] = await Promise.all([
            answered(
              'taking over',
              wait(slowSide === 'recording' ? delay : 0)
                .then(() => payload.update({ id: to.id, collection: 'invoices', data: linkData(payment.id, paid) as never }))
                .then(
                  () => 'ok',
                  (error: { status?: number }) => String(error.status ?? 'error'),
                ),
            ),
            answered(
              'recording',
              wait(slowSide === 'recording' ? 0 : delay).then(() => record(from, payment)),
            ),
          ])
          slow.clear()

          const outcome = `round ${round}: recording ${recorded}, taking over ${taken}`
          const recording = await expectRuleHolds(payment.id, outcome, [to.id])
          // Whoever was told it has the payment is the one that has it.
          if (taken === 'ok') {
            expect(recording, outcome).toBe(to.id)
          }
          if (recorded === '200') {
            expect(recording, outcome).toBe(from.id)
          }
          const key = `recording ${recorded}, taking over ${taken}`
          outcomes[key] = (outcomes[key] ?? 0) + 1
        }
        return outcomes
      }

      /** An invoice a succeeded payment paid, with the payment taken off it again: the first step of moving the payment. */
      const paidAndUnrecorded = async () => {
        const from = await openInvoice()
        const payment = (await payload.create({
          collection: 'payments',
          data: { amount: 5000, currency: 'EUR', invoice: from.id, provider: 'test', status: 'succeeded' } as never,
        })) as unknown as Doc
        await payload.update({ id: from.id, collection: 'invoices', data: { payment: null } as never })
        return { from, payment }
      }

      /** A pending payment that was started for an invoice which does not record it. */
      const startedFor = async () => {
        const from = await openInvoice()
        const payment = (await payload.create({
          collection: 'payments',
          data: { amount: 5000, currency: 'EUR', invoice: from.id, provider: 'test', status: 'pending' } as never,
        })) as unknown as Doc
        return { from, payment }
      }

      const relink =
        (paid: boolean) =>
        async (from: Doc, payment: Doc): Promise<string> =>
          String((await rest('PATCH', `/invoices/${from.id}?depth=0`, linkData(payment.id, paid))).status)

      /** The provider reports the payment as paid, which marks its invoice paid with it. */
      const succeed = async (_from: Doc, payment: Doc): Promise<string> =>
        // Not the bare status: a 200 here says the payment succeeded, for whichever invoice has it by then.
        `payment ${(await rest('PATCH', `/payments/${payment.id}?depth=0`, { status: 'succeeded' })).status}`

      test.each([
        { name: 'no delay', rounds: ROUNDS, slowSide: undefined },
        { name: 'a slow hook on the invoice that takes over', rounds: SLOW_ROUNDS, slowSide: 'taking' as const },
        { name: 'a slow hook on the invoice that records', rounds: SLOW_ROUNDS, slowSide: 'recording' as const },
      ])(
        'moving a collected payment to another invoice while the first invoice records it again ($name)',
        { timeout: 60_000 + ROUNDS * 3_000 },
        async ({ rounds, slowSide }) => {
          const outcomes = await takeover(rounds, paidAndUnrecorded, relink(false), { paid: true, slowSide })
          console.info(`move against relink (${slowSide ?? 'no delay'}), ${rounds} rounds:`, JSON.stringify(outcomes))
        },
      )

      test.each([
        { name: 'no delay', paid: false, rounds: ROUNDS, slowSide: undefined },
        { name: 'a slow hook on the invoice that takes over', paid: false, rounds: SLOW_ROUNDS, slowSide: 'taking' as const },
        { name: 'a slow hook on the invoice that records', paid: false, rounds: SLOW_ROUNDS, slowSide: 'recording' as const },
        { name: 'a slow hook on the invoice that takes over, both marked paid', paid: true, rounds: SLOW_ROUNDS, slowSide: 'taking' as const },
      ])(
        'taking a started payment over while its invoice records it ($name)',
        { timeout: 60_000 + ROUNDS * 3_000 },
        async ({ paid, rounds, slowSide }) => {
          const outcomes = await takeover(rounds, startedFor, relink(paid), { paid, slowSide })
          console.info(`takeover against record (${slowSide ?? 'no delay'}, ${paid ? 'paid' : 'pending'}), ${rounds} rounds:`, JSON.stringify(outcomes))
        },
      )

      test.each([
        { name: 'no delay', rounds: ROUNDS, slowSide: undefined },
        { name: 'a slow hook on the invoice that takes over', rounds: SLOW_ROUNDS, slowSide: 'taking' as const },
      ])(
        'taking a started payment over while the provider reports it paid for its invoice ($name)',
        { timeout: 60_000 + ROUNDS * 3_000 },
        async ({ rounds, slowSide }) => {
          const outcomes = await takeover(rounds, startedFor, succeed, { paid: false, slowSide })
          console.info(`takeover against settlement (${slowSide ?? 'no delay'}), ${rounds} rounds:`, JSON.stringify(outcomes))
        },
      )
    })

    // What decides between a takeover and the invoice that starts to record the payment must
    // be something that only those two write. An ordinary save of the payment (a note from
    // the admin panel, the provider's report, the host's code) writes the whole document with
    // the time of the server that runs it, at any moment, and must not be able to put back
    // what the takeover is waiting to find.
    describe('an ordinary save of the payment while the host takes it over and its invoice records it', () => {
      const outcome = async (request: Promise<unknown>): Promise<string> =>
        request.then(
          () => 'ok',
          (error: { status?: number }) => String(error.status ?? 'error'),
        )

      const within = <T>(what: string, request: Promise<T>): Promise<T> =>
        Promise.race([
          request,
          wait(20_000).then(() => {
            throw new Error(`${what} did not happen within 20 seconds`)
          }),
        ])

      const started = async () => {
        const from = await openInvoice()
        const to = await openInvoice()
        const payment = (await payload.create({
          collection: 'payments',
          data: { amount: 5000, currency: 'EUR', invoice: from.id, provider: 'test', status: 'pending' } as never,
        })) as unknown as Doc
        return { from, payment, to }
      }

      const ordinarySave = (payment: Doc) =>
        outcome(payload.update({ id: payment.id, collection: 'payments', data: { description: ORDINARY_SAVE } as never }))

      // The two tests below hold the takeover inside its move of the payment. With a
      // transaction the payment is locked for the other requests by then, and they wait for
      // the takeover instead of getting in between; the race after them covers those modes.
      test.skipIf(transactions)('from a server whose clock is behind does not let both have the payment', async () => {
        const { from, payment, to } = await started()

        // The save has read the payment, before anything else happens to it.
        const read = gate(`read:${String(payment.id)}`)
        const saved = ordinarySave(payment)
        await within('the read of the ordinary save', read.arrived)

        // The takeover has marked the payment, has asked the invoices, and is about to move it.
        const move = gate(`move:${String(payment.id)}:${String(to.id)}`)
        const taken = outcome(payload.update({ id: to.id, collection: 'invoices', data: { payment: payment.id } as never }))
        await within('the move of the takeover', move.arrived)
        const whenMarked = (await readPayment(payment.id)).updatedAt as string

        const recorded = await rest('PATCH', `/invoices/${from.id}?depth=0`, { payment: payment.id })

        // The save is stored by a server whose clock shows the moment the takeover marked the payment.
        vi.useFakeTimers({ now: new Date(whenMarked), toFake: ['Date'] })
        try {
          read.open()
          await within('the ordinary save', saved)
        } finally {
          vi.useRealTimers()
        }
        move.open()
        const takeover = await within('the takeover', taken)

        const recording = await expectRuleHolds(payment.id, `recording ${recorded.status}, taking over ${takeover}`, [to.id])
        expect(recorded.status).toBe(200)
        expect(takeover).not.toBe('ok')
        expect(recording).toBe(from.id)
      })

      test.skipIf(transactions)('in the same millisecond, held by a hook of the host after it is stored, does not let both have the payment', async () => {
        const { from, payment, to } = await started()

        // A clock that does not move on: every write of the test falls in one millisecond.
        vi.useFakeTimers({ now: Date.now() + 2_000, toFake: ['Date'] })
        let takeover: string
        let recorded: RestResponse
        try {
          const move = gate(`move:${String(payment.id)}:${String(to.id)}`)
          const taken = outcome(payload.update({ id: to.id, collection: 'invoices', data: { payment: payment.id } as never }))
          await within('the move of the takeover', move.arrived)

          recorded = await rest('PATCH', `/invoices/${from.id}?depth=0`, { payment: payment.id })

          // The save is in the database, and a hook of the host that runs before the
          // plugin's own holds it there.
          const stored = gate(`stored:${String(payment.id)}`)
          const saved = ordinarySave(payment)
          await within('the write of the ordinary save', stored.arrived)

          move.open()
          takeover = await within('the takeover', taken)
          stored.open()
          await within('the ordinary save', saved)
        } finally {
          vi.useRealTimers()
        }

        const recording = await expectRuleHolds(payment.id, `recording ${recorded.status}, taking over ${takeover}`, [to.id])
        expect(recorded.status).toBe(200)
        expect(takeover).not.toBe('ok')
        expect(recording).toBe(from.id)
      })

      test(`at the same moment on a clock that stands still, ${ROUNDS} rounds`, { timeout: 60_000 + ROUNDS * 3_000 }, async () => {
        const outcomes: Record<string, number> = {}
        for (let round = 0; round < ROUNDS; round += 1) {
          const { from, payment, to } = await started()
          slowMoves.add(String(payment.id))
          vi.useFakeTimers({ now: Date.now() + 2_000, toFake: ['Date'] })
          let answers: [string, string, string]
          try {
            answers = await within(
              `round ${round}`,
              Promise.all([
                outcome(payload.update({ id: to.id, collection: 'invoices', data: { payment: payment.id } as never })),
                wait(round % 3).then(async () => String((await rest('PATCH', `/invoices/${from.id}?depth=0`, { payment: payment.id })).status)),
                wait(round % 5).then(() => ordinarySave(payment)),
              ]),
            )
          } finally {
            vi.useRealTimers()
            slowMoves.clear()
          }
          const [takeover, recorded] = answers
          const key = `recording ${recorded}, taking over ${takeover}`
          const recording = await expectRuleHolds(payment.id, `round ${round}: ${key}`, [to.id])
          if (takeover === 'ok') {
            expect(recording, key).toBe(to.id)
          }
          if (recorded === '200') {
            expect(recording, key).toBe(from.id)
          }
          outcomes[key] = (outcomes[key] ?? 0) + 1
        }
        console.info(`ordinary save against takeover and record, ${ROUNDS} rounds:`, JSON.stringify(outcomes))
      })
    })

    // The counter that decides between a takeover and a recording invoice is only worth
    // something while nothing but the plugin's own statements can write it.
    describe('the counter of a payment\'s link', () => {
      const counterOf = async (id: number | string): Promise<number> =>
        Number(((await payload.findByID({ id, collection: 'payments', depth: 0, showHiddenFields: true })) as unknown as Doc).linkCounter ?? 0)

      test('is not stored from a new payment, and is not shown by the API', async () => {
        const payment = (await payload.create({
          collection: 'payments',
          data: { amount: 5000, currency: 'EUR', linkCounter: 99, provider: 'test', status: 'pending' } as never,
        })) as unknown as Doc
        expect(await counterOf(payment.id)).toBe(0)

        const posted = await rest('POST', '/payments?depth=0', { amount: 5000, currency: 'EUR', linkCounter: 99, provider: 'test', status: 'pending' })
        expect(posted.status).toBe(201)
        expect(posted.body.doc).not.toHaveProperty('linkCounter')
        expect(await counterOf(posted.body.doc!.id as number | string)).toBe(0)
      })

      test('goes up with every link the plugin writes, and a save of the whole document as it was read before does not put it back', async () => {
        const invoice = await openInvoice()
        const payment = await newPayment()
        const before = (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0, showHiddenFields: true })) as unknown as Doc

        await payload.update({ id: invoice.id, collection: 'invoices', data: { payment: payment.id } as never })
        const linked = await counterOf(payment.id)
        expect(linked).toBeGreaterThan(0)

        // Every field as read before the link, the counter of then included, from the host's
        // code, over REST, and with a number of the caller's own.
        const { id: _id, createdAt: _createdAt, invoice: _invoice, updatedAt: _updatedAt, ...old } = before
        await payload.update({ id: payment.id, collection: 'payments', data: { ...old, linkCounter: 0 } as never })
        expect(await counterOf(payment.id)).toBe(linked)
        const patched = await rest('PATCH', `/payments/${payment.id}?depth=0`, { description: 'a note', linkCounter: 0 })
        expect(patched.status).toBe(200)
        expect(await counterOf(payment.id)).toBe(linked)
        await payload.update({ id: payment.id, collection: 'payments', data: { linkCounter: linked + 50 } as never })
        expect(await counterOf(payment.id)).toBe(linked)

        // The link is as it was, and the payment can still be taken off and given again.
        expect(await expectRuleHolds(payment.id, 'after the saves')).toBe(invoice.id)
        await payload.update({ id: invoice.id, collection: 'invoices', data: { payment: null } as never })
        await payload.update({ id: invoice.id, collection: 'invoices', data: { payment: payment.id } as never })
        expect(await counterOf(payment.id)).toBeGreaterThan(linked)
      })

      test('leaves the `updatedAt` of a payment alone when its invoice starts to record it', async () => {
        const invoice = await openInvoice()
        const payment = (await payload.create({
          collection: 'payments',
          data: { amount: 5000, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
        })) as unknown as Doc

        const recorded = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { payment: payment.id })
        expect(recorded.status).toBe(200)
        expect((await readPayment(payment.id)).updatedAt).toBe(payment.updatedAt)

        // A form that was opened before still saves.
        const saved = await rest('PATCH', `/payments/${payment.id}?depth=0`, { description: 'a note', updatedAt: payment.updatedAt })
        expect(saved.status).toBe(200)
      })
    })

    describe('a hook of the host on payments that ends the transaction while a new invoice is linked', () => {
      test.each([{ status: 'open' }, { status: 'paid' }])('fails the new invoice, which is not stored ($status)', async ({ status }) => {
        const payment = await newPayment(status === 'paid' ? 'succeeded' : 'pending', { description: END_TRANSACTION_AFTER_PAYMENT })
        const before = await countInvoices()

        const created = await payload
          .create({ collection: 'invoices', data: { ...invoiceData, payment: payment.id, status } as never })
          .then(
            (doc) => ({ doc: doc as unknown as Doc, error: undefined }),
            (error: { message: string; status?: number }) => ({ doc: undefined, error }),
          )

        const recording = await expectRuleHolds(payment.id, created.error?.message ?? 'answered with a document')
        if (transactions) {
          // The invoice went with the transaction, so the answer cannot be a document.
          expect(created.doc).toBeUndefined()
          expect(created.error?.status).toBe(503)
          expect(await countInvoices()).toBe(before)
          expect(recording).toBeUndefined()
        } else {
          // Nothing to end: the invoice and the link are both stored.
          expect(created.doc).toBeDefined()
          expect(recording).toBe(created.doc!.id)
        }
      })
    })

    describe('a hook of the host on payments that ends the transaction while an update links its invoice', () => {
      test('fails the update with a 503, and the invoice does not record the payment', async () => {
        const payment = await newPayment('pending', { description: END_TRANSACTION_AFTER_PAYMENT })
        const invoice = await openInvoice()

        const updated = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { payment: payment.id })

        const recording = await expectRuleHolds(payment.id, `answered ${updated.status}`)
        if (transactions) {
          // The link went with the transaction, and the invoice was stored without it.
          expect(updated.status).toBe(503)
          expect(JSON.stringify(updated.body)).toContain('lost its database transaction')
          expect(recording).toBeUndefined()
        } else {
          expect(updated.status).toBe(200)
          expect(recording).toBe(invoice.id)
        }
      })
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
