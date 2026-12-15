import type { Payload } from 'payload'

import type { UpgradeStepDefinition } from '../../src/index'

import { billingUpgradeSteps } from '../../src/upgrade'
import { writeDocumentFields } from '../../src/utils/sequence'
import { usesMongoDB } from './databaseAdapter'

/**
 * What the spec files about upgrade steps share: documents as an earlier version of the plugin
 * left them, which the plugin's steps count, and steps that exist in a test only.
 */

export type Doc = { id: number | string } & Record<string, any>

export const sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
}

export const openInvoice = async (payload: Payload) =>
  (await payload.create({ collection: 'invoices', data: { ...base, status: 'open' } as never })) as unknown as Doc

/**
 * Stores one top-level field of a document past the hooks, the way an earlier version left
 * it. `relationship` says that the value is the id of another document, which MongoDB keeps as
 * an ObjectId.
 */
export const storeRaw = async (
  payload: Payload,
  collection: 'invoices' | 'payments',
  id: number | string,
  { column, field, relationship = false, value }: { column: string; field: string; relationship?: boolean; value: null | number | string },
) => {
  const db = payload.db as unknown as {
    collections: Record<string, { base: { Types: { ObjectId: new (id: string) => unknown } }; collection: { updateOne: (...args: unknown[]) => Promise<unknown> } }>
    drizzle: unknown
    execute: (args: { drizzle: unknown; raw: string }) => Promise<unknown>
  }
  if (usesMongoDB) {
    const model = db.collections[collection]
    const objectId = (text: unknown) => new model.base.Types.ObjectId(String(text))
    await model.collection.updateOne({ _id: objectId(id) }, { $set: { [field]: relationship && value !== null ? objectId(value) : value } })
    return
  }
  await db.execute({ drizzle: db.drizzle, raw: `UPDATE "${collection}" SET "${column}" = ${value === null ? 'NULL' : Number(value)} WHERE "id" = ${Number(id)}` })
}

/** An invoice with an empty `taxAmount`, which `repairUnreadableInvoiceFigures` counts. */
export const invoiceWithEmptyTax = async (payload: Payload) => {
  const invoice = await openInvoice(payload)
  await storeRaw(payload, 'invoices', invoice.id, { column: 'tax_amount', field: 'taxAmount', value: null })
  return invoice
}

let serial = 0

/** An invoice whose number has a space behind it, which `trimInvoiceNumbers` counts. */
export const invoiceWithPaddedNumber = async (payload: Payload) => {
  const invoice = await openInvoice(payload)
  await writeDocumentFields(payload, undefined, {
    id: invoice.id,
    collection: 'invoices',
    dates: { updatedAt: invoice.updatedAt },
    texts: { number: `PADDED-${process.pid}-${(serial += 1)} ` },
  })
  return invoice
}

/** An invoice that records a payment which points nowhere, which `linkRecordedPayments` counts. */
export const invoiceWithUnlinkedPayment = async (payload: Payload) => {
  const invoice = await openInvoice(payload)
  const payment = (await payload.create({
    collection: 'payments',
    data: { amount: invoice.amount, currency: 'EUR', provider: 'test', status: 'pending' } as never,
  })) as unknown as Doc
  await storeRaw(payload, 'invoices', invoice.id, { column: 'payment_id', field: 'payment', relationship: true, value: payment.id })
  return invoice
}

/** Registers steps for the length of `work` and takes them out again, whatever `work` does. */
export const withSteps = async (steps: UpgradeStepDefinition[], work: () => Promise<void>) => {
  billingUpgradeSteps.push(...steps)
  try {
    await work()
  } finally {
    for (const step of steps) {
      billingUpgradeSteps.splice(billingUpgradeSteps.indexOf(step), 1)
    }
  }
}

/** A step that exists in a test only. It changes nothing unless `parts` says otherwise. */
export const testStep = (id: string, parts: Partial<UpgradeStepDefinition> = {}): UpgradeStepDefinition => ({
  id,
  beforeServing: false,
  description: 'A step that exists in this test only.',
  run: () => Promise.resolve(0),
  safeWhileOldInstancesRun: true,
  sinceVersion: '99.0.0',
  ...parts,
})

/**
 * A step that takes `milliseconds` to change the five documents that need it, and counts how
 * often it ran and how many of its runs were under way at the same moment.
 */
export const slowStep = (id: string, milliseconds: number, parts: Partial<UpgradeStepDefinition> = {}) => {
  const state = { active: 0, left: 5, mostAtOnce: 0, runs: 0 }
  const step = testStep(id, {
    check: () => Promise.resolve({ pending: state.left }),
    run: async () => {
      state.runs += 1
      state.active += 1
      state.mostAtOnce = Math.max(state.mostAtOnce, state.active)
      const changed = state.left
      await sleep(milliseconds)
      state.left = 0
      state.active -= 1
      return changed
    },
    ...parts,
  })
  return { state, step }
}

/** Sets values of an object of times for the length of `work`, and puts the old ones back. */
export const withTimes = async <T extends Record<string, number>>(times: T, changed: Partial<T>, work: () => Promise<void>) => {
  const before = { ...times }
  Object.assign(times, changed)
  try {
    await work()
  } finally {
    Object.assign(times, before)
  }
}
