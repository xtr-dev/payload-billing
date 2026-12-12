import type { CollectionBeforeChangeHook, CollectionConfig, Payload } from 'payload'

import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import type { PaymentProvider } from '../src/index'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { getPluginLogger } from '../src/utils/logger'
import { databaseAdapter, usesTransactions } from './helpers/databaseAdapter'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

// A provider of the host's own, registered under a key the plugin does not ship. It records
// every payment it was asked to start, which is what these tests look at: a call recorded for a
// create that was refused is a payment at the provider without a document.
const startedAtBank: string[] = []
let nextBankId: string | undefined
const bankProvider: PaymentProvider = {
  key: 'bank',
  initPayment: (_payload, payment) => {
    payment.providerId = nextBankId ?? `bank_${startedAtBank.length}_${process.pid}_${Date.now()}`
    nextBankId = undefined
    startedAtBank.push(payment.providerId)
    return payment
  },
}

// A host field with a rule of its own, to show that the check before the provider call covers
// fields the host added and not only the plugin's.
const orderRefField = {
  name: 'orderRef',
  type: 'text' as const,
  validate: (value: null | string | undefined) => (value === 'invalid' ? 'Unknown order reference' : true),
}

// A required host field that a host hook fills in.
const costCentreField = { name: 'costCentre', type: 'text' as const, required: true }
const fillCostCentre: CollectionBeforeChangeHook = ({ data }) => {
  data.costCentre = data.costCentre || 'CC-1'
  return data
}

const instances: Array<{ payload: Payload; sqlitePath: string }> = []

const startPayload = async (name: string, extend: (collection: CollectionConfig) => CollectionConfig) => {
  // Own sqlite file per instance so parallel spec files cannot SQLITE_BUSY each other.
  const sqlitePath = path.join(os.tmpdir(), `payload-billing-${name}-${process.pid}.sqlite`)
  const config = await buildConfig({
    collections: [],
    db: databaseAdapter({ name, sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: { payments: { extend } },
        providers: [testProvider({ enabled: true }), bankProvider],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  const payload = await getPayload({ config, key: name })
  instances.push({ payload, sqlitePath })
  return payload
}

let payload: Payload
let payloadWithLateHook: Payload

beforeAll(async () => {
  // The plugin's hook is the last collection hook here, so nothing can change the data between
  // its check and Payload's own validation.
  // The provider field is extended the way hosts had to before the plugin listed custom keys
  // itself: the host appends its own option for the key.
  payload = await startPayload('payment-create-validation', (collection) => ({
    ...collection,
    fields: [
      ...collection.fields.map((field) =>
        field.type === 'select' && field.name === 'provider'
          ? { ...field, options: [...field.options, { label: 'Bank transfer', value: 'bank' }] }
          : field,
      ),
      orderRefField,
    ],
  }))
  // Here a host hook runs after the plugin's and fills a required field.
  payloadWithLateHook = await startPayload('payment-create-validation-late-hook', (collection) => ({
    ...collection,
    fields: [...collection.fields, orderRefField, costCentreField],
    hooks: {
      ...collection.hooks,
      beforeChange: [...(collection.hooks?.beforeChange ?? []), fillCostCentre],
    },
  }))
}, 60_000)

afterAll(async () => {
  for (const { payload: instance, sqlitePath } of instances) {
    try {
      await instance.db.destroy?.()
    } finally {
      await Promise.all([
        rm(sqlitePath, { force: true }),
        rm(`${sqlitePath}-wal`, { force: true }),
        rm(`${sqlitePath}-shm`, { force: true }),
      ])
    }
  }
})

beforeEach(() => {
  startedAtBank.length = 0
  nextBankId = undefined
})

const countPayments = async (instance: Payload, description: string) =>
  (await instance.count({ collection: 'payments', where: { description: { equals: description } } })).totalDocs

describe('a payment whose provider is a custom one', () => {
  test('is stored under the custom provider key', async () => {
    const payment = await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'bank' } as any,
    })

    expect(payment.provider).toBe('bank')
    expect(payment.providerId).toBe(startedAtBank[0])
    expect(startedAtBank).toHaveLength(1)
  })

  test('lists the custom provider key among the options of the provider field', () => {
    const field = payload.collections.payments.config.fields.find(
      (candidate) => 'name' in candidate && candidate.name === 'provider',
    ) as { options: Array<{ label: string; value: string }> }

    // Once, although this host also added the key itself, and with the host's label.
    expect(field.options).toEqual([
      { label: 'Stripe', value: 'stripe' },
      { label: 'Mollie', value: 'mollie' },
      { label: 'Test', value: 'test' },
      { label: 'Bank transfer', value: 'bank' },
    ])

    const lateHookField = payloadWithLateHook.collections.payments.config.fields.find(
      (candidate) => 'name' in candidate && candidate.name === 'provider',
    ) as { options: Array<{ label: string; value: string }> }
    expect(lateHookField.options.at(-1)).toEqual({ label: 'bank', value: 'bank' })
  })
})

describe('a create that fails validation', () => {
  test.each([
    ['a status that is not an option', { status: 'bogus' }, 'status'],
    ['a missing required field', { currency: undefined }, 'currency'],
    ['an amount below the minimum', { amount: -5 }, 'amount'],
    ['a host field that fails its own validation', { orderRef: 'invalid' }, 'orderRef'],
  ])('with %s does not start a payment at the provider', async (_name, override, path) => {
    const description = `refused-${path}`

    const error: any = await payload
      .create({
        collection: 'payments',
        data: { amount: 1000, currency: 'EUR', description, provider: 'bank', ...override } as any,
      })
      .then(
        () => undefined,
        (reason) => reason,
      )

    // The same error Payload's own validation gives: a ValidationError naming the field.
    expect(error?.name).toBe('ValidationError')
    expect(error.status).toBe(400)
    expect(error.data.errors.map((entry: { path: string }) => entry.path)).toEqual([path])
    expect(startedAtBank).toEqual([])
    expect(await countPayments(payload, description)).toBe(0)
  })

  test('still refuses a plugin field when a host hook runs after the plugin hook', async () => {
    await expect(
      payloadWithLateHook.create({
        collection: 'payments',
        data: { amount: 1000, currency: 'EUR', provider: 'bank', status: 'bogus' } as any,
      }),
    ).rejects.toMatchObject({ name: 'ValidationError' })

    expect(startedAtBank).toEqual([])
  })
})

describe('a host hook that runs after the plugin hook', () => {
  test('can still fill a required host field: the create is not refused early', async () => {
    const payment = (await payloadWithLateHook.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'bank' } as any,
    })) as any

    expect(payment.costCentre).toBe('CC-1')
    expect(payment.providerId).toBe(startedAtBank[0])
  })
})

