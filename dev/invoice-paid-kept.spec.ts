// A payment that arrives while somebody saves the invoice (or the payment) it belongs to.
//
// Payload's update reads the document, runs the hooks and writes every field. A save that
// read the invoice before the payment and writes after it must not put back what it read:
// the status, the date the invoice was paid, the link to the payment. The provider was told
// that its message arrived and does not send it again, so what such a save undoes stays
// undone.
//
// The saves here are held up in a hook of the host, which is what makes the overlap certain.
import type { CollectionConfig, Payload } from 'payload'

import { testDatabaseAdapter, testUsesTransactions } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { applyPaymentStatus } from '../src/providers/utils'
import { testProvider } from '../src/providers/test'
import { usesMongoDB } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

/** A save that is held up: `entered` settles when its hook has been reached, `release` lets it go on. */
interface Hold {
  entered: Promise<void>
  release: () => void
}

/** The saves to hold up, by the text in the field the hook looks at. */
const holds = new Map<string, { enter: () => void; released: Promise<void> }>()

const holdNext = (key: string): Hold => {
  let enter = () => {}
  let release = () => {}
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  holds.set(key, { enter, released })
  return { entered, release }
}

/**
 * Adds a `beforeChange` hook after the plugin's own (where "spread the existing hooks" puts a
 * host's hook) that waits when the save carries a text that `holdNext` was called with.
 */
const holdsUp = (field: 'description' | 'notes' | 'status') => (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  hooks: {
    ...collection.hooks,
    // The same after the write, while the request's transaction is still open: `holdNext`
    // with the text 'written: ' in front.
    afterChange: [
      ...(collection.hooks?.afterChange ?? []),
      async ({ doc }: { doc: Record<string, unknown> }) => {
        const hold = holds.get(`written: ${String(doc[field])}`)
        if (hold) {
          holds.delete(`written: ${String(doc[field])}`)
          hold.enter()
          await hold.released
        }
        return doc
      },
    ],
    beforeChange: [
      ...(collection.hooks?.beforeChange ?? []),
      async ({ data }: { data: Record<string, unknown> }) => {
        const hold = holds.get(String(data[field]))
        if (hold) {
          holds.delete(String(data[field]))
          hold.enter()
          await hold.released
        }
        return data
      },
    ],
    // The same before the update has read the document: `holdNext` with 'sent: ' in front.
    // That is a request that was sent but had to wait for the database, as on SQLite while
    // another server process writes.
    beforeOperation: [
      ...(collection.hooks?.beforeOperation ?? []),
      async ({ args }) => {
        const key = `sent: ${String((args as { data?: Record<string, unknown> } | undefined)?.data?.[field])}`
        const hold = holds.get(key)
        if (hold) {
          holds.delete(key)
          hold.enter()
          await hold.released
        }
        return args
      },
    ],
  },
})

/**
 * Adds a `beforeChange` hook to the `notes` field that waits when the note is a text that
 * `holdNext` was called with, with 'late: ' in front. Field hooks run after every hook of the
 * collection, so a save held here has made all its checks and only has its write left.
 */
const holdsUpLate = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  fields: collection.fields.map((field) => {
    if (!('name' in field) || field.name !== 'notes' || field.type !== 'textarea') {
      return field
    }
    return {
      ...field,
      hooks: {
        ...field.hooks,
        beforeChange: [
          ...(field.hooks?.beforeChange ?? []),
          async ({ value }: { value?: unknown }) => {
            const hold = holds.get(`late: ${String(value)}`)
            if (hold) {
              holds.delete(`late: ${String(value)}`)
              hold.enter()
              await hold.released
            }
            return value
          },
        ],
      },
    }
  }),
})

const start = async (database: string, assign: 'create' | 'finalize', invoiceField: 'notes' | 'status' = 'notes'): Promise<Payload> => {
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: database, postgres: { pool: { idleTimeoutMillis: 1000 } } }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          invoices: { extend: (collection) => holdsUpLate(holdsUp(invoiceField)(collection)) },
          payments: { extend: holdsUp('description') },
        },
        invoiceNumbers: { assign },
        providers: [testProvider({ enabled: true })],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: database })
  instances.push(payload)
  return payload
}

