// `invoices.lockTotals`: once an invoice is issued (or paid), callers of the API cannot change
// what it says: its lines, discount, tax, currency, addressee and number. They can still mark
// it paid or void, add notes and link a payment; the plugin's own flows and the host's own
// code are not held to the lock.
import type { Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { BillingPluginConfig } from '../src/plugin/config'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { errorPaths, restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Rest = Awaited<ReturnType<typeof restClient>>
type Doc = { id: number | string } & Record<string, any>

const instances: Payload[] = []

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.db.destroy?.()))
})

const configWith = (
  database: string,
  lockTotals: NonNullable<BillingPluginConfig['invoices']>['lockTotals'],
  invoiceNumbers?: BillingPluginConfig['invoiceNumbers'],
) =>
  buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: database }),
    email: testEmailAdapter,
    plugins: [billingPlugin({ collections: withStaffWrites(), invoiceNumbers, invoices: { lockTotals }, providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })

const invoiceData = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [
    { description: 'Design work', quantity: 2, taxRate: 21, unitAmount: 5000 },
    { description: 'Hosting', quantity: 1, taxRate: 21, unitAmount: 1500 },
  ],
}

/** A value as a GraphQL literal: JSON with the quotes around object keys left out. */
const literal = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(literal).join(', ')}]`
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, entry]) => `${key}: ${literal(entry)}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

/** The parts of an invoice the lock is about, for comparing before and after a refused request. */
const figures = (doc: Doc) => ({
  amount: doc.amount,
  billingAddress: doc.billingAddress,
  currency: doc.currency,
  customerInfo: doc.customerInfo,
  discountAmount: doc.discountAmount ?? null,
  lines: (doc.items as Doc[]).map((line) => [line.description, line.quantity, line.unitAmount, line.totalAmount]),
  number: doc.number,
  subtotal: doc.subtotal,
  taxAmount: doc.taxAmount,
})

