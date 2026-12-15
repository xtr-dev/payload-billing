// Automatic running of upgrade steps at start, which a host turns on with
// `upgradeSteps.autoRun`. A start is the plugin's `onInit`; the tests call it again on the
// running instance, once the data a step counts is there. That it is off by default, and
// that a start then changes nothing, is the last test of dev/upgrade-steps.spec.ts.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { getPluginLogger, getUpgradeStatus, runUpgradeSteps } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { upgradeStepRunTimes } from '../src/upgradeSteps/engine'
import { upgradeStepLockTimes } from '../src/upgradeSteps/lock'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'
import { invoiceWithEmptyTax, invoiceWithPaddedNumber, sleep, slowStep, testStep, withSteps, withTimes } from './helpers/upgradeStepFixtures'

let payload: Payload

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'upgrade-steps-auto-run' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })], upgradeSteps: { autoRun: true } })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'upgrade-steps-auto-run' })
})

afterAll(async () => {
  await payload.db.destroy?.()
})

const start = async () => {
  await payload.config.onInit(payload)
}

const stepOf = async (id: string) => (await getUpgradeStatus(payload)).steps.find((step) => step.id === id)!

/** Waits until no step is pending or running: the steps that a start left to run in the background have ended. */
const settled = async () => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await getUpgradeStatus(payload)
    if (status.pendingSteps.length === 0 && status.steps.every((step) => !step.running)) {
      return status
    }
    await sleep(100)
  }
  throw new Error('The upgrade steps did not come to an end')
}

/** What a start logged at each level, through the plugin's logger. */
const logged = async (work: () => Promise<unknown>) => {
  const logger = getPluginLogger(payload) as Record<'error' | 'info' | 'warn', (message: string) => void>
  const spies = {
    error: vi.spyOn(logger, 'error').mockImplementation(() => undefined),
    info: vi.spyOn(logger, 'info').mockImplementation(() => undefined),
    warn: vi.spyOn(logger, 'warn').mockImplementation(() => undefined),
  }
  try {
    await work()
    await settled().catch(() => undefined)
    // The status shows a step as ended as soon as its lock is given back, which is a moment
    // before the run that held it has logged what it changed.
    await sleep(500)
    return {
      error: spies.error.mock.calls.map((call) => String(call[0])),
      info: spies.info.mock.calls.map((call) => String(call[0])),
      warn: spies.warn.mock.calls.map((call) => String(call[0])),
    }
  } finally {
    Object.values(spies).forEach((spy) => spy.mockRestore())
  }
}

