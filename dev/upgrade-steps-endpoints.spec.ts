// The endpoints behind the admin view of the upgrade steps: who may ask for the status and
// run steps, what two requests at the same moment get, and what a request does with a step
// that takes longer than a request should stay open.
import type { Config, Endpoint, Payload, PayloadRequest } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { UpgradeStatus } from '../src/index'

import { getUpgradeStatus, runUpgradeSteps } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { upgradeSteps } from '../src/upgrade'
import { upgradeStepRunTimes } from '../src/upgradeSteps/engine'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'
import { invoiceWithEmptyTax, invoiceWithPaddedNumber, sleep, slowStep, testStep, withSteps, withTimes } from './helpers/upgradeStepFixtures'

const STATUS = '/payload-billing/upgrade-steps'
const RUN = '/payload-billing/upgrade-steps/run'

let payload: Payload
const tokens: Record<'customer' | 'staff', string> = { customer: '', staff: '' }
const ids: Record<'customer' | 'staff', number | string> = { customer: '', staff: '' }

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    // The origins Payload accepts a session cookie from. A cookie that comes with a request
    // from any other origin is ignored, which is what keeps another site from using a
    // signed-in browser.
    csrf: ['https://admin.example.com'],
    db: testDatabaseAdapter({ name: 'upgrade-steps-endpoints' }),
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
  payload = await getPayload({ config, key: 'upgrade-steps-endpoints' })
  for (const role of ['staff', 'customer'] as const) {
    const email = `${role}-${process.pid}-${Date.now()}@example.com`
    const user = await payload.create({ collection: 'users', data: { email, password: 'test-password', role } as never })
    ids[role] = user.id
    tokens[role] = (await payload.login({ collection: 'users', data: { email, password: 'test-password' } })).token!
  }
})

afterAll(async () => {
  await payload.db.destroy?.()
})

type Answer = { body: Record<string, any>; status: number }

/** A request through Payload's own handler, signed in as `who` with the `Authorization` header. */
const call = async (who: 'anonymous' | 'customer' | 'staff', method: 'GET' | 'POST', url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${url}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(who === 'anonymous' ? {} : { Authorization: `JWT ${tokens[who]}` }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      method,
    }),
  })
  return { body: (await response.json()) as Answer['body'], status: response.status }
}

const stepIn = (status: UpgradeStatus, id: string) => status.steps.find((step) => step.id === id)!

const stepOf = async (id: string) => stepIn(await getUpgradeStatus(payload), id)

describe('who may use the endpoints', () => {
  test('a request without a user is answered 401, and a user the access function refuses 403, for the status and for a run', async () => {
    await runUpgradeSteps(payload)
    await invoiceWithEmptyTax(payload)

    expect((await call('anonymous', 'GET', STATUS)).status).toBe(401)
    expect((await call('anonymous', 'POST', RUN, {})).status).toBe(401)
    const status = await call('customer', 'GET', STATUS)
    expect(status.status).toBe(403)
    expect(status.body).toEqual({ errors: [{ message: 'You are not allowed to see or run upgrade steps.' }] })
    const run = await call('customer', 'POST', RUN, { ids: ['repair-unreadable-invoice-figures'] })
    expect(run.status).toBe(403)
    expect(run.body.status).toBeUndefined()

    // Nothing ran for either of them.
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ pending: 1, state: 'pending' })
  })

  test('the user the access function allows reads the status', async () => {
    const answer = await call('staff', 'GET', STATUS)

    expect(answer.status).toBe(200)
    expect(answer.body).toEqual(JSON.parse(JSON.stringify(await getUpgradeStatus(payload))))
    expect(answer.body.pendingSteps).toEqual(['repair-unreadable-invoice-figures'])
  })

  test('a session cookie counts only from an origin Payload accepts, as for its own endpoints', async () => {
    const cookie = { Cookie: `${payload.config.cookiePrefix}-token=${tokens.staff}` }

    expect((await call('anonymous', 'POST', RUN, { ids: [] }, { ...cookie, Origin: 'https://admin.example.com' })).status).toBe(200)
    expect((await call('anonymous', 'POST', RUN, { ids: [] }, { ...cookie, Origin: 'https://evil.example.com' })).status).toBe(401)
    expect((await call('anonymous', 'GET', STATUS, undefined, { ...cookie, Origin: 'https://evil.example.com' })).status).toBe(401)
    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ pending: 1 })
  })

  test('without the option nobody may, and the admin view is only added for a host that set it', async () => {
    const endpointsOf = (config: Config) => (config.endpoints ?? []).filter((endpoint) => endpoint.path.startsWith(STATUS)) as Endpoint[]
    const closed = billingPlugin({})({ collections: [] } as unknown as Config)
    const req = { payload, user: { id: ids.staff, collection: 'users', role: 'staff' } } as unknown as PayloadRequest

    expect(endpointsOf(closed).map((endpoint) => `${endpoint.method} ${endpoint.path}`)).toEqual([`get ${STATUS}`, `post ${RUN}`])
    for (const endpoint of endpointsOf(closed)) {
      expect((await endpoint.handler(req)).status).toBe(403)
      expect((await endpoint.handler({ payload, user: null } as unknown as PayloadRequest)).status).toBe(401)
    }
    expect(closed.admin?.components).toBeUndefined()

    const open = billingPlugin({ upgradeSteps: { access: () => true } })({ collections: [] } as unknown as Config)
    expect(open.admin?.components?.views).toEqual({
      billingUpgradeSteps: { Component: '@xtr-dev/payload-billing/rsc#UpgradeStepsView', path: '/billing-upgrade-steps' },
    })
    expect(open.admin?.components?.beforeDashboard).toEqual(['@xtr-dev/payload-billing/rsc#UpgradeStepsBanner'])
    expect((await endpointsOf(open)[0].handler(req)).status).toBe(200)

    const withoutView = billingPlugin({ upgradeSteps: { access: () => true, adminView: false } })({ collections: [] } as unknown as Config)
    expect(withoutView.admin?.components).toBeUndefined()
    expect(endpointsOf(withoutView)).toHaveLength(2)

    const viewOnly = billingPlugin({ upgradeSteps: { adminView: true } })({ collections: [] } as unknown as Config)
    expect(Object.keys(viewOnly.admin?.components?.views ?? {})).toEqual(['billingUpgradeSteps'])
    expect((await endpointsOf(viewOnly)[1].handler(req)).status).toBe(403)

    // A host's own components and views stay.
    const kept = billingPlugin({ upgradeSteps: { access: () => true } })({
      admin: { components: { beforeDashboard: ['/own#Notice'], views: { own: { Component: '/own#View', path: '/own' } } } },
      collections: [],
    } as unknown as Config)
    expect(kept.admin?.components?.beforeDashboard).toEqual(['/own#Notice', '@xtr-dev/payload-billing/rsc#UpgradeStepsBanner'])
    expect(Object.keys(kept.admin?.components?.views ?? {})).toEqual(['own', 'billingUpgradeSteps'])

    // A disabled plugin adds neither.
    const disabled = billingPlugin({ disabled: true, upgradeSteps: { access: () => true } })({ collections: [] } as unknown as Config)
    expect(endpointsOf(disabled)).toEqual([])
    expect(disabled.admin?.components).toBeUndefined()
  })
})

