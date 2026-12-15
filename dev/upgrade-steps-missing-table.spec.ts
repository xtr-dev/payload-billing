// A host on Postgres or SQLite that installed a version with the record collection of the
// upgrade steps and has not run the migration that creates its table. Nothing of the plugin
// may fail over that: Payload starts, requests are served, the status is read from the data,
// and steps run from a migration file or a script, unrecorded. MongoDB has no such state: a
// collection exists as soon as it is written.
import type { Endpoint, Payload, PayloadRequest } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import type { UpgradeStepDefinition } from '../src/index'

import { getPluginLogger, getUpgradeStatus, repairUnreadableInvoiceFigures, runUpgradeSteps } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { billingUpgradeSteps, upgradeSteps, warnAboutPendingUpgradeSteps } from '../src/upgrade'
import { usesMongoDB, usesPostgres } from './helpers/databaseAdapter'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload

const execute = (raw: string) => {
  const db = payload.db as unknown as { drizzle: unknown; execute: (args: { drizzle: unknown; raw: string }) => Promise<{ rows?: unknown[] }> }
  return db.execute({ drizzle: db.drizzle, raw })
}

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'upgrade-steps-missing-table' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites(),
        providers: [testProvider({ enabled: true })],
        upgradeSteps: { access: ({ req }) => req.user?.role === 'staff' },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'upgrade-steps-missing-table' })
  if (!usesMongoDB) {
    // The database as the previous version left it: without the table. An old Payload gives
    // every collection a column in the table of its document locks, with a foreign key that
    // Postgres wants dropped along with the table.
    await execute(`DROP TABLE "billing_upgrade_steps"${usesPostgres ? ' CASCADE' : ''}`)
  }
})

afterAll(async () => {
  await payload.db.destroy?.()
})

const invoiceWithEmptyTax = async () => {
  const invoice = (await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
      items: [{ description: 'Design work', quantity: 1, unitAmount: 5000 }],
      status: 'open',
    } as never,
  })) as unknown as Doc
  await execute(`UPDATE "invoices" SET "tax_amount" = NULL WHERE "id" = ${Number(invoice.id)}`)
  return invoice
}

const logged = async (level: 'debug' | 'warn', work: () => Promise<unknown>): Promise<string[]> => {
  const spy = vi.spyOn(getPluginLogger(payload) as Record<string, (message: string) => void>, level).mockImplementation(() => undefined)
  try {
    await work()
    return spy.mock.calls.map((call) => String(call[0]))
  } finally {
    spy.mockRestore()
  }
}