describe("lockTotals: 'issued'", () => {
  let payload: Payload
  let rest: Rest
  let graphql: (query: string) => Promise<{ data?: Record<string, any>; errors?: { message: string }[] }>

  beforeAll(async () => {
    const config = configWith('lock-issued', 'issued')
    payload = await getPayload({ config, key: 'lock-issued' })
    instances.push(payload)
    rest = await restClient(payload)
    const email = `graphql-${process.pid}-${Date.now()}@example.com`
    await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as never })
    const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })
    graphql = async (query) => {
      const response = await GRAPHQL_POST(config)(
        new Request('http://localhost:3000/api/graphql', {
          body: JSON.stringify({ query }),
          headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
          method: 'POST',
        }),
      )
      return (await response.json()) as never
    }
  })

  const stored = async (id: number | string) =>
    (await payload.findByID({ id, collection: 'invoices', depth: 0 })) as unknown as Doc

  /** An invoice made by the host's code, in the given status. */
  const invoice = async (status: string, data: Record<string, unknown> = {}) =>
    (await payload.create({ collection: 'invoices', data: { ...invoiceData, status, ...data } as never })) as unknown as Doc

  test('a draft is edited freely', async () => {
    const draft = await invoice('draft')

    const response = await rest('PATCH', `/invoices/${draft.id}`, {
      discountAmount: 500,
      items: [{ description: 'Other work', quantity: 1, taxRate: 21, unitAmount: 9000 }],
    })

    expect(response.status).toBe(200)
    expect(response.body.doc).toMatchObject({ discountAmount: 500, subtotal: 9000 })
  })

  test.each([
    ['items', { items: [{ description: 'Design work', quantity: 3, taxRate: 21, unitAmount: 5000 }] }],
    ['items', { items: [...invoiceData.items, { description: 'One more', quantity: 1, unitAmount: 100 }] }],
    ['items', { items: [{ ...invoiceData.items[0], description: 'Design work, revised' }, invoiceData.items[1]] }],
    ['items', { items: [{ ...invoiceData.items[0], taxRate: 9 }, invoiceData.items[1]] }],
    ['discountAmount', { discountAmount: 100 }],
    ['pricesIncludeTax', { pricesIncludeTax: true }],
    ['customerInfo', { customerInfo: { name: 'John Doe', email: 'jane@example.com' } }],
    ['billingAddress', { billingAddress: { ...invoiceData.billingAddress, city: 'Another City' } }],
    ['status', { status: 'draft' }],
  ])('an issued invoice refuses a change of %s over REST and stays as it was', async (path, change) => {
    const issued = await invoice('open')
    const before = figures(await stored(issued.id))

    const response = await rest('PATCH', `/invoices/${issued.id}`, change)

    expect(response.status).toBe(400)
    expect(errorPaths(response)).toEqual([path])
    expect(response.body.errors?.[0]?.data?.errors?.[0]?.message).toContain('locked')
    const after = await stored(issued.id)
    expect(figures(after)).toEqual(before)
    expect(after.status).toBe('open')
  })

  test('a tax figure of the host and the currency are locked too', async () => {
    const issued = await invoice('open', { items: [{ description: 'Service', quantity: 1, unitAmount: 10000 }], taxAmount: 700 })

    const tax = await rest('PATCH', `/invoices/${issued.id}`, { taxAmount: 900 })
    expect(tax.status).toBe(400)
    expect(errorPaths(tax)).toEqual(['taxAmount'])
    const currency = await rest('PATCH', `/invoices/${issued.id}`, { currency: 'USD' })
    expect(currency.status).toBe(400)

    expect(await stored(issued.id)).toMatchObject({ amount: 10700, currency: 'EUR', taxAmount: 700 })
  })

  test('status, notes, the due date and metadata of an issued invoice stay editable, also when the whole document is sent back', async () => {
    const issued = await invoice('open')
    const before = figures(await stored(issued.id))

    const notes = await rest('PATCH', `/invoices/${issued.id}`, { customerNotes: 'Thank you', notes: 'Called the customer' })
    expect(notes.status).toBe(200)
    const due = await rest('PATCH', `/invoices/${issued.id}`, { dueDate: '2027-03-01T12:00:00.000Z', metadata: { order: 'A-17' } })
    expect(due.status).toBe(200)

    // What the admin panel does on save: every field goes back, one of them changed.
    const whole = (await rest('GET', `/invoices/${issued.id}?depth=0`)).body
    const saved = await rest('PATCH', `/invoices/${issued.id}`, { ...whole, notes: 'Saved from the edit form' })
    expect(saved.status).toBe(200)
    // The same lines without their row ids are the same lines.
    const resent = await rest('PATCH', `/invoices/${issued.id}`, { items: invoiceData.items, notes: 'Lines sent again' })
    expect(resent.status).toBe(200)

    const paid = await rest('PATCH', `/invoices/${issued.id}`, { status: 'paid' })
    expect(paid.status).toBe(200)
    // Leaving `paid` is a separate rule from the lock: the change has to come with the
    // `updatedAt` of the invoice as it is now, as the admin panel's form sends it.
    const voided = await rest('PATCH', `/invoices/${issued.id}`, { status: 'void', updatedAt: paid.body.doc?.updatedAt })
    expect(voided.status).toBe(200)

    const after = await stored(issued.id)
    expect(figures(after)).toEqual(before)
    expect(after).toMatchObject({ customerNotes: 'Thank you', notes: 'Lines sent again', status: 'void' })
  })

  test('the same holds over GraphQL', async () => {
    const issued = await invoice('open')
    const before = figures(await stored(issued.id))
    const id = JSON.stringify(issued.id)

    // The GraphQL input type of an update asks for every required field, so each request
    // carries the whole invoice, as a client that edits one would send it.
    const whole = { billingAddress: invoiceData.billingAddress, customerInfo: invoiceData.customerInfo, items: invoiceData.items }
    const mutation = (data: Record<string, unknown>, extra = '') =>
      graphql(`mutation { updateInvoice(id: ${id}, data: { ${literal({ ...whole, ...data }).slice(1, -1)}${extra} }) { notes status } }`)

    const refused = await mutation({ discountAmount: 100 })
    expect(refused.errors?.[0]?.message).toContain('discountAmount cannot be changed')
    const lines = await mutation({ items: [{ ...invoiceData.items[0], quantity: 5 }, invoiceData.items[1]] })
    expect(lines.errors?.[0]?.message).toContain('items cannot be changed')
    const unlocked = await mutation({}, ', status: draft')
    expect(unlocked.errors?.[0]?.message).toContain('The status cannot be set to draft')

    const allowed = await mutation({ notes: 'By GraphQL' }, ', status: paid')
    expect(allowed.errors).toBeUndefined()
    expect(allowed.data?.updateInvoice).toEqual({ notes: 'By GraphQL', status: 'paid' })
    expect(figures(await stored(issued.id))).toEqual(before)
  })

  test('a bulk update changes the drafts it matches and reports the issued invoices as refused', async () => {
    const draft = await invoice('draft')
    const issued = await invoice('open')
    const before = figures(await stored(issued.id))

    const response = await rest('PATCH', `/invoices?where[id][in]=${draft.id},${issued.id}`, { discountAmount: 250 })

    expect(response.body.docs?.map((doc) => String(doc.id))).toEqual([String(draft.id)])
    expect(response.body.errors).toHaveLength(1)
    expect(response.body.errors?.[0]).toMatchObject({ id: issued.id })
    expect((await stored(draft.id)).discountAmount).toBe(250)
    expect(figures(await stored(issued.id))).toEqual(before)
  })

  test('a copy of an issued invoice is a draft that is not locked', async () => {
    const issued = await invoice('paid')

    const copied = await rest('POST', `/invoices/${issued.id}/duplicate`, {})
    expect(copied.status).toBeLessThan(300)
    const copy = copied.body.doc as Doc
    expect(copy.status).toBe('draft')

    const edited = await rest('PATCH', `/invoices/${copy.id}`, { items: [{ description: 'New order', quantity: 1, unitAmount: 2500 }] })
    expect(edited.status).toBe(200)
    expect(edited.body.doc?.subtotal).toBe(2500)
  })

  test("the host's own code can still correct an issued invoice, and set it back to draft", async () => {
    const issued = await invoice('open')

    const corrected = (await payload.update({
      id: issued.id,
      collection: 'invoices',
      data: { items: [{ description: 'Design work', quantity: 1, taxRate: 21, unitAmount: 5000 }] } as never,
    })) as unknown as Doc
    expect(corrected.subtotal).toBe(5000)

    const reopened = (await payload.update({ id: issued.id, collection: 'invoices', data: { status: 'draft' } as never })) as unknown as Doc
    expect(reopened.status).toBe('draft')
    // A draft is not locked, for anyone.
    const edited = await rest('PATCH', `/invoices/${issued.id}`, { discountAmount: 100 })
    expect(edited.status).toBe(200)
  })

  test('an issued invoice stored by 0.16.0 can still get notes and a status, and keeps the figures it was stored with', async () => {
    // Written without the hooks, as 0.16.0 stored invoices: no tax fields, no date of issue,
    // and a total that was typed in and is not what the lines add up to.
    const legacy = (await payload.db.create({
      collection: 'invoices',
      data: {
        amount: 1210,
        billingAddress: invoiceData.billingAddress,
        currency: 'EUR',
        customerInfo: invoiceData.customerInfo,
        items: [{ id: '6750a0a0a0a0a0a0a0a0b001', description: 'Old work', quantity: 1, totalAmount: 1000, unitAmount: 1000 }],
        number: `INV-17000000${Date.now() % 100000}`,
        status: 'open',
        subtotal: 1000,
        taxAmount: 210,
      },
    })) as Doc
    const before = figures(await stored(legacy.id))

    const notes = await rest('PATCH', `/invoices/${legacy.id}`, { notes: 'Reminder sent' })
    expect(notes.body.errors).toBeUndefined()
    const whole = (await rest('GET', `/invoices/${legacy.id}?depth=0`)).body
    const saved = await rest('PATCH', `/invoices/${legacy.id}`, { ...whole, status: 'paid' })
    expect(saved.body.errors).toBeUndefined()

    const after = await stored(legacy.id)
    expect(figures(after)).toEqual(before)
    expect(after).toMatchObject({ notes: 'Reminder sent', status: 'paid' })
    const changed = await rest('PATCH', `/invoices/${legacy.id}`, { taxAmount: 0 })
    expect(changed.status).toBe(400)
  })

  test('an invoice that 0.16.0 stored without a tax or discount figure (null) can still get notes and a status', async () => {
    const legacy = (await payload.db.create({
      collection: 'invoices',
      data: {
        amount: 1000,
        billingAddress: invoiceData.billingAddress,
        currency: 'EUR',
        customerInfo: invoiceData.customerInfo,
        discountAmount: null,
        items: [{ id: '6750a0a0a0a0a0a0a0a0b002', description: 'Old work', quantity: 1, totalAmount: 1000, unitAmount: 1000 }],
        number: `INV-17100000${Date.now() % 100000}`,
        status: 'open',
        subtotal: 1000,
        taxAmount: null,
      },
    })) as Doc

    const notes = await rest('PATCH', `/invoices/${legacy.id}`, { notes: 'Reminder sent' })
    expect(notes.body.errors).toBeUndefined()
    const zero = await rest('PATCH', `/invoices/${legacy.id}`, { notes: 'Checked', taxAmount: 0 })
    expect(zero.body.errors).toBeUndefined()
    const whole = (await rest('GET', `/invoices/${legacy.id}?depth=0`)).body
    const paid = await rest('PATCH', `/invoices/${legacy.id}`, { ...whole, status: 'paid' })
    expect(paid.body.errors).toBeUndefined()
    expect(await stored(legacy.id)).toMatchObject({ amount: 1000, notes: 'Checked', status: 'paid' })

    // A real change of the figure is still refused.
    const changed = await rest('PATCH', `/invoices/${legacy.id}`, { taxAmount: 210 })
    expect(changed.status).toBe(400)
    expect(errorPaths(changed)).toEqual(['taxAmount'])
  })

  // 0.16.0 could store "not a number" in a figure on Postgres and SQLite; MongoDB refused it.
  // REST shows such a figure as an empty field, and the admin panel's form sends it back so.
  test.skipIf(testAdapterName() === 'mongodb')(
    'an invoice with a discount that 0.16.0 stored as "not a number" can be saved whole, as the admin form sends it',
    async () => {
      const issued = await invoice('open')
      const before = await stored(issued.id)
      const db = payload.db as unknown as { drizzle: unknown; execute: (args: { drizzle: unknown; raw: string }) => Promise<unknown> }
      await db.execute({ drizzle: db.drizzle, raw: `UPDATE "invoices" SET "discount_amount" = 'NaN' WHERE "id" = ${Number(issued.id)}` })

      const whole = (await rest('GET', `/invoices/${issued.id}?depth=0`)).body
      expect(whole.discountAmount).toBeNull()
      const saved = await rest('PATCH', `/invoices/${issued.id}`, { ...whole, notes: 'Saved from the form' })
      expect(saved.body.errors).toBeUndefined()
      // The empty discount the form sent is what is stored now: no discount, as before.
      expect(await stored(issued.id)).toMatchObject({ amount: before.amount, discountAmount: null, notes: 'Saved from the form' })

      const changed = await rest('PATCH', `/invoices/${issued.id}`, { discountAmount: 100 })
      expect(changed.status).toBe(400)
      expect(errorPaths(changed)).toEqual(['discountAmount'])
    },
  )

  test('a payment that succeeds still marks its issued invoice paid, and a refund is still recorded', async () => {
    const issued = await invoice('open')
    const amount = (await stored(issued.id)).amount as number
    const created = await rest('POST', '/payments', { amount, currency: 'EUR', invoice: issued.id, provider: 'test' })
    expect(created.status).toBe(201)
    const payment = created.body.doc as Doc

    const succeeded = await rest('PATCH', `/payments/${payment.id}`, { status: 'succeeded' })
    expect(succeeded.status).toBe(200)
    expect(await stored(issued.id)).toMatchObject({ status: 'paid' })

    const refund = await rest('POST', '/refunds', {
      amount: 1000,
      currency: 'EUR',
      payment: payment.id,
      providerId: `re_lock_${payment.id}`,
    })
    expect(refund.status).toBe(201)
    expect(figures(await stored(issued.id)).amount).toBe(amount)
  })
})