type Doc = { id: number | string } & Record<string, any>

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Test item', quantity: 1, unitAmount: 1000 }],
}

const createInvoice = (payload: Payload, status: string) =>
  payload.create({ collection: 'invoices', data: { ...invoiceData, status } as never }) as unknown as Promise<Doc>

const createPayment = (payload: Payload, invoice: Doc) =>
  payload.create({
    collection: 'payments',
    data: { amount: invoice.amount, currency: 'EUR', invoice: invoice.id, provider: 'test', status: 'pending' } as never,
  }) as unknown as Promise<Doc>

const updateInvoice = (payload: Payload, id: number | string, data: Record<string, unknown>) =>
  payload.update({ id, collection: 'invoices', data: data as never }) as unknown as Promise<Doc>

/** What the provider's message does: the payment succeeded, and the plugin settles its invoice. */
const succeed = (payload: Payload, payment: Doc) =>
  payload.update({ id: payment.id, collection: 'payments', data: { status: 'succeeded' } as never }) as unknown as Promise<Doc>

const readInvoice = (payload: Payload, id: number | string) =>
  payload.findByID({ id, collection: 'invoices', depth: 0 }) as unknown as Promise<Doc>

const readPayment = (payload: Payload, id: number | string) =>
  payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>

const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds))

// On MongoDB with transactions the database ends one of two requests that write one document,
// and nothing of it is stored. Which one differs per case; the tests below say what has to
// hold whichever it was.
const mongoWithTransactions = usesMongoDB && testUsesTransactions()

/** The payment succeeded and its invoice says so in full, or neither happened. */
const expectPaidInFull = (invoice: Doc, payment: Doc) => {
  expect(payment.status).toBe('succeeded')
  expect(invoice.status).toBe('paid')
  expect(invoice.paidAt).toBeTruthy()
  expect(String(invoice.payment)).toBe(String(payment.id))
}

describe.each(['create', 'finalize'] as const)('a save of an invoice that overlaps its payment (assign: %s)', (assign) => {
  let payload: Payload

  test.each([
    ['a note only', false],
    ['the whole document it read', true],
  ])('with %s: the invoice stays paid, with its date and its payment', async (_name, whole) => {
    payload ??= await start(`paid-kept-notes-${assign}`, assign)
    const invoice = await createInvoice(payload, 'open')
    const payment = await createPayment(payload, invoice)
    const key = `hold ${String(invoice.id)}`
    const hold = holdNext(key)
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...read } = await readInvoice(payload, invoice.id)

    const save = updateInvoice(payload, invoice.id, whole ? { ...read, notes: key } : { notes: key }).catch((error: unknown) => error)
    await hold.entered
    const paid = succeed(payload, payment).catch((error: unknown) => error)
    // Long enough for the payment to be written where the database lets it through.
    await pause(300)
    hold.release()
    const [saved, settled] = await Promise.all([save, paid])

    if (mongoWithTransactions && settled instanceof Error) {
      // The save was first, the payment was ended: nothing of it is stored, and the provider
      // (or the test, here) reports it again.
      expect(saved).not.toBeInstanceOf(Error)
      await succeed(payload, payment)
    } else {
      expect(settled).not.toBeInstanceOf(Error)
    }
    expectPaidInFull(await readInvoice(payload, invoice.id), await readPayment(payload, payment.id))
  })

  test('a save that opens a draft, held up while the payment marks the invoice paid, does not undo the payment', async () => {
    const invoice = await createInvoice(payload, 'draft')
    const payment = await createPayment(payload, invoice)
    const key = `opening ${String(invoice.id)}`
    const hold = holdNext(key)

    const opening = updateInvoice(payload, invoice.id, { notes: key, status: 'open' }).catch((error: unknown) => error)
    await hold.entered
    const paid = succeed(payload, payment).catch((error: unknown) => error)
    await pause(300)
    hold.release()
    const [, settled] = await Promise.all([opening, paid])

    if (settled instanceof Error) {
      // Only where the database ends one of two requests on one document.
      expect(mongoWithTransactions).toBe(true)
      expect((await readPayment(payload, payment.id)).status).not.toBe('succeeded')
      await succeed(payload, payment)
    }
    const stored = await readInvoice(payload, invoice.id)
    expectPaidInFull(stored, await readPayment(payload, payment.id))
    expect(stored.number).toMatch(/^INV-/)
  })
})

