// The collection hooks update related documents (a payment's refund status, the link between
// an invoice and its payment) as part of the request that triggers them. On a
// database with transactions that means: the related write is committed or rolled back together
// with the document being saved, and a request never waits on a row lock it holds itself.
// The Postgres and MongoDB runs (`pnpm test:postgres`, `pnpm test:mongo`) exercise the
// transactional half; SQLite, which runs without transactions by default, exercises the
// log-and-continue half.
import type { CollectionAfterChangeHook, CollectionBeforeChangeHook, Payload, PayloadRequest } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { createLocalReq, getPayload } from 'payload'
import { expectTransactions } from '@xtr-dev/payload-tx/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import type { Invoice, Payment, Refund } from '../src/index'

import { processRefund, refundPayment } from '../src/index'
import { useBillingPlugin } from '../src/plugin/index'
import { runHookSideEffect } from '../src/utils/sideEffect'
import { usesTransactions } from './helpers/databaseAdapter'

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

beforeEach(() => {
  useBillingPlugin(payload)!.config.hooks = {}
})

const paidPayment = async (amount = 5000) => {
  const created = (await payload.create({
    collection: 'payments',
    data: { amount, currency: 'EUR', provider: 'test' } as any,
  })) as unknown as Payment
  return (await payload.update({
    id: created.id,
    collection: 'payments',
    data: { status: 'succeeded' } as any,
  })) as unknown as Payment
}

const reload = async (id: Payment['id']) =>
  (await payload.findByID({ id, collection: 'payments', depth: 0 })) as unknown as Payment

/** The ids in the payment's `refunds` join, as read at depth 0. */
const refundIdsOn = (payment: Payment) => payment.refunds?.docs ?? []

const refundsOf = async (id: Payment['id']) =>
  (await payload.find({ collection: 'refunds', depth: 0, where: { payment: { equals: id } } }))
    .docs as unknown as Refund[]

const invoiceData = (payment: Payment, name: string) => ({
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  // An invoice is USD unless told otherwise, and only a payment in its currency settles it
  currency: payment.currency,
  customerInfo: { name, email: 'hooks-transaction@example.com' },
  items: [{ description: 'Item', quantity: 1, unitAmount: payment.amount }],
  payment: payment.id,
})

/**
 * Runs `run` while every update of `paymentId` fails, the way a host's own validation hook on
 * the payments collection, or a database error, would make it fail.
 */
const whilePaymentUpdatesFail = async (paymentId: Payment['id'], run: () => Promise<void>) => {
  const hooks = payload.collections.payments.config.hooks.beforeChange
  const failing: CollectionBeforeChangeHook = ({ operation, originalDoc }) => {
    if (operation === 'update' && originalDoc?.id === paymentId) {
      throw new Error('payment update refused')
    }
  }
  hooks.push(failing)
  try {
    await run()
  } finally {
    hooks.splice(hooks.indexOf(failing), 1)
  }
}

describe('the database this run is on', () => {
  // The Postgres and MongoDB runs exist to exercise the plugin inside transactions. MongoDB
  // only has them on a replica set, and Payload's adapter only uses them when the connection
  // string names one; without this check such a run would pass while testing nothing new.
  test(`${usesTransactions ? 'runs' : 'does not run'} Payload's operations in transactions`, async () => {
    await expectTransactions(payload)
  })
})

