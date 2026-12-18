// A process that loads the plugin (a seed script, a migration, a job worker) should not get
// info lines that report nothing a reader has to act on: the logger's own set-up, the test
// provider's start and one line per created invoice. Those lines are debug, so they show with
// PAYLOAD_BILLING_LOG_LEVEL=debug and stay out of a host logging at info.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const lines: Array<{ level: number; msg?: string; plugin?: string }> = []
let payload: Payload

const pluginInfoLines = () =>
  lines.filter((line) => line.plugin === '@xtr-dev/payload-billing' && line.level === 30).map((line) => line.msg)

beforeAll(async () => {
  delete process.env.PAYLOAD_BILLING_LOG_LEVEL
  const config = await buildConfig({
    collections: [],
    db: testDatabaseAdapter({ name: 'quiet-start' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    logger: {
      destination: {
        write(line: string) {
          lines.push(JSON.parse(line))
        },
      } as never,
      options: { level: 'info' },
    },
    plugins: [billingPlugin({ providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'quiet-start' })
})

afterAll(async () => {
  await payload.db.destroy?.()
})

// The plugin does log one info line at start on purpose: the advice about the default access
// of its collections, which a host has to act on. Only the lines without information are checked.
test('starting Payload with the plugin and the test provider logs neither the logger set-up nor the provider start at info', () => {
  const info = pluginInfoLines()
  expect(info.some((msg) => msg?.includes('Logger initialized'))).toBe(false)
  expect(info.some((msg) => msg?.includes('Test payment provider initialized'))).toBe(false)
})

test('creating an invoice logs no info line', async () => {
  lines.length = 0
  await payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
      currency: 'EUR',
      customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
      items: [{ description: 'Item', quantity: 1, unitAmount: 1000 }],
    } as never,
  })
  expect(pluginInfoLines().some((msg) => msg?.includes('Invoice created'))).toBe(false)
})