describe('a create that fails after the provider was called', () => {
  // With transactions the plugin sees the rollback. Without them (SQLite here) a failed insert
  // through the Local API leaves no trace the plugin could hook into; the REST and GraphQL
  // routes are covered by the collection's afterError hook, tested below.
  test.runIf(usesTransactions)('logs the provider payment that was left without a document', async () => {
    const errorLog = vi.spyOn(getPluginLogger(payload), 'error')
    try {
      nextBankId = `bank_duplicate_${process.pid}`
      await payload.create({ collection: 'payments', data: { amount: 1000, currency: 'EUR', provider: 'bank' } as any })

      // `providerId` is unique, so the insert of a second payment with the same id fails, after
      // the provider was called for it.
      nextBankId = `bank_duplicate_${process.pid}`
      errorLog.mockClear()
      await expect(
        payload.create({ collection: 'payments', data: { amount: 2000, currency: 'EUR', provider: 'bank' } as any }),
      ).rejects.toThrow()

      const lines = errorLog.mock.calls.map((call) => String(call[0]))
      expect(lines.filter((line) => line.includes(`bank_duplicate_${process.pid}`) && line.includes('bank'))).toHaveLength(1)
    } finally {
      errorLog.mockRestore()
    }
  })

  test('logs nothing for a create that was stored', async () => {
    const errorLog = vi.spyOn(getPluginLogger(payload), 'error')
    try {
      await payload.create({ collection: 'payments', data: { amount: 1000, currency: 'EUR', provider: 'bank' } as any })
      expect(errorLog).not.toHaveBeenCalled()
    } finally {
      errorLog.mockRestore()
    }
  })

  test.runIf(!usesTransactions)(
    'the afterError hook logs the provider payment when a REST create failed after the provider call',
    async () => {
      const errorLog = vi.spyOn(getPluginLogger(payload), 'error')
      try {
        const { hooks } = payload.collections.payments.config
        const context: Record<string, unknown> = {}
        const req = { context, payload, t: ((key: string) => key) as any } as any
        // Field defaults are applied before the collection hooks run, so `status` is set here.
        const data: Record<string, unknown> = { amount: 1000, currency: 'EUR', provider: 'bank', status: 'pending' }
        nextBankId = `bank_rest_${process.pid}`

        // What Payload does for a REST create whose insert fails: the collection's beforeChange
        // hooks run, the database refuses the insert, and the route's error handler calls the
        // collection's afterError hooks with the request's context.
        for (const hook of hooks.beforeChange) {
          await hook({ collection: payload.collections.payments.config, context, data, operation: 'create', req })
        }
        expect(errorLog).not.toHaveBeenCalled()
        for (const hook of hooks.afterError) {
          await hook({ collection: payload.collections.payments.config, context, error: new Error('insert failed'), req } as any)
        }

        const lines = errorLog.mock.calls.map((call) => String(call[0]))
        expect(lines.filter((line) => line.includes(`bank_rest_${process.pid}`))).toHaveLength(1)

        // Reported once: a second error on the same request does not repeat it.
        for (const hook of hooks.afterError) {
          await hook({ collection: payload.collections.payments.config, context, error: new Error('again'), req } as any)
        }
        expect(errorLog).toHaveBeenCalledTimes(1)
      } finally {
        errorLog.mockRestore()
      }
    },
  )
})
