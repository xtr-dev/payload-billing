// Upgrade steps as a whole: the registry every step is listed in, the status that is read
// from the data and joined with the record collection, the record a run leaves, and the lock
// that keeps two runs of one step apart. What each of the plugin's own steps changes is
// tested where its subject is (legacy-unreadable-figures, legacy-padded-number,
// one-payment-one-invoice, remove-stored-payment-refunds).
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import * as packageExports from '../src/index'
import { getPluginLogger, getUpgradeStatus, removeStoredPaymentRefunds, repairUnreadableInvoiceFigures, runUpgradeSteps } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { billingUpgradeSteps, upgradeSteps, warnAboutPendingUpgradeSteps } from '../src/upgrade'
import { takeStepLock, upgradeStepLockTimes } from '../src/upgradeSteps/lock'
import { writeDocumentFields } from '../src/utils/sequence'
import { PACKAGE_VERSION } from '../src/version'
import type { Doc } from './helpers/upgradeStepFixtures'

import * as fixtures from './helpers/upgradeStepFixtures'
import { sleep, slowStep, testStep, withSteps, withTimes } from './helpers/upgradeStepFixtures'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const RECORDS = 'billing-upgrade-steps'

let payload: Payload

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'upgrade-steps' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'upgrade-steps' })
})

afterAll(async () => {
  await payload.db.destroy?.()
})

const invoiceWithEmptyTax = () => fixtures.invoiceWithEmptyTax(payload)
const invoiceWithPaddedNumber = () => fixtures.invoiceWithPaddedNumber(payload)
const invoiceWithUnlinkedPayment = () => fixtures.invoiceWithUnlinkedPayment(payload)
const openInvoice = () => fixtures.openInvoice(payload)
const storeRaw = (...args: Parameters<typeof fixtures.storeRaw> extends [Payload, ...infer Rest] ? Rest : never) => fixtures.storeRaw(payload, ...args)

const stepOf = async (id: string) => {
  const step = (await getUpgradeStatus(payload)).steps.find((candidate) => candidate.id === id)
  expect(step, `step ${id} is not in the status`).toBeDefined()
  return step!
}

const recordOf = async (id: string) =>
  (await payload.find({ collection: RECORDS as never, depth: 0, limit: 1, pagination: false, where: { step: { equals: id } } })).docs[0] as unknown as
    | Doc
    | undefined

const forgetRuns = async () => {
  await payload.delete({ collection: RECORDS as never, where: { step: { exists: true } } })
}

/** Every stored invoice and payment, to compare before and after a run that must change nothing. */
const snapshot = async () =>
  JSON.parse(
    JSON.stringify({
      invoices: (await payload.find({ collection: 'invoices', depth: 0, limit: 1000, pagination: false, sort: 'createdAt' })).docs,
      payments: (await payload.find({ collection: 'payments', depth: 0, limit: 1000, pagination: false, sort: 'createdAt' })).docs,
    }),
  ) as unknown

const warnings = async (work: () => Promise<unknown>): Promise<string[]> => {
  const warn = vi.spyOn(getPluginLogger(payload) as { warn: (message: string) => void }, 'warn').mockImplementation(() => undefined)
  try {
    await work()
    return warn.mock.calls.map((call) => String(call[0]))
  } finally {
    warn.mockRestore()
  }
}

