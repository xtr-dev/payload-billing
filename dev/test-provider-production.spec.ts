// The test provider's endpoints settle payments and refunds for whoever calls them, so a server
// running with NODE_ENV=production must refuse to start with the provider enabled unless the host
// passes `allowInProduction: true`. The refusal is made when Payload initializes (the provider's
// onInit), not when `testProvider()` is called: the config is also evaluated by `next build` and
// `payload generate:types`, where nothing is served and a throw would only break the build.
//
// The first half drives the provider directly and needs no database. The second half boots a
// real Payload instance through `billingPlugin`, each with a database of its own, to show that
// the refusal reaches `getPayload`, what is left of the provider when Payload is started again
// after that failure, and that the option lifts the refusal.
import type { Payload } from 'payload'

import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'

import type { TestProviderConfig } from '../src/providers/test'

import { billingPlugin } from '../src/index'
import { testProvider } from '../src/providers/test'
import { databaseAdapter } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const REFUSAL = /allowInProduction/

const silentLogger = { debug: () => {}, error: () => {}, info: () => {}, warn: () => {} }
// onInit only logs through the payload it is given
const fakePayload = () => ({ logger: { ...silentLogger, child: () => silentLogger } }) as unknown as Payload

const endpointsOf = (provider: NonNullable<ReturnType<typeof testProvider>>) => {
  const config: any = { endpoints: [] }
  provider.onConfig(config, {})
  return config.endpoints as Array<{ handler: (req: any) => Promise<Response> | Response; method: string; path: string }>
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('testProvider when Payload initializes', () => {
  // onInit starts a cleanup interval; fake timers keep it from outliving the test
  const init = (config: TestProviderConfig) => {
    vi.useFakeTimers()
    return testProvider(config)!.onInit(fakePayload())
  }

  test('refuses to start in production, naming the option and the reason', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(() => init({ enabled: true })).toThrow(REFUSAL)
    expect(() => init({ enabled: true })).toThrow(/without authentication/)
  })

  test('starts in production when allowInProduction is true', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(() => init({ allowInProduction: true, enabled: true })).not.toThrow()
  })

  test('allowInProduction: false is the same as leaving it out', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(() => init({ allowInProduction: false, enabled: true })).toThrow(REFUSAL)
  })

  test.each(['development', 'test', undefined])('starts when NODE_ENV is %s', (nodeEnv) => {
    vi.stubEnv('NODE_ENV', nodeEnv)
    expect(() => init({ enabled: true })).not.toThrow()
  })

  test('is not registered at all when disabled, in production too', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(testProvider({ enabled: false })).toBeUndefined()
  })

  test('creating the provider and registering its endpoints never throws, so config evaluation in a build keeps working', () => {
    vi.stubEnv('NODE_ENV', 'production')
    const provider = testProvider({ enabled: true })!
    expect(() => endpointsOf(provider)).not.toThrow()
  })

  test('creates no test payment in production without the option', () => {
    const payment = { amount: 1000, currency: 'EUR' }
    vi.stubEnv('NODE_ENV', 'production')
    expect(() => testProvider({ enabled: true })!.initPayment(fakePayload(), { ...payment })).toThrow(REFUSAL)
    expect(
      testProvider({ allowInProduction: true, enabled: true })!.initPayment(fakePayload(), { ...payment }).providerId,
    ).toMatch(/^test_pay_/)
  })

  test('does not refuse while `next build` prerenders pages, where no request can reach the endpoints', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('NEXT_PHASE', 'phase-production-build')
    expect(() => init({ enabled: true })).not.toThrow()
  })
})