describe("lockTotals: 'paid'", () => {
  let payload: Payload
  let asUser: { overrideAccess: false; user: never }

  beforeAll(async () => {
    payload = await getPayload({ config: configWith('lock-paid', 'paid'), key: 'lock-paid' })
    instances.push(payload)
    const user = await payload.create({
      collection: 'users',
      data: { email: `admin-${process.pid}-${Date.now()}@example.com`, password: 'test-password', role: 'staff' } as never,
    })
    // With these options a Local API call is checked like a REST request of that user.
    asUser = { overrideAccess: false, user: { ...user, collection: 'users' } as never }
  })

  const update = (id: number | string, data: Record<string, unknown>) =>
    payload.update({ id, collection: 'invoices', data: data as never, ...asUser }) as unknown as Promise<Doc>

  test('an open invoice can still be changed; once paid it cannot, and it cannot be set back to open', async () => {
    const open = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc

    const changed = await update(open.id, { discountAmount: 300 })
    expect(changed.discountAmount).toBe(300)

    await update(open.id, { status: 'paid' })
    await expect(update(open.id, { discountAmount: 400 })).rejects.toMatchObject({ status: 400 })
    await expect(update(open.id, { status: 'open' })).rejects.toMatchObject({ status: 400 })
    await expect(update(open.id, { status: 'void' })).rejects.toMatchObject({ status: 400 })
    expect((await update(open.id, { notes: 'Receipt sent' })).notes).toBe('Receipt sent')

    const after = (await payload.findByID({ id: open.id, collection: 'invoices' })) as unknown as Doc
    expect(after).toMatchObject({ discountAmount: 300, status: 'paid' })
  })
})

