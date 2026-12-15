import type { Config, Payload } from 'payload'
import { describe, expect, test, vi } from 'vitest'

import { billingPlugin, useBillingPlugin } from '../src/plugin'
import type { PaymentProvider } from '../src/providers/types'
import { testProvider } from '../src/providers/test'

// billingPlugin only touches the parts of Config and Payload it reads or
// writes, so a plain object literal stands in for both - no Payload
// instance and no database needed for any of these.
const makeConfig = (overrides: Partial<Config> = {}): Config =>
  ({ collections: [], ...overrides }) as Config

const findCollection = (config: Config, slug: string) =>
  config.collections?.find((collection) => collection.slug === slug)

const findField = (config: Config, collectionSlug: string, fieldName: string) => {
  const collection = findCollection(config, collectionSlug)
  return (collection?.fields as any[] | undefined)?.find((field) => field.name === fieldName)
}

describe('billingPlugin', () => {
  // Disabled-plugin behaviour (schemas kept registered, behaviour off) is covered by
  // dev/disabled-plugin.spec.ts.

  test('registers exactly the three billing collections after the caller\'s own', () => {
    const config = makeConfig({ collections: [{ slug: 'posts', fields: [] }] })

    const result = billingPlugin()(config)

    expect(result.collections?.[0]?.slug).toBe('posts')
    expect(result.collections?.map((collection) => collection.slug)).toEqual([
      'posts',
      'payments',
      'invoices',
      'refunds',
      'billing-sequences',
      'billing-upgrade-steps',
    ])
  })

  test('slug overrides (string and object form) propagate into the payments relationship fields', () => {
    const config = makeConfig()

    const result = billingPlugin({
      collections: {
        payments: 'billing-payments',
        invoices: { slug: 'bills' },
      },
    })(config)

    expect(findCollection(result, 'billing-payments')).toBeDefined()
    expect(findCollection(result, 'bills')).toBeDefined()
    expect(findField(result, 'billing-payments', 'invoice')?.relationTo).toBe('bills')
    // `refunds` is a join on the refunds collection's `payment` field
    expect(findField(result, 'billing-payments', 'refunds')).toMatchObject({ type: 'join', collection: 'refunds', on: 'payment' })
  })

  test('extend replaces the registered collection with the extended one', () => {
    const config = makeConfig()

    const result = billingPlugin({
      collections: {
        payments: {
          slug: 'payments',
          extend: (collectionConfig) => ({
            ...collectionConfig,
            admin: { ...collectionConfig.admin, group: 'Custom' },
          }),
        },
      },
    })(config)

    expect(findCollection(result, 'payments')?.admin?.group).toBe('Custom')
  })

  test("awaits the host's own onInit before the plugin's work runs", async () => {
    const order: string[] = []
    const fakePayload = {} as Payload
    const config = makeConfig({
      onInit: async () => {
        expect(useBillingPlugin(fakePayload)).toBeUndefined()
        order.push('host')
      },
    })

    const result = billingPlugin()(config)
    await result.onInit!(fakePayload)

    expect(order).toEqual(['host'])
    expect(useBillingPlugin(fakePayload)).toBeDefined()
  })

  test('the singleton filters nullish provider entries without throwing', async () => {
    const provider = testProvider({ enabled: true })!
    const pluginConfig = { providers: [provider, null, undefined] }
    const config = makeConfig()
    const fakePayload = {} as Payload

    const result = billingPlugin(pluginConfig)(config)

    // testProvider's own onInit schedules a real setInterval; fake timers
    // keep this test from leaving it running after the assertions below.
    vi.useFakeTimers()
    try {
      await result.onInit!(fakePayload)
    } finally {
      vi.useRealTimers()
    }

    const plugin = useBillingPlugin(fakePayload)
    expect(plugin?.config).toBe(pluginConfig)
    expect(Object.keys(plugin!.providerConfig)).toEqual(['test'])
    expect(plugin!.providerConfig.test).toBe(provider)
  })

  test('each provider\'s onConfig is called exactly once with (config, pluginConfig)', () => {
    const provider: PaymentProvider = {
      key: 'fake',
      onConfig: vi.fn(),
      initPayment: () => ({}),
    }
    const config = makeConfig()
    const pluginConfig = { providers: [provider] }

    billingPlugin(pluginConfig)(config)

    expect(provider.onConfig).toHaveBeenCalledTimes(1)
    expect(provider.onConfig).toHaveBeenCalledWith(config, pluginConfig)
  })

  test("a provider's onInit is awaited before config.onInit resolves", async () => {
    let sideEffectVisible = false
    const provider: PaymentProvider = {
      key: 'fake',
      onInit: async () => {
        await Promise.resolve()
        sideEffectVisible = true
      },
      initPayment: () => ({}),
    }
    const config = makeConfig()
    const fakePayload = {} as Payload

    const result = billingPlugin({ providers: [provider] })(config)

    expect(sideEffectVisible).toBe(false)
    await result.onInit!(fakePayload)
    expect(sideEffectVisible).toBe(true)
  })

  describe('startup check for database transactions', () => {
    const SILENCE_ENV = 'PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING'

    // Enough of a Payload instance for the check: it asks the adapter to open a transaction
    // and rolls it back when it got one. The adapter is a SQLite that waits for a locked file
    // (`busyTimeout`), so that the start-up warning about a missing one, which has tests of
    // its own below, stays out of these.
    const payloadWithDatabase = (beginTransaction: () => Promise<null | string>, adapter: Record<string, unknown> = { busyTimeout: 20_000 }) => {
      const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }
      const payload = {
        db: { name: 'sqlite', ...adapter, beginTransaction, rollbackTransaction: vi.fn(async () => undefined) },
        logger: { ...logger, child: () => logger },
      } as unknown as Payload
      return { logger, payload }
    }

    const initWith = async (payload: Payload, options: Partial<Parameters<typeof billingPlugin>[0]> = {}) => {
      const provider: PaymentProvider = { key: 'fake', initPayment: () => ({}), onInit: vi.fn() }
      const saved = process.env[SILENCE_ENV]
      delete process.env[SILENCE_ENV]
      try {
        await billingPlugin({ providers: [provider], ...options })(makeConfig()).onInit!(payload)
      } finally {
        if (saved !== undefined) {process.env[SILENCE_ENV] = saved}
      }
      return provider
    }

    test('warns once, naming the plugin, when the database has no transactions', async () => {
      const { logger, payload } = payloadWithDatabase(async () => null)

      await initWith(payload)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0][0]).toContain('not atomic')
      expect(logger.warn.mock.calls[0][0]).toContain('@xtr-dev/payload-billing')
      expect(logger.warn.mock.calls[0][0]).toContain(SILENCE_ENV)
    })

    test('says nothing when the database has transactions, and leaves none open', async () => {
      const { logger, payload } = payloadWithDatabase(async () => 'tx-1')

      await initWith(payload)

      expect(logger.warn).not.toHaveBeenCalled()
      expect(payload.db.rollbackTransaction).toHaveBeenCalledWith('tx-1')
    })

    test('a check that fails does not stop the plugin from starting', async () => {
      const { logger, payload } = payloadWithDatabase(() => Promise.reject(new Error('database unreachable')))

      const provider = await initWith(payload)

      expect(provider.onInit).toHaveBeenCalledWith(payload)
      expect(useBillingPlugin(payload)).toBeDefined()
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()
    })

    test('warns when the SQLite adapter does not wait for a locked file, which loses writes with several server processes', async () => {
      for (const adapter of [{}, { busyTimeout: 0 }]) {
        const { logger, payload } = payloadWithDatabase(async () => 'tx-1', adapter)

        await initWith(payload)

        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(logger.warn.mock.calls[0][0]).toContain('busyTimeout')
      }
    })

    test('does not warn about busyTimeout on another database, or when invoice numbers use no counter', async () => {
      const postgres = payloadWithDatabase(async () => 'tx-1', { name: 'postgres' })
      await initWith(postgres.payload)
      expect(postgres.logger.warn).not.toHaveBeenCalled()

      const timestamps = payloadWithDatabase(async () => 'tx-1', {})
      await initWith(timestamps.payload, { invoiceNumbers: 'timestamp' })
      expect(timestamps.logger.warn).not.toHaveBeenCalled()
    })
  })

  describe('startup line about writes through the API', () => {
    // Enough of a Payload instance for the line: the collections as the plugin registered
    // them, on a database with transactions so that no other start-up message is logged.
    // The plugin keeps its logger for the life of the module, so each start gets a fresh copy
    // of the plugin: otherwise the line would go to the logger of an earlier test.
    const init = async (options: Parameters<typeof billingPlugin>[0]) => {
      const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }
      vi.resetModules()
      const fresh = await import('../src/plugin')
      const config = fresh.billingPlugin(options)(makeConfig())
      const payload = {
        config: { admin: { user: 'users' } },
        collections: Object.fromEntries((config.collections ?? []).map((collection) => [collection.slug, { config: collection }])),
        db: { name: 'postgres', beginTransaction: async () => 'tx-1', rollbackTransaction: async () => undefined },
        logger: { ...logger, child: () => logger },
      } as unknown as Payload
      await config.onInit!(payload)
      return logger.info.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('refuse create, update and delete'))
    }
    const allow = () => true

    test('says once, at info level, that the three collections are read-only when no access is set', async () => {
      const lines = await init({})
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('"payments", "invoices", "refunds"')
      expect(lines[0]).toContain('collections.<name>.access')
      expect(lines[0]).toContain("these operations have the plugin's default, which allows nobody")
      expect(lines[0]).toContain('read has its default as well, which allows every user of the "users" collection.')
      // The heading of the README section, as it is written there
      expect(lines[0]).toContain('See "Set `access`: who may read and write" in the README.')
      expect(lines[0]).not.toContain('no `access` is set')
    })

    test('names the collections by their configured slugs, and read access alone does not silence it', async () => {
      const lines = await init({ collections: { invoices: { access: { read: allow }, slug: 'bills' }, payments: 'transactions' } })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('"transactions", "bills", "refunds"')
      expect(lines[0]).toContain('read has its default on "transactions", "refunds", which allows every user of the "users" collection, and is set by your config on the rest.')
    })

    test('says that read is set when the host set it on all three', async () => {
      const read = { access: { read: allow } }
      const lines = await init({ collections: { invoices: read, payments: read, refunds: read } })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('which allows nobody. read is set by your config. Say who may')
    })

    test('says nothing once the host set access for a write, through `access` or through `extend`', async () => {
      expect(await init({ collections: { refunds: { access: { delete: allow } } } })).toHaveLength(0)
      expect(
        await init({ collections: { payments: { extend: (collection) => ({ ...collection, access: { ...collection.access, create: allow } }) } } }),
      ).toHaveLength(0)
    })

    test('says nothing when the plugin is disabled', async () => {
      const config = billingPlugin({ disabled: true })(makeConfig())
      expect(config.onInit).toBeUndefined()
    })
  })

  test('calls onConfig in registration order after collections are assembled, skipping providers without it', () => {
    const onConfigOrder: string[] = []
    const slugsAtCall: Record<string, unknown[] | undefined> = {}

    const withOnConfig = (key: string): PaymentProvider => ({
      key,
      onConfig: vi.fn((config: Config) => {
        onConfigOrder.push(key)
        slugsAtCall[key] = config.collections?.map(
          (collection: { slug: string }) => collection.slug,
        )
      }),
      initPayment: () => ({}),
    })

    const first = withOnConfig('first')
    const skipped: PaymentProvider = {
      key: 'skipped',
      initPayment: () => ({}),
    }
    const second = withOnConfig('second')
    const pluginConfig = { providers: [first, skipped, second] }
    const baseConfig = {
      collections: [{ slug: 'posts', fields: [] }],
    } as unknown as Config

    billingPlugin(pluginConfig)(baseConfig)

    expect(first.onConfig).toHaveBeenCalledTimes(1)
    expect(second.onConfig).toHaveBeenCalledTimes(1)
    expect(onConfigOrder).toEqual(['first', 'second'])
    expect(slugsAtCall.first).toEqual(
      expect.arrayContaining(['posts', 'payments', 'invoices', 'refunds']),
    )
    expect(slugsAtCall.second).toEqual(slugsAtCall.first)
  })
})