describe('runHookSideEffect', () => {
  const failing = () => Promise.reject(new Error('side effect failed'))
  type SideEffectRequest = Pick<PayloadRequest, 'payload' | 'transactionID'>
  const requestWith = (transactionID?: unknown): SideEffectRequest =>
    ({ payload, ...(transactionID === undefined ? {} : { transactionID }) }) as SideEffectRequest

  test('without a transaction the error is handed to the logger and the request continues', async () => {
    const ignored: unknown[] = []
    await runHookSideEffect(requestWith(), failing, (error) => ignored.push(error))
    expect(ignored).toHaveLength(1)
  })

  test.each([
    // Payload stores the pending result of beginTransaction, which resolves to null there
    ['the promise of null an adapter without transactions leaves on the request', () => Promise.resolve(null)],
    // What that promise turns into once the request has populated a relationship
    ['the empty object the data loader leaves on the request', () => ({})],
    // A request kept past its operation, or an id that never was a transaction
    ['the id of a transaction that is not open', () => 'tx-ended'],
  ])('%s is not a transaction', async (_label, placeholder) => {
    const req = requestWith(placeholder())
    const ignored: unknown[] = []
    await runHookSideEffect(
      req,
      () => {
        // What Payload does to the request when an operation that uses it fails
        delete req.transactionID
        throw new Error('nested operation failed')
      },
      (error) => ignored.push(error),
    )
    expect(ignored).toHaveLength(1)
  })

  test('a side effect that succeeds reports nothing', async () => {
    const ignored: unknown[] = []
    await runHookSideEffect(requestWith(), () => undefined, (error) => ignored.push(error))
    expect(ignored).toHaveLength(0)
  })

  describe.runIf(usesTransactions)('in a transaction', () => {
    let req: SideEffectRequest
    let transactionID: number | string

    beforeEach(async () => {
      transactionID = (await payload.db.beginTransaction()) as number | string
      req = requestWith(transactionID)
    })

    afterEach(async () => {
      await payload.db.rollbackTransaction(transactionID)
    })

    test('with the transaction still open afterwards the error is only logged', async () => {
      const ignored: unknown[] = []
      await runHookSideEffect(req, failing, (error) => ignored.push(error))
      expect(ignored).toHaveLength(1)
    })

    test('when the failure ended the transaction the error is thrown again', async () => {
      const ignored: unknown[] = []
      await expect(
        runHookSideEffect(
          req,
          async () => {
            // What Payload does when an operation that uses the request fails
            await payload.db.rollbackTransaction(transactionID)
            delete req.transactionID
            throw new Error('nested operation failed')
          },
          (error) => ignored.push(error),
        ),
      ).rejects.toThrow('nested operation failed')
      expect(ignored).toHaveLength(0)
    })

    test('a transaction that ended while the request still carries its id counts as ended too', async () => {
      // A write sent straight to the database adapter does not go through Payload's cleanup
      // of the request, so the id stays behind when the transaction is gone.
      const ignored: unknown[] = []
      await expect(
        runHookSideEffect(
          req,
          async () => {
            await payload.db.rollbackTransaction(transactionID)
            throw new Error('write refused')
          },
          (error) => ignored.push(error),
        ),
      ).rejects.toThrow('write refused')
      expect(req.transactionID).toBe(transactionID)
      expect(ignored).toHaveLength(0)
    })

    test('a side effect that succeeds reports nothing', async () => {
      const ignored: unknown[] = []
      await runHookSideEffect(req, () => undefined, (error) => ignored.push(error))
      expect(ignored).toHaveLength(0)
    })
  })
})