// First in the file: these tests need a database without any payment, invoice or refund.
describe('a step whose need cannot be seen in the data', () => {
  test('is not needed on a new installation, stays that way once there are documents, and is pending where documents came first', async () => {
    let earlierRuns = 0
    let laterRuns = 0
    const earlier = testStep('test-without-check', { run: () => Promise.resolve((earlierRuns += 1)) })
    const later = testStep('test-without-check-later', { run: () => Promise.resolve((laterRuns += 1) * 7) })

    await withSteps([earlier], async () => {
      // Nothing recorded and no documents: nothing the step could have to change.
      expect(await stepOf(earlier.id)).toMatchObject({ lastRun: null, pending: null, state: 'not-needed' })
      expect((await getUpgradeStatus(payload)).pendingSteps).toEqual([])
      expect(await warnings(() => warnAboutPendingUpgradeSteps(payload))).toEqual([])

      // What a start does: it notes that this installation never needed the step.
      await upgradeSteps.noteFreshInstall(payload)
      expect(await recordOf(earlier.id)).toMatchObject({ lastRunBy: 'fresh-install', lastRunCount: 0, lastRunVersion: PACKAGE_VERSION })

      await openInvoice()
      expect(await stepOf(earlier.id)).toMatchObject({ pending: null, state: 'not-needed' })
      // A run of every step leaves it out: the record says there is nothing to do.
      expect((await runUpgradeSteps(payload)).find((result) => result.id === earlier.id)).toMatchObject({ count: 0, outcome: 'skipped' })
      expect(earlierRuns).toBe(0)

      // A step that a later version adds has no note, and the database has documents by now.
      await withSteps([later], async () => {
        await upgradeSteps.noteFreshInstall(payload)
        expect(await stepOf(later.id)).toMatchObject({ lastRun: null, pending: null, state: 'pending' })
        expect((await getUpgradeStatus(payload)).pendingSteps).toEqual([later.id])
        const lines = await warnings(() => warnAboutPendingUpgradeSteps(payload))
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('has not run on this database')
        expect(lines[0]).toContain(`runUpgradeSteps(payload, { ids: ['${later.id}'] })`)

        expect(await runUpgradeSteps(payload, { ids: [later.id], trigger: 'script' })).toEqual([{ id: later.id, count: 7, outcome: 'ran', recorded: true }])
        expect(await stepOf(later.id)).toMatchObject({ lastRun: { by: 'script', count: 7, version: PACKAGE_VERSION }, state: 'done' })
        expect(await warnings(() => warnAboutPendingUpgradeSteps(payload))).toEqual([])

        // Recorded as done: a run of every step does not run it a second time.
        expect((await runUpgradeSteps(payload)).find((result) => result.id === later.id)).toMatchObject({ outcome: 'skipped' })
        expect(laterRuns).toBe(1)
        // Asked for by name, it runs again.
        expect(await runUpgradeSteps(payload, { ids: [later.id] })).toMatchObject([{ count: 14, outcome: 'ran' }])
      })
    })
  })
})