describe('the lockTotals option', () => {
  test("covers the number where callers may otherwise type one (invoiceNumbers: 'timestamp')", async () => {
    const payload = await getPayload({ config: configWith('lock-timestamp', 'issued', 'timestamp'), key: 'lock-timestamp' })
    instances.push(payload)
    const user = await payload.create({
      collection: 'users',
      data: { email: `admin-${process.pid}-${Date.now()}@example.com`, password: 'test-password', role: 'staff' } as never,
    })
    const asUser = { overrideAccess: false as const, user: { ...user, collection: 'users' } as never }
    const draft = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'draft' } as never })) as unknown as Doc
    const issued = (await payload.create({ collection: 'invoices', data: { ...invoiceData, status: 'open' } as never })) as unknown as Doc

    const renamed = (await payload.update({ id: draft.id, collection: 'invoices', data: { number: 'A-1' } as never, ...asUser })) as unknown as Doc
    expect(renamed.number).toBe('A-1')
    await expect(
      payload.update({ id: issued.id, collection: 'invoices', data: { number: 'A-2' } as never, ...asUser }),
    ).rejects.toMatchObject({ message: expect.stringContaining('number cannot be changed'), status: 400 })
    expect(((await payload.findByID({ id: issued.id, collection: 'invoices' })) as unknown as Doc).number).toBe(issued.number)
  })

  test('is off unless set, and a value that is none of the three stops Payload at startup', async () => {
    const off = await getPayload({ config: configWith('lock-off', undefined), key: 'lock-off' })
    instances.push(off)
    const issued = (await off.create({ collection: 'invoices', data: { ...invoiceData, status: 'paid' } as never })) as unknown as Doc
    const user = await off.create({
      collection: 'users',
      data: { email: `admin-${process.pid}-${Date.now()}@example.com`, password: 'test-password', role: 'staff' } as never,
    })
    const changed = (await off.update({
      id: issued.id,
      collection: 'invoices',
      data: { discountAmount: 100 } as never,
      overrideAccess: false,
      user: { ...user, collection: 'users' } as never,
    })) as unknown as Doc
    expect(changed.discountAmount).toBe(100)

    expect(() => billingPlugin({ invoices: { lockTotals: 'always' as never } })({ collections: [] } as never)).toThrow(
      "invoices.lockTotals: expected 'issued', 'paid' or false",
    )
    // Named so the run shows which database it was.
    expect(['sqlite', 'postgres', 'mongodb']).toContain(testAdapterName())
  })
})