describe('a run through the endpoint', () => {
  test('runs the step that is named, answers with what it changed, and records who asked', async () => {
    await runUpgradeSteps(payload)
    await invoiceWithEmptyTax(payload)
    await invoiceWithEmptyTax(payload)
    await invoiceWithPaddedNumber(payload)

    const answer = await call('staff', 'POST', RUN, { ids: ['repair-unreadable-invoice-figures'] })

    expect(answer.status).toBe(200)
    expect(answer.body.done).toBe(true)
    expect(answer.body.results).toEqual([{ id: 'repair-unreadable-invoice-figures', count: 2, outcome: 'ran' }])
    expect(stepIn(answer.body.status, 'repair-unreadable-invoice-figures')).toMatchObject({
      lastRun: { by: 'admin', count: 2, user: `users:${String(ids.staff)}` },
      pending: 0,
      state: 'done',
    })
    // The step that was not named is left alone.
    expect(stepIn(answer.body.status, 'trim-invoice-numbers')).toMatchObject({ pending: 1, state: 'pending' })
  })

  test('without ids runs every pending step, and answers with an empty list when none is pending', async () => {
    await invoiceWithEmptyTax(payload)

    const answer = await call('staff', 'POST', RUN, {})

    expect(answer.status).toBe(200)
    expect(answer.body.results).toEqual([
      { id: 'repair-unreadable-invoice-figures', count: 1, outcome: 'ran' },
      { id: 'trim-invoice-numbers', count: 1, outcome: 'ran' },
    ])
    expect(answer.body.status.pendingSteps).toEqual([])

    const again = await call('staff', 'POST', RUN)
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ done: true, results: [] })
  })

  test('a step that is not one of the plugin, and ids that are not a list, are answered 400 before anything runs', async () => {
    await invoiceWithEmptyTax(payload)

    const unknown = await call('staff', 'POST', RUN, { ids: ['repair-unreadable-invoice-figures', 'drop-everything'] })
    expect(unknown.status).toBe(400)
    expect(unknown.body.errors[0].message).toBe('Unknown upgrade step(s) "drop-everything".')
    expect((await call('staff', 'POST', RUN, { ids: 'repair-unreadable-invoice-figures' })).status).toBe(400)

    expect(await stepOf('repair-unreadable-invoice-figures')).toMatchObject({ pending: 1 })
    await runUpgradeSteps(payload)
  })

  test('a step that throws is answered with its message, and the steps after it are not run', async () => {
    const failing = testStep('test-endpoint-failing', {
      check: () => Promise.resolve({ pending: 2 }),
      run: () => Promise.reject(new Error('the column is missing')),
    })
    const { state, step: after } = slowStep('test-endpoint-after-failing', 10)
    await withSteps([failing, after], async () => {
      const answer = await call('staff', 'POST', RUN, {})

      expect(answer.status).toBe(200)
      expect(answer.body.results).toEqual([
        { id: failing.id, count: 0, error: 'the column is missing', outcome: 'failed' },
        { id: after.id, count: 0, outcome: 'not-run' },
      ])
      expect(state.runs).toBe(0)
      expect(stepIn(answer.body.status, failing.id)).toMatchObject({ lastError: { message: 'the column is missing' }, running: false, state: 'pending' })
      // The step that was not run has its lock back: it can be run now.
      expect(stepIn(answer.body.status, after.id)).toMatchObject({ running: false, state: 'pending' })
      expect((await call('staff', 'POST', RUN, { ids: [after.id] })).body.results).toEqual([{ id: after.id, count: 5, outcome: 'ran' }])
    })
  })
})