describe('test provider endpoints in production', () => {
  // Payload does not always run onInit (see the boot test below), so every endpoint also
  // refuses on its own.
  test('every endpoint answers 403 without touching the database', async () => {
    const endpoints = endpointsOf(testProvider({ enabled: true })!)
    expect(endpoints.map((endpoint) => endpoint.path).sort()).toEqual([
      '/payload-billing/test/config',
      '/payload-billing/test/payment/:id',
      '/payload-billing/test/process',
      '/payload-billing/test/refund',
      '/payload-billing/test/status/:id',
    ])
    vi.stubEnv('NODE_ENV', 'production')
    for (const endpoint of endpoints) {
      // No `payload` on the request: a handler that got past the refusal would throw
      const response = await endpoint.handler({
        json: () => Promise.resolve({ method: 'ideal', paymentId: 'test_pay_1', scenarioId: 'instant-success' }),
        url: 'http://localhost/api/payload-billing/test/payment/test_pay_1',
      })
      expect(response.status, endpoint.path).toBe(403)
      expect(await response.json()).toEqual({ error: expect.stringMatching(REFUSAL) })
    }
  })

  test('the endpoints answer as usual with allowInProduction', async () => {
    const endpoints = endpointsOf(testProvider({ allowInProduction: true, enabled: true })!)
    vi.stubEnv('NODE_ENV', 'production')
    const config = endpoints.find((endpoint) => endpoint.path === '/payload-billing/test/config')!
    const response = await config.handler({})
    expect(response.status).toBe(200)
    expect((await response.json()).enabled).toBe(true)
  })
})

describe('booting Payload with the test provider in production', () => {
  const dirname = path.dirname(fileURLToPath(import.meta.url))
  if (!process.env.ROOT_DIR) {
    process.env.ROOT_DIR = dirname
  }

  const sqlitePaths: string[] = []
  const booted: Payload[] = []

  const configFor = (name: string, provider: TestProviderConfig) => {
    const sqlitePath = path.join(os.tmpdir(), `payload-billing-test-provider-production-${name}-${process.pid}.sqlite`)
    sqlitePaths.push(sqlitePath)
    return buildConfig({
      db: databaseAdapter({ name: `test-provider-production-${name}`, sqliteUrl: `file:${sqlitePath}` }),
      email: testEmailAdapter,
      graphQL: { disable: true },
      plugins: [billingPlugin({ providers: [testProvider(provider)], refundJobs: { sweepSchedule: false } })],
      secret: 'test-secret_key',
      typescript: { autoGenerate: false },
    })
  }

  /** Boots Payload on an empty database of its own, with NODE_ENV as a production server has it. */
  const bootInProduction = async (name: string, provider: TestProviderConfig) => {
    const config = await configFor(name, provider)
    vi.stubEnv('NODE_ENV', 'production')
    // A key per instance: getPayload would otherwise hand the second caller the first instance
    const payload = await getPayload({ config, key: name })
    booted.push(payload)
    return payload
  }

  afterAll(async () => {
    await Promise.all(booted.map((payload) => payload.db.destroy?.()))
    await Promise.all(
      sqlitePaths.flatMap((file) => [file, `${file}-wal`, `${file}-shm`]).map((file) => rm(file, { force: true })),
    )
  })

  test('getPayload rejects with the refusal, and the endpoints stay closed on the requests after it', async () => {
    const config = await configFor('refused', { enabled: true })
    vi.stubEnv('NODE_ENV', 'production')
    // No key: Payload's router below gets its instance the same way, as a Next.js server does
    await expect(getPayload({ config })).rejects.toThrow(REFUSAL)

    // Every request calls getPayload again, and Payload skips onInit on a start after a failed
    // one. So Payload does come up for the requests that follow, without the refusal having run
    // again, and the endpoints have to refuse by themselves.
    const request = (path: string, init?: RequestInit) =>
      handleEndpoints({ config, request: new Request(`http://localhost/api/payload-billing/test/${path}`, init) })
    const post = (body: unknown): RequestInit => ({
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })

    for (const response of [
      await request('config'),
      await request('payment/test_pay_1'),
      await request('status/test_pay_1'),
      await request('process', post({ method: 'ideal', paymentId: 'test_pay_1', scenarioId: 'instant-success' })),
      await request('refund', post({ outcome: 'succeeded', refundId: 'test_re_1' })),
    ]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: expect.stringMatching(REFUSAL) })
    }
    booted.push(await getPayload({ config }))
  })

  test('getPayload resolves with allowInProduction', async () => {
    const payload = await bootInProduction('allowed', { allowInProduction: true, enabled: true })
    expect(payload.config.endpoints.some((endpoint) => endpoint.path === '/payload-billing/test/process')).toBe(true)
  })

  test('getPayload resolves with the provider disabled, which is what a host guarding on NODE_ENV passes', async () => {
    const payload = await bootInProduction('disabled', { enabled: false })
    expect(payload.config.endpoints.some((endpoint) => endpoint.path === '/payload-billing/test/process')).toBe(false)
  })
})
