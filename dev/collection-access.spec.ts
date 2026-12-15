// Default access of the billing collections and the per-collection `access` option. Read is for
// users of the admin collection; create, update and delete are for nobody until the host passes
// an access function for the operation. The first blocks drive the access functions directly;
// the last runs an exploit (a customer PATCHing their own payment to `succeeded`) against a real
// Payload instance with overrideAccess: false, which is how REST and the admin panel call it.
// That instance is the demo app, a host that lets its staff write.
//
// dev/api-writes-default.spec.ts proves the default through REST, GraphQL and the Local API on a
// host that sets no access, and dev/api-writes-one-override.spec.ts does so for single overrides.
import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { createInvoicesCollection } from '../src/collections/invoices'
import { createPaymentsCollection } from '../src/collections/payments'
import { createRefundsCollection } from '../src/collections/refunds'
import { isAdminCollectionUser } from '../src/index'

const OPERATIONS = ['create', 'read', 'update', 'delete'] as const
const WRITES = ['create', 'update', 'delete'] as const
const FACTORIES = {
  invoices: createInvoicesCollection,
  payments: createPaymentsCollection,
  refunds: createRefundsCollection,
}

const reqFor = (user: unknown, adminUser = 'users') =>
  ({ payload: { config: { admin: { user: adminUser } } }, user }) as any

const run = (access: any, user: unknown, adminUser?: string) =>
  access({ req: reqFor(user, adminUser) })

describe('default access', () => {
  for (const [name, create] of Object.entries(FACTORIES)) {
    describe(name, () => {
      const access = create({}).access!

      test('read: a user of the admin collection is allowed', () => {
        expect(run(access.read, { collection: 'users', id: 1 })).toBe(true)
      })

      test.each(WRITES)('%s: a user of the admin collection is refused', (op) => {
        expect(run(access[op], { collection: 'users', id: 1 })).toBe(false)
      })

      test.each(WRITES)('%s: a user of the admin collection with a role is refused too, the plugin reads no role', (op) => {
        expect(run(access[op], { collection: 'users', id: 1, role: 'admin', roles: ['admin'] })).toBe(false)
      })

      test.each(OPERATIONS)('%s: a customer from another auth collection is denied', (op) => {
        expect(run(access[op], { collection: 'customers', id: 1 })).toBe(false)
      })

      test.each(OPERATIONS)('%s: no user is denied', (op) => {
        expect(run(access[op], null)).toBe(false)
        expect(run(access[op], undefined)).toBe(false)
      })
    })
  }

  test('read follows the collection configured as admin.user', () => {
    expect(run(isAdminCollectionUser, { collection: 'staff' }, 'staff')).toBe(true)
    expect(run(isAdminCollectionUser, { collection: 'users' }, 'staff')).toBe(false)
  })
})

