// What a payment records on its invoice is one thing: the status `paid`, the date and the
// payment. On a database without transactions (SQLite by default, MongoDB without a replica
// set) nothing takes a half-finished update back, so the three are stored by one statement:
// a hook of the host that throws in the middle of the update, or somebody reading at that
// moment, must not find an invoice with the date it was paid and the status of before.
//
// And when the update that settles the invoice did fail, the provider saying once more that
// the payment succeeded (its message delivered again, a sync) settles it after all. An update
// that only repeats the status the payment already has does not: the admin panel's form sends
// the status with every save.
import type { CollectionAfterChangeHook, CollectionConfig, Payload } from 'payload'

import { testDatabaseAdapter, testUsesTransactions } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { applyPaymentStatus, updateInvoiceOnPaymentSuccess } from '../src/providers/utils'
import type { BillingPluginConfig } from '../src/plugin/config'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

/** How many of the next invoice updates the host's hook fails. */
let failures = 0
/** The invoice as a reader outside the request found it stored while the host's hook ran. */
const seenByReader: Doc[] = []

/**
 * A hook of the host that runs after the update's write and before the plugin's own
 * `afterChange` hook: it looks at what is stored at that moment, as any other reader could,
 * and fails when told to (a mail server that is down).
 */
const hostHook: CollectionAfterChangeHook = async ({ doc, operation, req }) => {
  if (operation !== 'update') {
    return doc
  }
  seenByReader.push((await req.payload.findByID({ id: (doc as Doc).id, collection: 'invoices', depth: 0 })) as unknown as Doc)
  if (failures > 0) {
    failures -= 1
    throw new Error('host hook failed (mail server down)')
  }
  return doc
}

const onDuplicatePayment = vi.fn()

const pluginConfig: BillingPluginConfig = {
  collections: withStaffWrites({
    invoices: {
      extend: (collection: CollectionConfig): CollectionConfig => ({
        ...collection,
        hooks: { ...collection.hooks, afterChange: [hostHook, ...(collection.hooks?.afterChange ?? [])] },
      }),
    },
  }),
  hooks: { onDuplicatePayment },
  providers: [testProvider({ enabled: true })],
}

beforeAll(async () => {
  const config = buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'invoice-paid-together' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin(pluginConfig)],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'invoice-paid-together' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

beforeEach(() => {
  failures = 0
  seenByReader.length = 0
  onDuplicatePayment.mockClear()
})

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

const readInvoice = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

const openInvoiceWithPayment = async () => {
  const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
  const payment = (await payload.create({
    collection: 'payments',
    data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
  })) as unknown as Doc
  return { invoice, payment }
}

const succeed = (payment: Doc) =>
  payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never }).catch((error: unknown) => error)

/** What a provider's report of a succeeded payment does, as the webhook handlers do it. */
const providerReports = async (payment: Doc) => {
  const outcome = await applyPaymentStatus(payload, payment.id, 'succeeded', { provider: 'test', raw: {}, timestamp: new Date().toISOString() }, pluginConfig)
  if (outcome === 'updated') {
    await updateInvoiceOnPaymentSuccess(payload, await readPayment(payment.id) as never, pluginConfig)
  }
  return outcome
}

/** No invoice says when it was paid, or by which payment, without saying that it is paid. */
const expectNoHalfPaidInvoice = (invoice: Doc, payment?: Doc) => {
  if (invoice.status !== 'paid') {
    expect(invoice.paidAt ?? null).toBeNull()
    if (payment) {
      expect(String(invoice.payment ?? '')).not.toBe(String(payment.id))
    }
  } else {
    expect(invoice.paidAt).toBeTruthy()
  }
}

const expectPaidInFull = async (invoice: Doc, payment: Doc) => {
  const stored = await readInvoice(invoice.id)
  expect((await readPayment(payment.id)).status).toBe('succeeded')
  expect(stored.status).toBe('paid')
  expect(stored.paidAt).toBeTruthy()
  expect(String(stored.payment)).toBe(String(payment.id))
}