describe('the registry', () => {
  test('every step has an id of its own, a version, a description and the two answers about a deploy', () => {
    const ids = billingUpgradeSteps.map((step) => step.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(['remove-stored-payment-refunds', 'repair-unreadable-invoice-figures', 'trim-invoice-numbers', 'link-recorded-payments'])
    for (const step of billingUpgradeSteps) {
      expect(step.id).toMatch(/^[a-z][a-z0-9-]+$/)
      expect(step.sinceVersion).toMatch(/^\d+\.\d+\.\d+$/)
      expect(step.description.length).toBeGreaterThan(20)
      expect(typeof step.safeWhileOldInstancesRun).toBe('boolean')
      expect(typeof step.beforeServing).toBe('boolean')
      expect(typeof step.run).toBe('function')
    }
  })

  test('every upgrade step the package exports is in the registry, and running it by its own function is recorded', async () => {
    const exportedSteps = Object.entries(packageExports).filter(
      ([, value]) => typeof value === 'object' && value !== null && 'run' in value && 'check' in value && 'id' in value,
    ) as [string, { id: string; run: (payload: Payload) => Promise<number> }][]
    expect(exportedSteps.map(([name]) => name).sort()).toEqual(['linkRecordedPayments', 'repairUnreadableInvoiceFigures', 'trimInvoiceNumbers'])
    const registered = billingUpgradeSteps.map((step) => step.id)
    const legacy = [...exportedSteps.map(([, step]) => ({ id: step.id, run: step.run })), { id: 'remove-stored-payment-refunds', run: removeStoredPaymentRefunds }]
    expect(legacy.map((step) => step.id).sort()).toEqual([...registered].sort())

    await forgetRuns()
    for (const step of legacy) {
      expect(typeof (await step.run(payload))).toBe('number')
      expect(await recordOf(step.id), `${step.id} left no record`).toMatchObject({ lastRunBy: 'function', lastRunVersion: PACKAGE_VERSION, runs: 1 })
    }
  })

  test('every step is safe to run twice: the second run changes nothing and returns 0', async () => {
    await runUpgradeSteps(payload)
    await invoiceWithEmptyTax()
    await invoiceWithPaddedNumber()
    await invoiceWithUnlinkedPayment()
    expect((await getUpgradeStatus(payload)).pendingSteps).toEqual(['repair-unreadable-invoice-figures', 'trim-invoice-numbers', 'link-recorded-payments'])

    const first = await runUpgradeSteps(payload)
    expect(first).toEqual([
      { id: 'remove-stored-payment-refunds', count: 0, outcome: 'ran', recorded: true },
      { id: 'repair-unreadable-invoice-figures', count: 1, outcome: 'ran', recorded: true },
      { id: 'trim-invoice-numbers', count: 1, outcome: 'ran', recorded: true },
      { id: 'link-recorded-payments', count: 1, outcome: 'ran', recorded: true },
    ])
    const afterFirst = await snapshot()
    const status = await getUpgradeStatus(payload)
    expect(status.pendingSteps).toEqual([])
    expect(status.steps.map((step) => [step.id, step.state, step.pending])).toEqual(billingUpgradeSteps.map((step) => [step.id, 'done', 0]))

    const second = await runUpgradeSteps(payload)
    expect(second.map((result) => [result.count, result.outcome])).toEqual(billingUpgradeSteps.map(() => [0, 'ran']))
    expect(await snapshot()).toEqual(afterFirst)
  })

  test('a step that is not in the registry is refused by name', async () => {
    await expect(runUpgradeSteps(payload, { ids: ['trim-invoice-numbers', 'no-such-step'] })).rejects.toThrow(/Unknown upgrade step\(s\) "no-such-step"/)
  })
})

describe('the status', () => {
  test('comes from the data: pending without any record, and pending again when the data needs a step that was recorded as run', async () => {
    await runUpgradeSteps(payload)
    await forgetRuns()
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ lastRun: null, pending: 0, runs: 0, state: 'not-needed' })

    // A database from before the upgrade, with no record of anything.
    await invoiceWithEmptyTax()
    await invoiceWithEmptyTax()
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ lastRun: null, pending: 2, state: 'pending', unchangeable: 0 })

    await runUpgradeSteps(payload, { ids: ['repair-unreadable-invoice-figures'], trigger: 'migration' })
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ lastRun: { by: 'migration', count: 2 }, pending: 0, runs: 1, state: 'done' })

    // A backup from before the step is restored over the data; the record still says it ran.
    await invoiceWithEmptyTax()
    const restored = await stepOf('repair-unreadable-invoice-figures')
    expect(restored).toMatchObject({ lastRun: { by: 'migration', count: 2 }, pending: 1, state: 'pending' })
    expect((await getUpgradeStatus(payload)).pendingSteps).toEqual(['repair-unreadable-invoice-figures'])

    // Repaired by hand, past the functions of the plugin: nothing is pending, and no new run is recorded.
    const { docs } = await payload.find({ collection: 'invoices', depth: 0, limit: 1000, pagination: false })
    for (const invoice of docs as unknown as Doc[]) {
      if (invoice.taxAmount === null || invoice.taxAmount === undefined) {
        await storeRaw('invoices', invoice.id, { column: 'tax_amount', field: 'taxAmount', value: 0 })
      }
    }
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ pending: 0, runs: 1, state: 'done' })
  })

  test('says how many documents a step cannot change, and what to do about them', async () => {
    await runUpgradeSteps(payload)
    const holder = await openInvoice()
    const padded = await openInvoice()
    await writeDocumentFields(payload, undefined, {
      id: padded.id,
      collection: 'invoices',
      dates: { updatedAt: padded.updatedAt },
      texts: { number: `${String(holder.number)} ` },
    })
    try {
      expect(await stepOf('trim-invoice-numbers')).toMatchObject({ pending: 1, state: 'needs-attention', unchangeable: 1 })
      expect((await stepOf('trim-invoice-numbers')).decide).toContain('give one of the two another number')
      // Running it would change nothing, so it is not among the steps to run.
      expect((await getUpgradeStatus(payload)).pendingSteps).toEqual([])

      await invoiceWithPaddedNumber()
      expect(await stepOf('trim-invoice-numbers')).toMatchObject({ pending: 2, state: 'pending', unchangeable: 1 })
    } finally {
      await payload.delete({ id: padded.id, collection: 'invoices' })
      await runUpgradeSteps(payload)
    }
  })

  test('names the version of the package, and every step with what a person needs to know about it', async () => {
    const status = await getUpgradeStatus(payload)
    expect(status.version).toBe(PACKAGE_VERSION)
    expect(status.recordStore).toEqual({ available: true, collection: 'billing-upgrade-steps', message: null })
    expect(status.steps.map((step) => step.id)).toEqual(billingUpgradeSteps.map((step) => step.id))
    expect(status.steps.find((step) => step.id === 'trim-invoice-numbers')).toMatchObject({
      beforeServing: true,
      running: false,
      safeWhileOldInstancesRun: true,
      sinceVersion: '0.17.0',
    })
    expect(status.steps.find((step) => step.id === 'remove-stored-payment-refunds')).toMatchObject({ beforeServing: false, sinceVersion: '0.8.0' })
  })
})