describe('the access option', () => {
  const staff = { collection: 'users', id: 1 }
  const customer = { collection: 'customers', id: 2 }

  test('works without a slug, keeping the default slug', () => {
    const payments = createPaymentsCollection({
      collections: { payments: { access: { read: () => true } } },
    })
    expect(payments.slug).toBe('payments')
  })

  test('replaces only the operation it names', () => {
    const payments = createPaymentsCollection({
      collections: { payments: { access: { read: ({ req }: any) => !!req.user } } },
    })
    const access = payments.access!
    // read now allows any signed-in user, the writes are still for nobody
    expect(run(access.read, customer)).toBe(true)
    for (const op of WRITES) {
      expect(run(access[op], customer)).toBe(false)
      expect(run(access[op], staff)).toBe(false)
    }
  })

  for (const name of Object.keys(FACTORIES) as (keyof typeof FACTORIES)[]) {
    test.each(WRITES)(`${name}: an override of %s opens that operation and neither of the other two`, (opened) => {
      const access = FACTORIES[name]({ collections: { [name]: { access: { [opened]: isAdminCollectionUser } } } }).access!
      for (const op of WRITES) {
        expect(run(access[op], staff)).toBe(op === opened)
        expect(run(access[op], customer)).toBe(false)
      }
      expect(run(access.read, staff)).toBe(true)
    })

    test(`${name}: an override on another collection opens nothing here`, () => {
      const other = name === 'payments' ? 'invoices' : 'payments'
      const writes = { create: isAdminCollectionUser, delete: isAdminCollectionUser, update: isAdminCollectionUser }
      const access = FACTORIES[name]({ collections: { [other]: { access: writes } } }).access!
      for (const op of WRITES) {
        expect(run(access[op], staff)).toBe(false)
      }
    })
  }

  test('isAdminCollectionUser on all three writes is the default of 0.16.0', () => {
    const writes = { create: isAdminCollectionUser, delete: isAdminCollectionUser, update: isAdminCollectionUser }
    for (const [name, create] of Object.entries(FACTORIES)) {
      const access = create({ collections: { [name]: { access: writes } } }).access!
      for (const op of OPERATIONS) {
        expect(run(access[op], staff)).toBe(true)
        expect(run(access[op], customer)).toBe(false)
        expect(run(access[op], null)).toBe(false)
      }
    }
  })

  test('an explicit undefined override keeps the default instead of reopening the operation', () => {
    // Payload treats a missing access function as "any signed-in user", so letting undefined
    // overwrite the default (for example from `update: cond ? isStaff : undefined`) would open it
    const payments = createPaymentsCollection({
      collections: { payments: { access: { read: undefined, update: undefined } } },
    })
    expect(payments.access!.read).toBeTypeOf('function')
    expect(payments.access!.update).toBeTypeOf('function')
    expect(run(payments.access!.read, customer)).toBe(false)
    expect(run(payments.access!.update, customer)).toBe(false)
    expect(run(payments.access!.update, staff)).toBe(false)
    expect(run(payments.access!.read, staff)).toBe(true)
  })

  test('can deny an operation for everyone', () => {
    const refunds = createRefundsCollection({
      collections: { refunds: { access: { read: () => false } } },
    })
    expect(run(refunds.access!.read, staff)).toBe(false)
  })

  test('combines with a renamed slug', () => {
    const invoices = createInvoicesCollection({
      collections: { invoices: { access: { read: () => true }, slug: 'bills' } },
    })
    expect(invoices.slug).toBe('bills')
    expect(run(invoices.access!.read, null)).toBe(true)
  })

  test('extend still has the last word', () => {
    const payments = createPaymentsCollection({
      collections: {
        payments: {
          access: { read: () => true },
          extend: (c) => ({ ...c, access: { ...c.access, read: () => false } }),
        },
      },
    })
    expect(run(payments.access!.read, staff)).toBe(false)
  })

  test('string form keeps the default access and the given slug', () => {
    const payments = createPaymentsCollection({ collections: { payments: 'transactions' } })
    expect(payments.slug).toBe('transactions')
    expect(run(payments.access!.update, customer)).toBe(false)
    expect(run(payments.access!.update, staff)).toBe(false)
    expect(run(payments.access!.read, staff)).toBe(true)
  })
})

describe('readVersions, for a host that turns on versions', () => {
  const staff = { collection: 'users', id: 1 }
  const customer = { collection: 'customers', id: 2 }

  for (const [name, create] of Object.entries(FACTORIES)) {
    test(`${name}: by default the versions are for whoever reads the documents by default`, async () => {
      const access = create({}).access!
      expect(access.readVersions).toBeTypeOf('function')
      expect(await run(access.readVersions, staff)).toBe(true)
      expect(await run(access.readVersions, customer)).toBe(false)
      expect(await run(access.readVersions, null)).toBe(false)
    })

    test(`${name}: a read of the host's own decides the versions too`, async () => {
      const access = create({ collections: { [name]: { access: { read: ({ req }: any) => req.user?.collection === 'customers' } } } }).access!
      expect(await run(access.readVersions, customer)).toBe(true)
      expect(await run(access.readVersions, staff)).toBe(false)
    })
  }

  test('a query from read is rewritten for the shape of a version', async () => {
    const read = ({ req }: any): any =>
      req.user.id === 1
        ? true
        : { or: [{ customer: { equals: req.user.id } }, { and: [{ id: { in: [7, 8] } }, { 'invoice.customer': { equals: req.user.id } }] }] }
    const access = createInvoicesCollection({ collections: { invoices: { access: { read } } } }).access!

    expect(await run(access.readVersions, staff)).toBe(true)
    expect(await run(access.readVersions, { collection: 'users', id: 5 })).toEqual({
      or: [
        { 'version.customer': { equals: 5 } },
        { and: [{ parent: { in: [7, 8] } }, { 'version.invoice.customer': { equals: 5 } }] },
      ],
    })
    // What read returned is not changed: Payload may use the same object for the documents.
    expect(await run(access.read, { collection: 'users', id: 5 })).toHaveProperty('or.0.customer')
  })

  test('a read that answers with a promise is awaited', async () => {
    const access = createPaymentsCollection({
      collections: { payments: { access: { read: async ({ req }: any) => (req.user ? { 'invoice.customer': { equals: req.user.id } } : false) } } },
    }).access!
    expect(await run(access.readVersions, customer)).toEqual({ 'version.invoice.customer': { equals: 2 } })
    expect(await run(access.readVersions, null)).toBe(false)
  })

  test("a readVersions of the host's own is used as it is, and an explicit undefined keeps the default", async () => {
    const own = () => true
    const refunds = createRefundsCollection({ collections: { refunds: { access: { read: () => false, readVersions: own } } } })
    expect(refunds.access!.readVersions).toBe(own)

    const kept = createRefundsCollection({ collections: { refunds: { access: { readVersions: undefined } } } }).access!
    expect(await run(kept.readVersions, staff)).toBe(true)
    expect(await run(kept.readVersions, customer)).toBe(false)
  })
})