describe('related documents are written in the request that triggers them', () => {
  test('every refund shows on its payment, and the payment status follows partial and full refunds', async () => {
    const payment = await paidPayment(5000)

    const first = await refundPayment(payload, { amount: 2000, paymentId: payment.id })
    let stored = await reload(payment.id)
    expect(refundIdsOn(stored)).toEqual([first.id])
    expect(stored.status).toBe('partially_refunded')

    const second = await refundPayment(payload, { paymentId: payment.id })
    stored = await reload(payment.id)
    expect(refundIdsOn(stored)).toEqual([first.id, second.id])
    expect(stored.status).toBe('refunded')
  })

  test('parallel refunds with one idempotency key pay out once and show one refund on the payment', async () => {
    const payment = await paidPayment(5000)
    const results = await Promise.all(
      [1, 2, 3].map(() => refundPayment(payload, { idempotencyKey: `parallel-${payment.id}`, paymentId: payment.id })),
    )

    expect(new Set(results.map((refund) => refund.id)).size).toBe(1)
    expect(await refundsOf(payment.id)).toHaveLength(1)
    const stored = await reload(payment.id)
    expect(stored.status).toBe('refunded')
    expect(refundIdsOn(stored)).toEqual([results[0].id])
  })

  test('an invoice created with a payment links the payment back, and marking the invoice paid leaves the payment pending', async () => {
    const created = (await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test' } as any,
    })) as unknown as Payment
    const invoice = (await payload.create({
      collection: 'invoices',
      data: invoiceData(created, 'Linked invoice') as any,
    })) as unknown as Invoice
    expect((await reload(created.id)).invoice).toBe(invoice.id)

    await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'paid' } as any })
    expect((await reload(created.id)).status).toBe('pending')
  })

  test('a payment that succeeds marks its invoice paid in the same request', async () => {
    const created = (await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test' } as any,
    })) as unknown as Payment
    const invoice = (await payload.create({
      collection: 'invoices',
      data: invoiceData(created, 'Paid through the payment') as any,
    })) as unknown as Invoice

    await payload.update({ id: created.id, collection: 'payments', data: { status: 'succeeded' } as any })
    const stored = (await payload.findByID({ id: invoice.id, collection: 'invoices', depth: 0 })) as unknown as Invoice
    expect(stored.status).toBe('paid')
  })

  test('a refund callback that throws without touching the database does not undo the refund', async () => {
    useBillingPlugin(payload)!.config.hooks = {
      onRefundSucceeded: () => {
        throw new Error('mail server down')
      },
    }
    const payment = await paidPayment(5000)
    const refund = await refundPayment(payload, { paymentId: payment.id })

    expect(refund.status).toBe('succeeded')
    expect((await reload(payment.id)).status).toBe('refunded')
  })
})

// Only an adapter with transactions can take a document back; on SQLite's default the documents
// below are stored and the failed side effect is logged.
describe.runIf(usesTransactions)('with transactions, a failing side effect fails the whole request', () => {
  test('a refund whose payment cannot be updated is not stored and leaves the payment as it was', async () => {
    const payment = await paidPayment(5000)

    await whilePaymentUpdatesFail(payment.id, async () => {
      await expect(
        payload.create({
          collection: 'refunds',
          data: { amount: 5000, currency: 'EUR', payment: payment.id, providerId: `re_${payment.id}`, status: 'succeeded' } as any,
        }),
      ).rejects.toThrow('payment update refused')
    })

    expect(await refundsOf(payment.id)).toHaveLength(0)
    const stored = await reload(payment.id)
    expect(stored.status).toBe('succeeded')
    expect(refundIdsOn(stored)).toEqual([])
  })

  test('a refund whose result cannot be stored stays a pending reservation that a retry completes', async () => {
    const payment = await paidPayment(5000)

    // Reserving the refund does not write to the payment, so it commits. The provider then
    // pays, and storing that answer fails together with the payment's status update.
    await whilePaymentUpdatesFail(payment.id, async () => {
      await expect(refundPayment(payload, { paymentId: payment.id })).rejects.toThrow('payment update refused')
    })

    const [reserved] = await refundsOf(payment.id)
    expect(reserved).toMatchObject({ amount: 5000, status: 'pending' })
    expect(reserved.providerId ?? null).toBeNull()
    expect((await reload(payment.id)).status).toBe('succeeded')

    // The retry sends the same idempotency key, so the provider does not pay a second time
    const retried = await processRefund(payload, reserved.id)
    expect(retried.status).toBe('succeeded')
    expect(await refundsOf(payment.id)).toHaveLength(1)
    const stored = await reload(payment.id)
    expect(stored.status).toBe('refunded')
    expect(refundIdsOn(stored)).toEqual([reserved.id])
  })

  test('an invoice whose payment cannot be linked back is not stored', async () => {
    const payment = await paidPayment(1000)

    await whilePaymentUpdatesFail(payment.id, async () => {
      await expect(
        payload.create({ collection: 'invoices', data: invoiceData(payment, 'Never stored') as any }),
      ).rejects.toThrow('payment update refused')
    })

    const invoices = await payload.find({
      collection: 'invoices',
      where: { 'customerInfo.name': { equals: 'Never stored' } },
    })
    expect(invoices.totalDocs).toBe(0)
    expect((await reload(payment.id)).invoice ?? null).toBeNull()
  })

  test('a refund recorded in the caller\'s own transaction is rolled back with it, payment status included', async () => {
    const payment = await paidPayment(5000)
    const transactionID = (await payload.db.beginTransaction()) as number | string
    const req = { transactionID }

    await payload.create({
      collection: 'refunds',
      data: { amount: 5000, currency: 'EUR', payment: payment.id, providerId: `re_own_${payment.id}`, status: 'succeeded' } as any,
      req,
    })
    // Inside the transaction the payment already follows the refund
    const inside = (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0, req })) as unknown as Payment
    expect(inside.status).toBe('refunded')

    await payload.db.rollbackTransaction(transactionID)

    expect(await refundsOf(payment.id)).toHaveLength(0)
    const stored = await reload(payment.id)
    expect(stored.status).toBe('succeeded')
    expect(refundIdsOn(stored)).toEqual([])
  })
})