describe('a host hook that fails while a payment marks its invoice paid', () => {
  test('leaves no invoice with a paid date and another status, and the provider reporting the payment settles it', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    failures = 1

    const first = await succeed(payment)

    for (const seen of seenByReader) {
      expectNoHalfPaidInvoice(seen, payment)
    }
    expectNoHalfPaidInvoice(await readInvoice(invoice.id), payment)
    if (testUsesTransactions()) {
      // The hook's failure took the whole request back: the payment is not stored as paid.
      expect(first).toBeInstanceOf(Error)
      expect((await readPayment(payment.id)).status).toBe('pending')
    } else {
      expect((await readPayment(payment.id)).status).toBe('succeeded')
    }

    if (!testUsesTransactions()) {
      // The same update sent again changes no status and settles nothing.
      await succeed(payment)
      expect((await readInvoice(invoice.id)).status).toBe('open')
    }

    expect(await providerReports(payment)).toBe('updated')
    await expectPaidInFull(invoice, payment)
  })

  test('the provider reporting the payment again settles the invoice as well', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    // Both attempts of the first delivery fail: the payment's own hook and the step after it.
    failures = 2
    const report = () => providerReports(payment)

    await report().catch((error: unknown) => error)
    expectNoHalfPaidInvoice(await readInvoice(invoice.id), payment)

    failures = 0
    expect(await report()).toBe('updated')
    await expectPaidInFull(invoice, payment)
  })

  test('an invoice an earlier version left open with its paid date and payment is settled by the next report', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    await expectPaidInFull(invoice, payment)
    // The state a failed update left behind before the three were stored together.
    await payload.db.updateOne({ id: invoice.id, collection: 'invoices', data: { status: 'open' }, returning: false })
    expect((await readInvoice(invoice.id)).status).toBe('open')

    await providerReports(payment)

    await expectPaidInFull(invoice, payment)
  })

  test('a status set to paid by hand: refused as a whole or stored as a whole', async () => {
    const { invoice } = await openInvoiceWithPayment()
    failures = 1

    const failed = await rest('PATCH', `/invoices/${invoice.id}`, { status: 'paid' })

    expect(failed.status).toBe(500)
    expectNoHalfPaidInvoice(await readInvoice(invoice.id))
    for (const seen of seenByReader) {
      expectNoHalfPaidInvoice(seen)
    }

    expect((await rest('PATCH', `/invoices/${invoice.id}`, { status: 'paid' })).status).toBe(200)
    const stored = await readInvoice(invoice.id)
    expect(stored.status).toBe('paid')
    expect(stored.paidAt).toBeTruthy()
  })
})

describe('a payment that is reported as succeeded again', () => {
  test('writes nothing to an invoice it has settled', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    const settled = await readInvoice(invoice.id)
    seenByReader.length = 0

    await providerReports(payment)

    // The host's hook on invoices did not run: there was no update of the invoice.
    expect(seenByReader).toHaveLength(0)
    expect(await readInvoice(invoice.id)).toEqual(settled)
  })

  test('a save of the payment leaves a reopened invoice alone, with or without the status it already has', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'open' } as never })

    await payload.update({ id: payment.id, collection: 'payments', data: { description: 'checked' } as never })
    await payload.update({ id: payment.id, collection: 'payments', data: { description: 'checked again', status: 'succeeded' } as never })

    expect((await readInvoice(invoice.id)).status).toBe('open')
  })

  test('tells the host about a double payment once', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    const second = (await payload.create({
      collection: 'payments',
      data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
    })) as unknown as Doc
    await succeed(payment)

    await succeed(second)
    await succeed(second)

    expect(onDuplicatePayment).toHaveBeenCalledTimes(1)
    await expectPaidInFull(invoice, payment)
  })
})

describe('an update that sets the status together with the payment', () => {
  test('answers with all three and stores them, with an updatedAt the next save can send back', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()

    const response = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { payment: payment.id, status: 'paid' })

    expect(response.status).toBe(200)
    const stored = await readInvoice(invoice.id)
    expect([response.body.doc?.status, String(response.body.doc?.payment), response.body.doc?.paidAt]).toEqual(['paid', String(payment.id), stored.paidAt])
    expect([stored.status, String(stored.payment)]).toEqual(['paid', String(payment.id)])
    expect(response.body.doc?.updatedAt).toBe(stored.updatedAt)
    const next = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: 'a note', updatedAt: response.body.doc?.updatedAt })
    expect(next.status).toBe(200)
  })

  // Where the status is written by a statement of its own, the payment is checked before the
  // update's write: the database would refuse the statement after the other fields were stored.
  // With a transaction the update's own write carries the payment, as it always did.
  test.runIf(!testUsesTransactions())('a payment that does not exist is refused, and nothing of the status is stored', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await payload.delete({ id: payment.id, collection: 'payments' })

    const response = await rest('PATCH', `/invoices/${invoice.id}`, { payment: payment.id, status: 'paid' })

    expect(response.status).toBe(400)
    expect((await readInvoice(invoice.id)).status).toBe('open')
  })
})