describe('the exploit from the issue, against a real Payload instance whose host lets staff write', () => {
  let payload: Payload
  const customer = { id: 99, collection: 'customers' } as any
  const staff = { id: 1, collection: 'users', role: 'staff' } as any
  // Signed up in the admin collection, where the host of this instance tells people apart by role
  const registered = { id: 98, collection: 'users', role: 'customer' } as any

  beforeAll(async () => {
    payload = await getPayload({ config })
  })

  afterAll(async () => {
    await payload.db.destroy?.()
    await rm(`${vitestSqlitePath()}`, { force: true })
    await rm(`${vitestSqlitePath()}-wal`, { force: true })
    await rm(`${vitestSqlitePath()}-shm`, { force: true })
  })

  const makePayment = async () =>
    (await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test' } as any,
    })) as any

  test('a customer cannot mark their own payment as succeeded', async () => {
    const payment = await makePayment()
    await expect(
      payload.update({
        collection: 'payments',
        data: { status: 'succeeded' } as any,
        id: payment.id,
        overrideAccess: false,
        user: customer,
      }),
    ).rejects.toThrow(/not allowed/i)
    const after = (await payload.findByID({ collection: 'payments', id: payment.id })) as any
    expect(after.status).toBe('pending')
  })

  test('a customer cannot read, create or delete payments, invoices or refunds', async () => {
    const payment = await makePayment()
    const denied = (p: Promise<unknown>) => expect(p).rejects.toThrow(/not allowed/i)
    await denied(payload.find({ collection: 'payments', overrideAccess: false, user: customer }))
    await denied(payload.find({ collection: 'invoices', overrideAccess: false, user: customer }))
    await denied(payload.find({ collection: 'refunds', overrideAccess: false, user: customer }))
    await denied(
      payload.create({
        collection: 'refunds',
        data: { amount: 100, currency: 'EUR', payment: payment.id } as any,
        overrideAccess: false,
        user: customer,
      }),
    )
    await denied(
      payload.delete({ collection: 'payments', id: payment.id, overrideAccess: false, user: customer }),
    )
  })

  test('a customer who signed up in the admin collection cannot write either, and reads by the default', async () => {
    const payment = await makePayment()
    const denied = (p: Promise<unknown>) => expect(p).rejects.toThrow(/not allowed/i)
    await denied(
      payload.update({ collection: 'payments', data: { status: 'succeeded' } as any, id: payment.id, overrideAccess: false, user: registered }),
    )
    await denied(
      payload.create({ collection: 'payments', data: { amount: 1000, currency: 'EUR', provider: 'test' } as any, overrideAccess: false, user: registered }),
    )
    await denied(payload.delete({ collection: 'payments', id: payment.id, overrideAccess: false, user: registered }))
    expect(((await payload.findByID({ collection: 'payments', id: payment.id })) as any).status).toBe('pending')
    // The demo sets no `read`, so the default applies: every user of the admin collection reads.
    const found = await payload.find({ collection: 'payments', overrideAccess: false, user: registered })
    expect(found.totalDocs).toBeGreaterThan(0)
  })

  test('staff, whom the host allows, still can', async () => {
    const payment = await makePayment()
    const found = await payload.find({ collection: 'payments', overrideAccess: false, user: staff })
    expect(found.totalDocs).toBeGreaterThan(0)
    const updated = (await payload.update({
      collection: 'payments',
      data: { status: 'succeeded' } as any,
      id: payment.id,
      overrideAccess: false,
      user: staff,
    })) as any
    expect(updated.status).toBe('succeeded')
  })

  test('the plugin itself still works, since it bypasses access', async () => {
    // refundPayment uses the Local API without a user, so access does not apply to it
    const { refundPayment } = await import('../src/index')
    const payment = await makePayment()
    await payload.update({ collection: 'payments', data: { status: 'succeeded' } as any, id: payment.id })
    const refund = await refundPayment(payload, { paymentId: payment.id })
    expect(refund.status).toBe('succeeded')
  })
})