describe.runIf(!usesTransactions)('without transactions, a failing side effect is logged and the document is kept', () => {
  test('a refund whose payment cannot be updated is still stored', async () => {
    const payment = await paidPayment(5000)

    await whilePaymentUpdatesFail(payment.id, async () => {
      await payload.create({
        collection: 'refunds',
        data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: `re_${payment.id}`, status: 'succeeded' } as any,
      })
    })

    expect(await refundsOf(payment.id)).toHaveLength(1)
    expect((await reload(payment.id)).status).toBe('succeeded')
  })
})

// Payload's data loader rewrites `req.transactionID` when a request populates a relationship:
// the value goes through a JSON cache key, so the promise an adapter without transactions leaves
// there comes back as an empty object. Whether a side effect's failure fails the request must
// not depend on what the request read before.
describe('a request that populated a relationship before its side effect fails', () => {
  test(`${usesTransactions ? 'is rolled back as a whole' : 'keeps the document and logs the failure'}`, async () => {
    const payment = await paidPayment(5000)
    const earlier = (await payload.create({
      collection: 'refunds',
      data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: `re_earlier_${payment.id}`, status: 'succeeded' } as any,
    })) as unknown as Refund

    const req = await createLocalReq({}, payload)
    const read = (await payload.findByID({ id: earlier.id, collection: 'refunds', depth: 1, req })) as unknown as Refund
    expect(typeof read.payment).toBe('object')

    let seenByHook: unknown = 'hook did not run'
    // First of the afterChange hooks, so it sees the request as the plugin's hooks find it
    const hooks = payload.collections.refunds.config.hooks.afterChange
    const probe: CollectionAfterChangeHook = ({ req: hookReq }) => {
      seenByHook = hookReq.transactionID
    }
    hooks.unshift(probe)
    try {
      await whilePaymentUpdatesFail(payment.id, async () => {
        const created = payload.create({
          collection: 'refunds',
          data: { amount: 4000, currency: 'EUR', payment: payment.id, providerId: `re_later_${payment.id}`, status: 'succeeded' } as any,
          req,
        })
        if (usesTransactions) {
          await expect(created).rejects.toThrow('payment update refused')
        } else {
          await created
        }
      })
    } finally {
      hooks.splice(hooks.indexOf(probe), 1)
    }

    if (usesTransactions) {
      expect(['number', 'string']).toContain(typeof seenByHook)
    } else {
      // The placeholder the data loader left: neither an id nor the original promise
      expect(seenByHook).toEqual({})
    }
    expect(await refundsOf(payment.id)).toHaveLength(usesTransactions ? 1 : 2)
    expect((await reload(payment.id)).status).toBe('partially_refunded')
  })
})