describe('two runs of one step', () => {
  test('two requests at the same moment: one runs the step, the other is answered 409', async () => {
    const { state, step } = slowStep('test-endpoint-twice', 600)
    await withSteps([step], async () => {
      const answers = await Promise.all([call('staff', 'POST', RUN, { ids: [step.id] }), call('staff', 'POST', RUN, { ids: [step.id] })])

      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409])
      const refused = answers.find((answer) => answer.status === 409)!
      expect(refused.body.errors[0].message).toBe(`A run of upgrade step "${step.id}" is in progress. Nothing was started.`)
      expect(refused.body.results).toEqual([{ id: step.id, count: 0, outcome: 'busy' }])
      expect(answers.find((answer) => answer.status === 200)!.body.results).toEqual([{ id: step.id, count: 5, outcome: 'ran' }])
      expect(state.runs).toBe(1)
      expect(state.mostAtOnce).toBe(1)
    })
  })

  test('a request while a script or an automatic run has the step: 409, and the other run goes on', async () => {
    const { state, step } = slowStep('test-endpoint-during-run', 600)
    await withSteps([step], async () => {
      const elsewhere = upgradeSteps.runStep(payload, step, { trigger: 'auto-run' })
      await sleep(150)

      const answer = await call('staff', 'POST', RUN, { ids: [step.id] })

      expect(answer.status).toBe(409)
      expect(await elsewhere).toMatchObject({ count: 5, outcome: 'ran' })
      expect(state.runs).toBe(1)
      expect(await stepOf(step.id)).toMatchObject({ lastRun: { by: 'auto-run', count: 5 } })
    })
  })

  test('a request for several steps runs the free ones and says which one was busy', async () => {
    const busy = slowStep('test-endpoint-busy-one', 600)
    const free = slowStep('test-endpoint-free-one', 10)
    await withSteps([busy.step, free.step], async () => {
      const elsewhere = upgradeSteps.runStep(payload, busy.step, { trigger: 'script' })
      await sleep(150)

      const answer = await call('staff', 'POST', RUN, { ids: [busy.step.id, free.step.id] })

      expect(answer.status).toBe(200)
      expect(answer.body.results).toEqual([
        { id: busy.step.id, count: 0, outcome: 'busy' },
        { id: free.step.id, count: 5, outcome: 'ran' },
      ])
      await elsewhere
      expect(busy.state.runs).toBe(1)
    })
  })
})

describe('a step that takes longer than a request should stay open', () => {
  test('the request is answered 202 while the step goes on, the status shows it running, and then what it changed', async () => {
    const { state, step } = slowStep('test-endpoint-long', 2500)
    await withSteps([step], () =>
      withTimes(upgradeStepRunTimes, { requestWaitMs: 300 }, async () => {
        const started = Date.now()
        const answer = await call('staff', 'POST', RUN, { ids: [step.id] })

        expect(answer.status).toBe(202)
        expect(Date.now() - started).toBeLessThan(2000)
        expect(answer.body.done).toBe(false)
        expect(answer.body.results).toEqual([{ id: step.id, count: 0, outcome: 'running' }])
        expect(stepIn(answer.body.status, step.id)).toMatchObject({ lastRun: null, running: true, state: 'pending' })

        // What the admin view asks while it waits.
        const during = await call('staff', 'GET', STATUS)
        expect(stepIn(during.body as UpgradeStatus, step.id)).toMatchObject({ running: true })
        // A second click in the meantime starts nothing.
        expect((await call('staff', 'POST', RUN, { ids: [step.id] })).status).toBe(409)

        let after = await call('staff', 'GET', STATUS)
        for (let attempt = 0; attempt < 50 && stepIn(after.body as UpgradeStatus, step.id).running; attempt += 1) {
          await sleep(200)
          after = await call('staff', 'GET', STATUS)
        }
        expect(stepIn(after.body as UpgradeStatus, step.id)).toMatchObject({
          lastRun: { by: 'admin', count: 5, user: `users:${String(ids.staff)}` },
          pending: 0,
          running: false,
          runs: 1,
          state: 'done',
        })
        expect(state.runs).toBe(1)
      }),
    )
  })
})
