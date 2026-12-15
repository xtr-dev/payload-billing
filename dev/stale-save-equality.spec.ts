// "Made from the document as it is now" means: the save carries the stored `updatedAt`, to
// the millisecond. Not "an `updatedAt` that is not older than the stored one": every server
// stamps `updatedAt` with its own clock, so with two servers whose clocks differ the stored
// value can go back, and a value a client made up can lie in the future. Neither may count as
// current, and no rule may refuse a change because of what a clock says.
//
// A server with another clock is one process here whose `Date` is shifted for a moment.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, commitTransaction, createLocalReq, getPayload, initTransaction } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Rest = Awaited<ReturnType<typeof restClient>>
type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Rest

beforeAll(async () => {
  const config = buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'stale-save-equality' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'stale-save-equality' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

const readInvoice = (id: number | string) => payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>
const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

/** What the admin panel's edit form holds and sends back: the document as read over REST. */
const form = async (collection: 'invoices' | 'payments', id: number | string): Promise<Doc> => {
  const { id: _id, createdAt: _createdAt, ...fields } = (await rest('GET', `/${collection}/${id}?depth=0`)).body as Doc
  return fields as Doc
}

/**
 * Runs `work` as a server would whose clock differs from this one's by `offset` milliseconds:
 * `new Date()` and `Date.now()` are shifted while it runs.
 */
const withClock = async <T>(offset: number, work: () => Promise<T>): Promise<T> => {
  const RealDate = Date
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(RealDate.now() + offset)
      } else {
        super(...(args as [number]))
      }
    }
    static override now() {
      return RealDate.now() + offset
    }
  }
  globalThis.Date = ShiftedDate as DateConstructor
  try {
    return await work()
  } finally {
    globalThis.Date = RealDate
  }
}

const openInvoiceWithPayment = async () => {
  const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
  const payment = (await payload.create({
    collection: 'payments',
    data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
  })) as unknown as Doc
  return { invoice, payment }
}

const succeed = (payment: Doc) => payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never })

const expectStillPaid = async (invoice: Doc, payment: Doc) => {
  const storedInvoice = await readInvoice(invoice.id)
  expect((await readPayment(payment.id)).status).toBe('succeeded')
  expect(storedInvoice.status).toBe('paid')
  expect(storedInvoice.paidAt).toBeTruthy()
  expect(String(storedInvoice.payment)).toBe(String(payment.id))
}

const message = (response: { body: { errors?: { message: string }[] } }) => response.body.errors?.[0]?.message ?? ''

describe('a payment stored by a server whose clock is behind', () => {
  test.each([200, 2000, 90_000])('the form opened before it (clock %i ms behind) is refused, and the invoice stays paid', async (behind) => {
    const { invoice, payment } = await openInvoiceWithPayment()
    // The admin saves the form once; what that save answers is what the form holds.
    const saved = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...(await form('invoices', invoice.id)), notes: 'first' })
    expect(saved.status).toBe(200)
    const paymentForm = await form('payments', payment.id)

    await withClock(-behind, () => succeed(payment))
    await expectStillPaid(invoice, payment)

    const { id: _id, createdAt: _createdAt, ...held } = saved.body.doc as Doc
    const again = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...held, notes: 'second' })
    expect(again.status).toBe(409)
    expect(message(again)).toMatch(/changed after you opened it/)
    const paymentSave = await rest('PATCH', `/payments/${payment.id}?depth=0`, { ...paymentForm, description: 'checked' })
    expect(paymentSave.status).toBe(409)
    await expectStillPaid(invoice, payment)
  })

  test('every write moves the stored updatedAt on, whatever the clock of the server that makes it', async () => {
    const { invoice } = await openInvoiceWithPayment()
    const before = Date.parse((await readInvoice(invoice.id)).updatedAt)

    const answered = await withClock(-60_000, () => payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'from the server behind' } as never }))

    const stored = Date.parse((await readInvoice(invoice.id)).updatedAt)
    expect(stored).toBeGreaterThan(before)
    expect(Date.parse((answered as unknown as Doc).updatedAt)).toBe(stored)
  })
})

describe('a server whose clock is ahead', () => {
  test('does not keep an admin on another server from changing the status of an invoice it wrote', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    // The server that is 90 seconds ahead writes the invoice last.
    await withClock(90_000, () => payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'from the server ahead' } as never }))

    const current = await form('invoices', invoice.id)
    const voided = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { status: 'void', updatedAt: current.updatedAt })

    expect(message(voided)).toBe('')
    expect(voided.status).toBe(200)
    expect((await readInvoice(invoice.id)).status).toBe('void')
  })
})