describe('a save that sets a status and has only its write left when the payment arrives', () => {
  test.each(['create', 'finalize'] as const)('does not write its status over the payment (assign: %s)', async (assign) => {
    const payload = await start(`paid-kept-late-${assign}`, assign)
    const invoice = await createInvoice(payload, assign === 'finalize' ? 'draft' : 'open')
    const payment = await createPayment(payload, invoice)
    const key = `last moment ${String(invoice.id)}`
    const hold = holdNext(`late: ${key}`)

    // With assign 'finalize' the save opens the draft; otherwise it voids the open invoice.
    const wanted = assign === 'finalize' ? 'open' : 'void'
    const save = updateInvoice(payload, invoice.id, { notes: key, status: wanted }).catch((error: unknown) => error)
    await hold.entered
    const paid = succeed(payload, payment).catch((error: unknown) => error)
    await pause(300)
    hold.release()
    const [saved, settled] = await Promise.all([save, paid])

    const stored = await readInvoice(payload, invoice.id)
    const storedPayment = await readPayment(payload, payment.id)
    if (settled instanceof Error) {
      // The save held the invoice (Postgres makes the payment wait instead, MongoDB with
      // transactions ends it): nothing of the payment is stored, and it can be reported again.
      expect(mongoWithTransactions ? 'ended by MongoDB' : settled.message).toBe('ended by MongoDB')
      expect(storedPayment.status).toBe('pending')
      expect(stored.status).toBe(wanted)
      return
    }
    expect(storedPayment.status).toBe('succeeded')
    if (stored.status === wanted && wanted === 'void') {
      // The save was first and the payment found a voided invoice: it is recorded on it.
      expect(String(stored.payment)).toBe(String(payment.id))
      return
    }
    // The payment was first, or came after an opened draft: the invoice is paid, and a save
    // that would have taken that back was refused.
    expectPaidInFull(stored, storedPayment)
    if (saved instanceof Error) {
      expect((saved as { status?: number }).status).toBe(409)
    }
  })
})

describe('a save that was sent before the payment and reads the invoice after it', () => {
  test.each(['create', 'finalize'] as const)('does not take the invoice back from paid (assign: %s)', async (assign) => {
    const payload = await start(`paid-kept-sent-${assign}`, assign)
    const invoice = await createInvoice(payload, assign === 'finalize' ? 'draft' : 'open')
    const payment = await createPayment(payload, invoice)
    const key = `sent first ${String(invoice.id)}`
    const hold = holdNext(`sent: ${key}`)

    // With assign 'finalize' the save opens the draft; otherwise it voids the open invoice.
    const wanted = assign === 'finalize' ? 'open' : 'void'
    const save = updateInvoice(payload, invoice.id, { notes: key, status: wanted }).catch((error: unknown) => error)
    await hold.entered
    await pause(5)
    await succeed(payload, payment)
    hold.release()
    const saved = await save

    expect(saved).toBeInstanceOf(Error)
    expect((saved as { status?: number }).status).toBe(409)
    expectPaidInFull(await readInvoice(payload, invoice.id), await readPayment(payload, payment.id))

    // The same change, made by somebody who has seen that the invoice is paid, goes through.
    const again = await updateInvoice(payload, invoice.id, { status: 'void' })
    expect(again.status).toBe('void')
  })
})