describe.skipIf(usesMongoDB)('the table of the record collection does not exist yet', () => {
  test('the status still comes from the data, and says plainly that runs cannot be recorded', async () => {
    await invoiceWithEmptyTax()

    const status = await getUpgradeStatus(payload)

    expect(status.recordStore.available).toBe(false)
    expect(status.recordStore.message).toContain('"billing-upgrade-steps" collection')
    expect(status.recordStore.message).toContain('payload migrate:create')
    expect(status.pendingSteps).toEqual(['repair-unreadable-invoice-figures'])
    expect(status.steps.find((step) => step.id === 'repair-unreadable-invoice-figures')).toMatchObject({
      lastRun: null,
      pending: 1,
      running: false,
      state: 'pending',
    })
    expect(status.steps.find((step) => step.id === 'trim-invoice-numbers')).toMatchObject({ pending: 0, state: 'not-needed' })
  })

  test('a start logs the missing table and the pending step, and does not fail', async () => {
    await expect(warnAboutPendingUpgradeSteps(payload)).resolves.toBeUndefined()
    // The start itself, as Payload runs it: the plugin's whole onInit.
    const lines = await logged('warn', async () => {
      await expect(payload.config.onInit(payload)).resolves.toBeUndefined()
    })

    expect(lines.filter((line) => line.includes('"billing-upgrade-steps" collection'))).toHaveLength(1)
    expect(lines.filter((line) => line.includes('repairUnreadableInvoiceFigures.run(payload)'))).toHaveLength(1)
  })

  test('requests are served: documents of the billing collections are created, read and updated', async () => {
    const invoice = await invoiceWithEmptyTax()

    const updated = (await payload.update({ id: invoice.id, collection: 'invoices', data: { notes: 'still works' } as never })) as unknown as Doc

    expect(updated).toMatchObject({ notes: 'still works', taxAmount: 0 })
    expect((await payload.find({ collection: 'invoices', limit: 1 })).totalDocs).toBeGreaterThan(0)
  })

  test('a step runs from its own function and from runUpgradeSteps, without a record, and says so in the log', async () => {
    await runUpgradeSteps(payload)
    await invoiceWithEmptyTax()
    const lines = await logged('warn', async () => {
      expect(await repairUnreadableInvoiceFigures.run(payload)).toBe(1)
    })
    expect(lines.join('\n')).toContain('runs without a lock and its run is not recorded')

    await invoiceWithEmptyTax()
    await invoiceWithEmptyTax()
    const results = await runUpgradeSteps(payload, { trigger: 'migration' })

    expect(results.find((result) => result.id === 'repair-unreadable-invoice-figures')).toEqual({
      id: 'repair-unreadable-invoice-figures',
      count: 2,
      outcome: 'ran',
      recorded: false,
    })
    expect((await getUpgradeStatus(payload)).pendingSteps).toEqual([])
  })

  test('a caller that needs the lock is refused, with the reason', async () => {
    const step = billingUpgradeSteps.find((candidate) => candidate.id === 'repair-unreadable-invoice-figures')!

    await expect(upgradeSteps.runStep(payload, step, { ifBusy: 'skip', needsLock: true })).rejects.toThrow(/"billing-upgrade-steps" collection .* cannot be read/)
  })

  test('the run endpoint answers 503 with the reason, and the status endpoint still answers', async () => {
    await invoiceWithEmptyTax()
    // The handlers are called as Payload calls them, without its request handler in between:
    // that handler starts a Payload instance of its own, which in a test pushes the schema
    // and so creates the very table this file is about.
    const endpoint = (method: string, path: string) =>
      (payload.config.endpoints as Endpoint[]).find((candidate) => candidate.method === method && candidate.path === path)!.handler
    const asStaff = (body?: unknown) =>
      ({ json: () => Promise.resolve(body), payload, user: { id: 1, collection: 'users', role: 'staff' } }) as unknown as PayloadRequest

    const run = await endpoint('post', '/payload-billing/upgrade-steps/run')(asStaff({ ids: ['repair-unreadable-invoice-figures'] }))
    expect(run.status).toBe(503)
    expect(((await run.json()) as { errors: { message: string }[] }).errors[0].message).toContain('payload migrate:create')
    expect(await repairUnreadableInvoiceFigures.check(payload)).toBe(1)

    const status = await endpoint('get', '/payload-billing/upgrade-steps')(asStaff())
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ pendingSteps: ['repair-unreadable-invoice-figures'], recordStore: { available: false } })
    await runUpgradeSteps(payload)
  })

  test('automatic running runs nothing without the lock, and says so', async () => {
    await invoiceWithEmptyTax()

    const lines = await logged('warn', () => upgradeSteps.autoRun(payload))

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('were not run automatically')
    expect(await repairUnreadableInvoiceFigures.check(payload)).toBe(1)
    await runUpgradeSteps(payload)
  })

  test('a step whose need cannot be seen in the data is reported as unknown, not as pending and not as done', async () => {
    const withoutCheck: UpgradeStepDefinition = {
      id: 'test-without-check',
      beforeServing: false,
      description: 'A step that exists in this test only.',
      run: () => Promise.resolve(0),
      safeWhileOldInstancesRun: true,
      sinceVersion: '99.0.0',
    }
    billingUpgradeSteps.push(withoutCheck)
    try {
      const status = await getUpgradeStatus(payload)
      expect(status.steps.find((step) => step.id === withoutCheck.id)).toMatchObject({ pending: null, state: 'unknown' })
      expect(status.steps.find((step) => step.id === withoutCheck.id)?.reason).toContain('payload migrate:create')
      expect(status.pendingSteps).toEqual([])
      await expect(upgradeSteps.noteFreshInstall(payload)).resolves.toBeUndefined()
    } finally {
      billingUpgradeSteps.splice(billingUpgradeSteps.indexOf(withoutCheck), 1)
    }
  })
})
