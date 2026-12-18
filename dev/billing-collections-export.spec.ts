// `getBillingCollections`: another plugin, added after billing, finds the slugs billing
// registered, at config time and on the running instance.
import type { Config } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, describe, expect, test } from 'vitest'

import { billingPlugin, getBillingCollections, testProvider } from '../src/index'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const emptyConfig = (): Config => ({ collections: [] }) as unknown as Config

describe('getBillingCollections', () => {
  test('gives the default slugs to a plugin that runs after billing', () => {
    let seen: ReturnType<typeof getBillingCollections> = null
    const after = (config: Config): Config => {
      seen = getBillingCollections(config)
      return config
    }
    after(billingPlugin()(emptyConfig()))
    expect(seen).toEqual({ disabled: false, invoices: 'invoices', payments: 'payments', refunds: 'refunds' })
  })

  test('gives renamed slugs', () => {
    const config = billingPlugin({
      collections: { invoices: 'bills', payments: { slug: 'charges' }, refunds: { slug: 'returns' } },
    })(emptyConfig())
    expect(getBillingCollections(config)).toEqual({ disabled: false, invoices: 'bills', payments: 'charges', refunds: 'returns' })
  })

  test('says when billing is disabled', () => {
    expect(getBillingCollections(billingPlugin({ disabled: true })(emptyConfig()))?.disabled).toBe(true)
  })

  test('is null without billing, and keeps the host custom values', () => {
    expect(getBillingCollections(emptyConfig())).toBeNull()
    const config = billingPlugin()({ collections: [], custom: { mine: 1 } } as unknown as Config)
    expect(config.custom?.mine).toBe(1)
  })

  describe('on a running instance', () => {
    let destroy: (() => Promise<void>) | undefined
    afterAll(async () => {
      await destroy?.()
    })

    test('reads the same from payload', async () => {
      const config = await buildConfig({
        collections: [],
        db: testDatabaseAdapter({ name: 'billing-collections-export' }),
        email: testEmailAdapter,
        graphQL: { disable: true },
        plugins: [billingPlugin({ collections: { payments: 'charges' }, providers: [testProvider({ enabled: true })] })],
        secret: 'test-secret_key',
        typescript: { autoGenerate: false },
      })
      const payload = await getPayload({ config, key: 'billing-collections-export' })
      destroy = async () => {
        await payload.db.destroy?.()
      }
      expect(getBillingCollections(payload)).toEqual({ disabled: false, invoices: 'invoices', payments: 'charges', refunds: 'refunds' })
    })
  })
})