describe('the record of a run', () => {
  test('says when, by which version, how many documents and what started it, for each way to start a run', async () => {
    await forgetRuns()
    const id = 'repair-unreadable-invoice-figures'

    await invoiceWithEmptyTax()
    const before = Date.now()
    expect(await repairUnreadableInvoiceFigures.run(payload)).toBe(1)
    const byFunction = (await stepOf(id)).lastRun!
    expect(byFunction).toMatchObject({ by: 'function', count: 1, user: null, version: PACKAGE_VERSION })
    expect(new Date(byFunction.at).getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(new Date(byFunction.at).getTime()).toBeLessThanOrEqual(Date.now() + 1000)

    await invoiceWithEmptyTax()
    await invoiceWithEmptyTax()
    expect(await runUpgradeSteps(payload, { ids: [id], trigger: 'migration' })).toEqual([{ id, count: 2, outcome: 'ran', recorded: true }])
    expect(await stepOf(id)).toMatchObject({ lastRun: { by: 'migration', count: 2 }, runs: 2 })

    await runUpgradeSteps(payload, { ids: [id], trigger: 'script' })
    expect(await stepOf(id)).toMatchObject({ lastRun: { by: 'script', count: 0 }, runs: 3 })

    await runUpgradeSteps(payload, { ids: [id] })
    expect(await stepOf(id)).toMatchObject({ lastRun: { by: 'function', count: 0 }, runs: 4 })
  })

  test('keeps the message of a run that failed until a run succeeds, and the failed run leaves no lock behind', async () => {
    let fail = true
    const failing = testStep('test-failing', {
      check: () => Promise.resolve({ pending: fail ? 3 : 0 }),
      run: () => {
        if (fail) {
          return Promise.reject(new Error('the database went away'))
        }
        return Promise.resolve(3)
      },
    })
    await withSteps([failing], async () => {
      await expect(runUpgradeSteps(payload, { ids: [failing.id] })).rejects.toThrow('the database went away')
      expect(await stepOf(failing.id)).toMatchObject({
        lastError: { message: 'the database went away' },
        lastRun: null,
        pending: 3,
        running: false,
        runs: 0,
        state: 'pending',
      })

      fail = false
      expect(await upgradeSteps.runStep(payload, failing, { ifBusy: 'skip' })).toMatchObject({ count: 3, outcome: 'ran', recorded: true })
      expect(await stepOf(failing.id)).toMatchObject({ lastError: null, lastRun: { count: 3 }, runs: 1, state: 'done' })
    })
  })

  test('the collection is hidden and closed to the API', async () => {
    const collection = payload.collections[RECORDS as keyof typeof payload.collections].config
    expect(collection.admin.hidden).toBe(true)
    const user = (await payload.find({ collection: 'users', limit: 1 })).docs[0] ??
      (await payload.create({ collection: 'users', data: { email: 'staff-records@example.com', password: 'test-password', role: 'staff' } as never }))
    const asUser = { overrideAccess: false, user: { ...user, collection: 'users' } } as const
    await expect(payload.find({ collection: RECORDS as never, ...asUser })).rejects.toMatchObject({ status: 403 })
    await expect(payload.create({ collection: RECORDS as never, data: { step: 'made-up' } as never, ...asUser })).rejects.toMatchObject({ status: 403 })
    const record = (await recordOf('repair-unreadable-invoice-figures'))!
    await expect(payload.update({ id: record.id, collection: RECORDS as never, data: { runs: 0 } as never, ...asUser })).rejects.toMatchObject({ status: 403 })
    await expect(payload.delete({ id: record.id, collection: RECORDS as never, ...asUser })).rejects.toMatchObject({ status: 403 })
  })
})

describe('the lock of a step', () => {
  const withLockTimes = (times: Partial<typeof upgradeStepLockTimes>, work: () => Promise<void>) => withTimes(upgradeStepLockTimes, times, work)

  test('two runs at the same moment: one changes the documents, the other waits and finds nothing left', async () => {
    const { state, step } = slowStep('test-slow-wait', 400)
    await withSteps([step], () =>
      withLockTimes({ pollMs: 50 }, async () => {
        const [first, second] = await Promise.all([runUpgradeSteps(payload, { ids: [step.id] }), runUpgradeSteps(payload, { ids: [step.id] })])

        expect([first[0].count, second[0].count].sort()).toEqual([0, 5])
        // The second does not run the step again: the record keeps the count of the run that did the work.
        expect([first[0].outcome, second[0].outcome].sort()).toEqual(['ran', 'skipped'])
        expect(state.runs).toBe(1)
        expect(await stepOf(step.id)).toMatchObject({ lastRun: { count: 5 }, running: false, runs: 1, state: 'done' })
      }),
    )
  })

  test('a caller that does not wait is told that the step is busy, and the status shows the run in progress', async () => {
    const { state, step } = slowStep('test-slow-skip', 500)
    await withSteps([step], async () => {
      const running = upgradeSteps.runStep(payload, step, { ifBusy: 'skip' })
      await sleep(150)

      expect(await upgradeSteps.runStep(payload, step, { ifBusy: 'skip' })).toEqual({ id: step.id, count: 0, outcome: 'busy', recorded: false })
      expect(await stepOf(step.id)).toMatchObject({ running: true, state: 'pending' })

      expect(await running).toMatchObject({ count: 5, outcome: 'ran' })
      expect(state.runs).toBe(1)
      expect(await stepOf(step.id)).toMatchObject({ running: false, runs: 1, state: 'done' })
    })
  })

  test('the lock of a run whose process is gone expires, and the next run takes it over', async () => {
    const { state, step } = slowStep('test-slow-expired', 10)
    await withSteps([step], () =>
      withLockTimes({ heartbeatMs: 100, lifetimeMs: 1500, pollMs: 50 }, async () => {
        // A run that took the lock and never gave a sign of life again.
        expect(await takeStepLock(payload, RECORDS, step.id)).toEqual(expect.any(String))
        expect(await stepOf(step.id)).toMatchObject({ running: true })
        expect(await upgradeSteps.runStep(payload, step, { ifBusy: 'skip' })).toMatchObject({ outcome: 'busy' })
        expect(state.runs).toBe(0)

        const started = Date.now()
        expect(await upgradeSteps.runStep(payload, step, { ifBusy: 'wait' })).toMatchObject({ count: 5, outcome: 'ran', recorded: true })
        expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
        expect(await stepOf(step.id)).toMatchObject({ running: false, state: 'done' })
      }),
    )
  })

  test('a run that takes longer than the lifetime of the lock keeps it', async () => {
    // The lifetime is ten heartbeats, so that a database that answers slowly while the whole
    // suite runs does not make the holder miss its renewal.
    const { state, step } = slowStep('test-slow-renewed', 4500)
    await withSteps([step], () =>
      withLockTimes({ heartbeatMs: 200, lifetimeMs: 2000, pollMs: 50 }, async () => {
        const running = upgradeSteps.runStep(payload, step, { ifBusy: 'skip' })
        await sleep(3200)

        expect(await upgradeSteps.runStep(payload, step, { ifBusy: 'skip' })).toMatchObject({ outcome: 'busy' })
        expect(await stepOf(step.id)).toMatchObject({ running: true })

        expect(await running).toMatchObject({ count: 5, outcome: 'ran', recorded: true })
        expect(state.runs).toBe(1)
      }),
    )
  })
})

describe('at start', () => {
  test('one line for each step that has work, which names the step function and the function that runs every step', async () => {
    await runUpgradeSteps(payload)
    expect(await warnings(() => warnAboutPendingUpgradeSteps(payload))).toEqual([])

    await invoiceWithEmptyTax()
    await invoiceWithPaddedNumber()
    const lines = await warnings(() => warnAboutPendingUpgradeSteps(payload))

    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('Upgrade step "repair-unreadable-invoice-figures" (since 0.17.0) is pending for 1 document(s)')
    expect(lines[0]).toContain('repairUnreadableInvoiceFigures.run(payload)')
    expect(lines[0]).toContain('runUpgradeSteps(payload)')
    expect(lines[0]).not.toContain('before this version serves requests')
    expect(lines[1]).toContain('trimInvoiceNumbers.run(payload)')
    expect(lines[1]).toContain('before this version serves requests')

    await runUpgradeSteps(payload)
    expect(await warnings(() => warnAboutPendingUpgradeSteps(payload))).toEqual([])
  })

  test('nothing is run unless the host turned automatic running on: the start reports and leaves the data as it is', async () => {
    await runUpgradeSteps(payload)
    await invoiceWithEmptyTax()
    await invoiceWithPaddedNumber()
    const before = await snapshot()
    const recorded = await getUpgradeStatus(payload)

    // The plugin's whole onInit, as Payload runs it at start.
    const lines = await warnings(async () => {
      await payload.config.onInit(payload)
    })
    await sleep(500)

    expect(lines.filter((line) => line.includes('Upgrade step'))).toHaveLength(2)
    expect(await snapshot()).toEqual(before)
    expect(await getUpgradeStatus(payload)).toEqual(recorded)
    expect((await getUpgradeStatus(payload)).pendingSteps).toEqual(['repair-unreadable-invoice-figures', 'trim-invoice-numbers'])
    await runUpgradeSteps(payload)
  })
})