describe('two status changes of one invoice in one request', () => {
  // The second update reads another status than the one that was stored when it began, and
  // the change is the request's own: it is not held to what another request may still do.
  test('are both carried out, with and without a transaction', async () => {
    const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
    const req = await createLocalReq({}, payload)
    const began = await initTransaction(req)

    await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'paid' } as never, req })
    const voided = (await payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'void' } as never, req })) as unknown as Doc
    if (began) {
      await commitTransaction(req)
    }

    expect(voided.status).toBe('void')
    expect((await readInvoice(invoice.id)).status).toBe('void')
  })
})

describe('an updatedAt the document does not have', () => {
  test('a later one is refused like an older one: a note, a status, on an invoice and on a payment', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    const stored = (await readInvoice(invoice.id)).updatedAt as string
    // Each document against its own `updatedAt`: the payment is written once more after its
    // invoice is, so the two are not stored with the same one.
    const storedPayment = (await payload.findByID({ id: payment.id, collection: 'payments', depth: 0 })).updatedAt
    const oneMillisecondLater = (value: string) => new Date(Date.parse(value) + 1).toISOString()

    for (const later of [() => '2099-01-01T00:00:00.000Z', oneMillisecondLater]) {
      const note = await rest('PATCH', `/invoices/${invoice.id}`, { notes: 'a note', updatedAt: later(stored) })
      const reopen = await rest('PATCH', `/invoices/${invoice.id}`, { status: 'open', updatedAt: later(stored) })
      const back = await rest('PATCH', `/payments/${payment.id}`, { status: 'pending', updatedAt: later(storedPayment) })
      expect([note.status, reopen.status, back.status]).toEqual([409, 409, 409])
    }
    await expectStillPaid(invoice, payment)
    expect((await readInvoice(invoice.id)).notes ?? null).toBeNull()
  })

  test('a bulk update that sends one does not take a paid invoice or a succeeded payment back', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)

    const invoices = await rest('PATCH', `/invoices?where[id][equals]=${invoice.id}`, { status: 'open', updatedAt: '2099-01-01T00:00:00.000Z' })
    const payments = await rest('PATCH', `/payments?where[id][equals]=${payment.id}`, { status: 'pending', updatedAt: '2099-01-01T00:00:00.000Z' })

    expect(invoices.body.docs ?? []).toHaveLength(0)
    expect(payments.body.docs ?? []).toHaveLength(0)
    await expectStillPaid(invoice, payment)
  })

  test('the Local API with overrideAccess: false is held to the same', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    // With the collection the user signed in to, which the plugin's access rules read and which
    // the oldest supported Payload (3.37) leaves out of a document that was read with `find`.
    const user = { ...(await payload.find({ collection: 'users', limit: 1 })).docs[0], collection: 'users' as const }

    await expect(
      payload.update({ id: invoice.id, collection: 'invoices', data: { status: 'open', updatedAt: '2099-01-01T00:00:00.000Z' } as never, overrideAccess: false, user }),
    ).rejects.toMatchObject({ status: 409 })
    await expectStillPaid(invoice, payment)
  })
})

describe('the stored updatedAt in another notation', () => {
  test('counts as the current one: another offset, more digits than milliseconds', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    const notations = (iso: string) => {
      const shifted = new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().replace('Z', '+05:30')
      return [shifted, iso.replace('Z', '+00:00'), iso.replace('Z', '999Z')]
    }

    let stored = (await readInvoice(invoice.id)).updatedAt as string
    for (const index of [0, 1, 2]) {
      const updatedAt = notations(stored)[index]
      const response = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: `sent as ${updatedAt}`, updatedAt })
      expect(response.status).toBe(200)
      stored = response.body.doc?.updatedAt as string
    }
    const reopened = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { status: 'open', updatedAt: notations(stored)[0] })
    expect(reopened.status).toBe(200)
    expect((await readInvoice(invoice.id)).status).toBe('open')
  })
})

// Only MongoDB can hold a document without `updatedAt`; the SQL columns do not take an empty value.
describe.runIf(process.env.DATABASE_ADAPTER === 'mongodb')('a document whose updatedAt was removed in the database', () => {
  test('can be saved whatever the save sends, and has an updatedAt afterwards', async () => {
    const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
    const collection = (payload.db as unknown as { collections: Record<string, { collection: { updateOne: (...args: unknown[]) => Promise<unknown> } }> }).collections.invoices.collection
    const held = await form('invoices', invoice.id)
    await collection.updateOne({ number: invoice.number }, { $unset: { updatedAt: 1 } })
    expect((await readInvoice(invoice.id)).updatedAt).toBeUndefined()

    const saved = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { ...held, notes: 'Saved without a stored updatedAt' })
    expect(saved.status).toBe(200)
    const stored = await readInvoice(invoice.id)
    expect(stored.notes).toBe('Saved without a stored updatedAt')
    expect(Date.parse(stored.updatedAt)).not.toBeNaN()
    expect((saved.body as { doc: Doc }).doc.updatedAt).toBe(stored.updatedAt)
  })
})