describe('a start with automatic running on', () => {
  test('runs the pending steps and records them: the one that has to run before requests are served is done when the start returns', async () => {
    await runUpgradeSteps(payload)
    await invoiceWithEmptyTax(payload)
    await invoiceWithPaddedNumber(payload)
    expect((await getUpgradeStatus(payload)).pendingSteps).toEqual(['repair-unreadable-invoice-figures', 'trim-invoice-numbers'])

    const lines = await logged(async () => {
      await start()
      // Waited for by the start.
      expect(await stepOf('trim-invoice-numbers')).toMatchObject({ lastRun: { by: 'auto-run', count: 1 }, pending: 0, state: 'done' })
    })

    // The other step ran behind it, in the background.
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ lastRun: { by: 'auto-run', count: 1 }, pending: 0, state: 'done' })
    expect(lines.info.filter((line) => line.includes('ran automatically and changed 1 document(s)'))).toHaveLength(2)
    // Nothing tells the host to run a step that is being run for it.
    expect(lines.warn).toEqual([])
    expect(lines.error).toEqual([])
  })

  test('a start with nothing pending runs nothing and says nothing', async () => {
    const before = await getUpgradeStatus(payload)

    const lines = await logged(start)

    expect(await getUpgradeStatus(payload)).toEqual(before)
    expect(lines.warn).toEqual([])
    expect(lines.info.filter((line) => line.includes('Upgrade step'))).toEqual([])
  })

  test('two instances that start together run a step once', async () => {
    const background = slowStep('test-auto-background', 400)
    const blocking = slowStep('test-auto-blocking', 400, { beforeServing: true })
    await withSteps([background.step, blocking.step], () =>
      withTimes(upgradeStepLockTimes, { pollMs: 50 }, async () => {
        const lines = await logged(() => Promise.all([start(), start()]))

        expect(blocking.state).toMatchObject({ mostAtOnce: 1, runs: 1 })
        expect(background.state).toMatchObject({ mostAtOnce: 1, runs: 1 })
        expect(await stepOf(blocking.step.id)).toMatchObject({ lastRun: { by: 'auto-run', count: 5 }, runs: 1, state: 'done' })
        expect(await stepOf(background.step.id)).toMatchObject({ lastRun: { by: 'auto-run', count: 5 }, runs: 1, state: 'done' })
        // The second instance waited for the step that has to be done before it serves requests.
        expect(lines.info.filter((line) => line.includes(`"${blocking.step.id}"`) && line.includes('was run by another instance while this one waited'))).toHaveLength(1)
        expect(lines.error).toEqual([])
      }),
    )
  })

  test('a second instance does not wait for a step that may run after the start, and says that it is running elsewhere', async () => {
    const { state, step } = slowStep('test-auto-elsewhere', 1500)
    await withSteps([step], async () => {
      const first = start()
      await sleep(300)

      const started = Date.now()
      const lines = await logged(async () => {
        await start()
        expect(Date.now() - started).toBeLessThan(1000)
        expect(await stepOf(step.id)).toMatchObject({ running: true, state: 'pending' })
      })

      await first
      expect(state.runs).toBe(1)
      expect(lines.info.join('\n')).toContain(`Upgrade step "${step.id}" (since 99.0.0) is being run by another instance; it was not started here.`)
      expect(lines.warn).toEqual([])
    })
  })

  test('a step that has to run before requests are served holds the start back for a limited time only', async () => {
    const { state, step } = slowStep('test-auto-long', 2500, { beforeServing: true })
    await withSteps([step], () =>
      withTimes(upgradeStepRunTimes, { startWaitMs: 300 }, async () => {
        const started = Date.now()
        const lines = await logged(async () => {
          await start()
          expect(Date.now() - started).toBeLessThan(2000)
          expect(await stepOf(step.id)).toMatchObject({ running: true, state: 'pending' })
        })

        expect(lines.warn).toHaveLength(1)
        expect(lines.warn[0]).toContain(`"${step.id}" should run before this version serves requests and did not end within`)
        expect(lines.warn[0]).toContain('The application starts, and the run goes on in the background.')
        // It went on, and ended.
        expect(await stepOf(step.id)).toMatchObject({ lastRun: { by: 'auto-run', count: 5 }, running: false, state: 'done' })
        expect(state.runs).toBe(1)
      }),
    )
  })

  test('a step that must not run next to instances of the previous version is left to the host', async () => {
    const { state, step } = slowStep('test-auto-unsafe', 10, { safeWhileOldInstancesRun: false })
    await withSteps([step], async () => {
      const lines = await logged(start)

      expect(state.runs).toBe(0)
      expect(await stepOf(step.id)).toMatchObject({ lastRun: null, pending: 5, state: 'pending' })
      expect(lines.warn).toHaveLength(1)
      expect(lines.warn[0]).toContain(`Upgrade step "${step.id}" (since 99.0.0) is not run automatically`)
      expect(lines.warn[0]).toContain(`runUpgradeSteps(payload, { ids: ['${step.id}'] })`)
      expect(lines.warn[0]).toContain('once they are gone')
    })
  })

  test('a step that fails is logged and stays pending; the start does not fail, and the steps after it run', async () => {
    const failing = testStep('test-auto-failing', {
      check: () => Promise.resolve({ pending: 1 }),
      run: () => Promise.reject(new Error('no such column')),
    })
    const after = slowStep('test-auto-after-failing', 10)
    await withSteps([failing, after.step], async () => {
      let lines: Awaited<ReturnType<typeof logged>> | undefined
      await expect(
        (async () => {
          lines = await logged(async () => {
            await start()
            // The failing step never leaves the pending state, so wait for the one behind it.
            for (let attempt = 0; attempt < 50 && after.state.runs === 0; attempt += 1) {
              await sleep(100)
            }
          })
        })(),
      ).resolves.toBeUndefined()

      expect(lines!.error).toHaveLength(1)
      expect(lines!.error[0]).toContain(`Upgrade step "${failing.id}" (since 99.0.0) failed when it was run automatically: no such column`)
      expect(await stepOf(failing.id)).toMatchObject({ lastError: { message: 'no such column' }, running: false, state: 'pending' })
      expect(after.state.runs).toBe(1)
    })
  })
})