describe('the payment that marks an invoice paid, held up while a save opens the draft', () => {
  test('still marks it paid, and the save that comes after it does not take that back', async () => {
    const payload = await start('paid-kept-status', 'finalize', 'status')
    const invoice = await createInvoice(payload, 'draft')
    const payment = await createPayment(payload, invoice)
    // The plugin's own update of the invoice is the one that carries `paid`.
    const hold = holdNext('paid')

    const paid = succeed(payload, payment).catch((error: unknown) => error)
    await hold.entered
    const opening = updateInvoice(payload, invoice.id, { status: 'open' }).catch((error: unknown) => error)
    await pause(300)
    hold.release()
    const [settled] = await Promise.all([paid, opening])

    if (settled instanceof Error) {
      expect(mongoWithTransactions).toBe(true)
      await succeed(payload, payment)
    }
    const stored = await readInvoice(payload, invoice.id)
    expectPaidInFull(stored, await readPayment(payload, payment.id))
    expect(stored.number).toMatch(/^INV-/)
  })
})

describe('a save of a payment that overlaps the provider reporting it paid', () => {
  test('does not put the payment back to pending', async () => {
    const payload = await start('paid-kept-payment', 'create')
    const invoice = await createInvoice(payload, 'open')
    const payment = await createPayment(payload, invoice)
    const key = `hold ${String(payment.id)}`
    const hold = holdNext(key)

    const save = (
      payload.update({ id: payment.id, collection: 'payments', data: { description: key } as never }) as unknown as Promise<Doc>
    ).catch((error: unknown) => error)
    await hold.entered
    const paid = succeed(payload, payment).catch((error: unknown) => error)
    await pause(300)
    hold.release()
    const [, settled] = await Promise.all([save, paid])

    if (settled instanceof Error) {
      expect(mongoWithTransactions).toBe(true)
      await succeed(payload, payment)
    }
    expectPaidInFull(await readInvoice(payload, invoice.id), await readPayment(payload, payment.id))
  })
})

describe("the provider's report of a paid payment, while a save of that payment has written and not yet finished", () => {
  test('is stored without the provider having to send it again', async () => {
    const pluginConfig = { providers: [testProvider({ enabled: true })] }
    const payload = await start('paid-kept-provider', 'create')
    const invoice = await createInvoice(payload, 'open')
    const payment = await createPayment(payload, invoice)
    const key = `saving ${String(payment.id)}`
    const hold = holdNext(`written: ${key}`)

    const save = (
      payload.update({ id: payment.id, collection: 'payments', data: { description: key } as never }) as unknown as Promise<Doc>
    ).catch((error: unknown) => error)
    await hold.entered
    // What a webhook handler does with the provider's message. On MongoDB with transactions
    // the first attempts meet the save's unfinished write and are ended by the database.
    const reported = applyPaymentStatus(payload, payment.id, 'succeeded', { provider: 'test', raw: { paid: true }, timestamp: new Date().toISOString() }, pluginConfig).catch(
      (error: unknown) => error,
    )
    await pause(150)
    hold.release()
    const [saved, outcome] = await Promise.all([save, reported])

    expect(saved).not.toBeInstanceOf(Error)
    expect(outcome).toBe('updated')
    const stored = await readPayment(payload, payment.id)
    expect(stored.description).toBe(key)
    expectPaidInFull(await readInvoice(payload, invoice.id), stored)
  })

  test('also when a save is opening the draft the payment belongs to at that moment', async () => {
    const pluginConfig = { providers: [testProvider({ enabled: true })] }
    const payload = await start('paid-kept-provider-finalize', 'finalize')
    const invoice = await createInvoice(payload, 'draft')
    const payment = await createPayment(payload, invoice)
    const key = `opening ${String(invoice.id)}`
    const hold = holdNext(key)

    const opening = updateInvoice(payload, invoice.id, { notes: key, status: 'open' }).catch((error: unknown) => error)
    await hold.entered
    const reported = applyPaymentStatus(
      payload,
      payment.id,
      'succeeded',
      { provider: 'test', raw: { paid: true }, timestamp: new Date().toISOString() },
      pluginConfig,
    ).catch((error: unknown) => error)
    await pause(150)
    hold.release()
    const [, outcome] = await Promise.all([opening, reported])

    expect(outcome).toBe('updated')
    const stored = await readInvoice(payload, invoice.id)
    expectPaidInFull(stored, await readPayment(payload, payment.id))
    expect(stored.number).toMatch(/^INV-/)
  })
})