// Only MongoDB can hold a document without `updatedAt` (see above).
describe.runIf(process.env.DATABASE_ADAPTER === 'mongodb')('a paid invoice whose updatedAt was removed in the database', () => {
  test('the refusal to reopen it says how to give it an updatedAt, not to send one it does not have', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)
    const collection = (payload.db as unknown as { collections: Record<string, { collection: { updateOne: (...args: unknown[]) => Promise<unknown> } }> }).collections.invoices.collection
    await collection.updateOne({ number: invoice.number }, { $unset: { updatedAt: 1 } })

    const refused = await rest('PATCH', `/invoices/${invoice.id}`, { status: 'open' })

    expect(refused.status).toBe(400)
    expect(message(refused)).toMatch(/has no `updatedAt` to send\. Save another change to it first/)
    expect(message(refused)).not.toMatch(/Send its current/)

    // The way out the message names: a note first, then the change with that answer's updatedAt.
    const noted = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { notes: 'a note' })
    const reopened = await rest('PATCH', `/invoices/${invoice.id}?depth=0`, { status: 'open', updatedAt: noted.body.doc?.updatedAt })
    expect([noted.status, reopened.status]).toEqual([200, 200])
  })
})

describe('a form from before another change that also holds another number', () => {
  // The hooks of all fields run at the same time, so which refusal answers must not depend on
  // which field gets there first: repeated to give the other order its chances.
  test('is told to reload, not that the number cannot be changed', async () => {
    for (let round = 0; round < 10; round += 1) {
      const invoice = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc
      const held = await form('invoices', invoice.id)
      await payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'changed meanwhile' } as never })

      const response = await rest('PATCH', `/invoices/${invoice.id}`, { ...held, number: `DRAFT-${Date.now()}-123`, issuedAt: '2001-01-01T00:00:00.000Z' })

      expect(response.status).toBe(409)
      expect(message(response)).toMatch(/Reload it/)
    }
  })
})

describe('the link from a collected payment to its invoice', () => {
  test('is not emptied without the current updatedAt', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)

    const without = await rest('PATCH', `/payments/${payment.id}`, { invoice: null })
    expect(without.status).toBe(400)
    expect(message(without)).toMatch(/payment is succeeded.*removing its invoice.*updatedAt/)
    expect(String((await readPayment(payment.id)).invoice)).toBe(String(invoice.id))

    // Decided on the payment as it is now, it is still refused while the invoice records
    // the payment: the invoice would be paid by a payment that points nowhere.
    const current = await form('payments', payment.id)
    const recorded = await rest('PATCH', `/payments/${payment.id}`, { invoice: null, updatedAt: current.updatedAt })
    expect(recorded.status).toBe(400)
    expect(message(recorded)).toMatch(/payment of an invoice/)

    // Taken off the invoice first, it goes through, as for the status.
    const invoiceForm = await form('invoices', invoice.id)
    expect((await rest('PATCH', `/invoices/${invoice.id}`, { payment: null, updatedAt: invoiceForm.updatedAt })).status).toBe(200)
    const withCurrent = await rest('PATCH', `/payments/${payment.id}`, { invoice: null, updatedAt: current.updatedAt })
    expect(withCurrent.status).toBe(200)
    expect((await readPayment(payment.id)).invoice ?? null).toBeNull()
  })

  test('can be emptied on a payment that was not collected, and by the host\'s own code', async () => {
    const { payment } = await openInvoiceWithPayment()
    expect((await rest('PATCH', `/payments/${payment.id}`, { invoice: null })).status).toBe(200)

    const collected = await openInvoiceWithPayment()
    await succeed(collected.payment)
    await payload.update({ id: collected.invoice.id, collection: 'invoices', data: { payment: null } as never })
    const unlinked = (await payload.update({ id: collected.payment.id, collection: 'payments', data: { invoice: null } as never })) as unknown as Doc
    expect(unlinked.invoice ?? null).toBeNull()
  })
})

describe("Payload's duplicate with a status sent along", () => {
  test('gives a draft, like every copy', async () => {
    const { invoice, payment } = await openInvoiceWithPayment()
    await succeed(payment)

    const response = await rest('POST', `/invoices/${invoice.id}/duplicate`, { status: 'paid' })

    expect(response.status).toBeLessThan(300)
    const copy = await readInvoice(response.body.doc?.id as number | string)
    expect(copy.status).toBe('draft')
    expect(copy.paidAt ?? null).toBeNull()
    expect(copy.payment ?? null).toBeNull()
    await expectStillPaid(invoice, payment)

    const local = (await payload.duplicate({ id: invoice.id, collection: 'invoices', data: { status: 'open' } as never })) as unknown as Doc
    expect(local.status).toBe('draft')
  })
})
