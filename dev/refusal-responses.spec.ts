// What a caller is told when the plugin turns a request down on purpose: an amount that is not
// in cents, a refund of a payment that was never paid, a discount above the subtotal.
//
// These refusals used to be plain errors, which Payload answers over REST (and so in the admin
// panel) with HTTP 500 and "Something went wrong.", keeping the reason in the server log. They
// are answered 400 with the reason now. The cases that are refused, and the sentences they are
// refused with, are the same as before: the Local API assertions here use the messages hosts
// may already match on. A failure the caller cannot fix (a host callback that throws) is still
// a 500 without details.
//
// Own database: the config adds a Stripe provider, a customers collection and an extractor.
import type { CollectionSlug, Payload } from 'payload'

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APIError, buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Payment } from '../src/index'

import { billingPlugin, refundPayment } from '../src/index'
import { createInvoicesCollection } from '../src/collections/invoices'
import { testProvider } from '../src/providers/test'
import { stripeProvider } from '../src/providers/stripe'
import { validateProductionUrl } from '../src/providers/utils'
import { databaseAdapter } from './helpers/databaseAdapter'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const sqlitePath = path.join(os.tmpdir(), `payload-billing-refusal-responses-${process.pid}.sqlite`)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

let payload: Payload
let token: string
let sequence = 0

beforeAll(async () => {
  const config = await buildConfig({
    collections: [
      staffUsers,
      {
        slug: 'customers',
        fields: [
          { name: 'name', type: 'text' },
          { name: 'email', type: 'email' },
        ],
      },
    ],
    db: databaseAdapter({ name: 'refusal-responses', sqliteUrl: `file:${sqlitePath}` }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: withStaffWrites(),
        customerInfoExtractor: (customer) => {
          if (customer.name === 'Broken') {
            throw new Error('extractor reads a field that is not there')
          }
          return { name: customer.name, email: customer.email }
        },
        customerRelationSlug: 'customers',
        providers: [
          testProvider({ enabled: true }),
          // No webhook secret: no endpoint is registered and nothing here calls Stripe
          stripeProvider({ secretKey: 'sk_test_not_a_real_key' }),
        ],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config })

  const email = `staff-${process.pid}@example.com`
  await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as any })
  token = (await payload.login({ collection: 'users', data: { email, password: 'test-password' } })).token as string
})

afterAll(async () => {
  try {
    await payload.db.destroy?.()
  } finally {
    await Promise.all([
      rm(sqlitePath, { force: true }),
      rm(`${sqlitePath}-wal`, { force: true }),
      rm(`${sqlitePath}-shm`, { force: true }),
    ])
  }
})

/** A REST create as a signed-in admin user, which is also what the admin panel sends. */
const post = (collection: string, body: Record<string, unknown>) =>
  handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api/${collection}`, {
      body: JSON.stringify(body),
      headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
      method: 'POST',
    }),
  })

interface ErrorBody {
  errors: Array<{ data?: { errors?: Array<{ message: string; path: string }> }; message: string }>
}

/**
 * Asserts that the same create is refused both ways: over REST with HTTP `status` and the
 * reason in the body (plus the field the admin panel should mark, when there is one), and
 * through the Local API with an error that carries the status and the unchanged message.
 */
const expectRefused = async (
  collection: string,
  body: Record<string, unknown>,
  message: RegExp | string,
  { path: field, status = 400 }: { path?: string; status?: number } = {},
) => {
  const response = await post(collection, body)
  const answered = (await response.json()) as ErrorBody
  expect(response.status, JSON.stringify(answered)).toBe(status)
  expect(answered.errors).toHaveLength(1)
  expect(answered.errors[0]?.message).toMatch(message)
  expect(answered.errors[0]?.message).not.toBe('Something went wrong.')
  if (field) {
    expect(answered.errors[0]?.data?.errors).toEqual([{ message: answered.errors[0]?.message, path: field }])
  }

  const error: unknown = await payload
    .create({ collection: collection as CollectionSlug, data: body as any })
    .then(() => null, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  expect(error).toBeInstanceOf(APIError)
  expect((error as APIError).status).toBe(status)
  expect((error as APIError).message).toMatch(message)
}

const countOf = async (collection: string) =>
  (await payload.count({ collection: collection as CollectionSlug })).totalDocs

/** A payment of `provider` in `status`, stored below the hooks so no provider is called. */
const storedPayment = async (provider: 'stripe' | 'test', status: Payment['status'], amount = 5000) =>
  (await payload.db.create({
    collection: 'payments',
    data: {
      amount,
      currency: 'EUR',
      provider,
      providerId: `${provider}_refusal_${process.pid}_${++sequence}`,
      returnToken: randomUUID(),
      status,
      version: 1,
    },
  })) as unknown as Payment

const invoiceBody = (over: Record<string, unknown> = {}) => ({
  currency: 'EUR',
  customerInfo: { name: 'Refusal', email: 'refusal@example.com' },
  items: [{ description: 'Item', quantity: 2, unitAmount: 1000 }],
  ...over,
})

describe('a payment the plugin refuses to create', () => {
  test.each([
    ['an amount that is not a whole number of cents', { amount: 10.5 }, 'Amount must be an integer (in cents)', 'amount'],
    ['a currency that is no ISO 4217 code', { currency: 'EU1' }, 'Currency must be a valid ISO 4217 code', 'currency'],
    ['a provider that is not configured', { provider: 'mollie' }, 'Provider mollie not found.', 'provider'],
    [
      'an amount above what a provider accepts',
      { amount: 100_000_000_000 },
      'Invalid amount: must be a non-negative integer within reasonable limits',
      'amount',
    ],
  ])('answers 400 with the reason for %s', async (_name, over, message, field) => {
    const before = await countOf('payments')
    await expectRefused('payments', { amount: 5000, currency: 'EUR', provider: 'test', ...over }, message, { path: field })
    expect(await countOf('payments')).toBe(before)
  })
})

describe('a refund the plugin refuses to create', () => {
  test('answers 400 with the reason for each rule of the refund check', async () => {
    const pending = await storedPayment('test', 'pending')
    const paid = await storedPayment('test', 'succeeded')
    const refunded = await storedPayment('test', 'refunded')
    const atStripe = await storedPayment('stripe', 'succeeded')
    const before = await countOf('refunds')

    await expectRefused('refunds', { amount: 10.5, currency: 'EUR', payment: paid.id }, 'Amount must be an integer (in cents)', {
      path: 'amount',
    })
    await expectRefused('refunds', { amount: 1000, currency: 'EU1', payment: paid.id }, 'Currency must be a valid ISO 4217 code', {
      path: 'currency',
    })
    await expectRefused(
      'refunds',
      { amount: 1000, currency: 'EUR', payment: pending.id },
      `Payment ${pending.id} is pending; only a succeeded payment can be refunded`,
      { path: 'payment' },
    )
    await expectRefused(
      'refunds',
      { amount: 1000, currency: 'EUR', payment: refunded.id },
      `Payment ${refunded.id} is already fully refunded`,
      { path: 'payment' },
    )
    await expectRefused(
      'refunds',
      { amount: 1000, currency: 'USD', payment: paid.id },
      'Refund currency USD does not match payment currency EUR',
      { path: 'currency' },
    )
    await expectRefused(
      'refunds',
      { amount: 5001, currency: 'EUR', payment: paid.id },
      `Refund amount 5001 exceeds the 5000 still refundable on payment ${paid.id}`,
      { path: 'amount' },
    )
    await expectRefused(
      'refunds',
      { amount: 1000, currency: 'EUR', payment: atStripe.id },
      /^Provider "stripe" cannot issue refunds; create the refund with the provider's refund id/,
    )

    expect(await countOf('refunds')).toBe(before)
  })

  test('a refund without a payment gets Payload\'s own validation answer, not a crash', async () => {
    for (const body of [{ amount: 1000, currency: 'EUR' }, { amount: 1000, currency: 'EUR', payment: null }]) {
      const response = await post('refunds', body)
      const answered = (await response.json()) as ErrorBody
      expect(response.status, JSON.stringify(answered)).toBe(400)
      expect(answered.errors[0]?.data?.errors?.map((error) => error.path)).toContain('payment')
    }
  })

  test('refundPayment rejects with the same messages, as an error that carries the status', async () => {
    const pending = await storedPayment('test', 'pending')
    const error: unknown = await refundPayment(payload, { paymentId: pending.id }).then(() => null, (reason: unknown) => reason)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(`Payment ${pending.id} is pending; only a succeeded payment can be refunded`)
    expect((error as APIError).status).toBe(400)
  })
})

describe('an invoice the plugin refuses to create', () => {
  test('answers 400 with the reason', async () => {
    const before = await countOf('invoices')

    await expectRefused('invoices', invoiceBody({ discountAmount: 2001 }), 'Discount cannot exceed the invoice subtotal', {
      path: 'discountAmount',
    })
    await expectRefused('invoices', invoiceBody({ currency: 'EU1' }), 'Currency must be a valid ISO 4217 code', {
      path: 'currency',
    })
    await expectRefused(
      'invoices',
      invoiceBody({ customerInfo: { name: 'No email' } }),
      'Either select a customer or provide customer information',
    )

    expect(await countOf('invoices')).toBe(before)
  })

  // MongoDB has no foreign keys, so there the lookup is the only thing that notices
  test('answers 400 for a customer that does not exist', async () => {
    const customer = await payload.create({
      collection: 'customers' as CollectionSlug,
      data: { name: 'Gone', email: 'gone@example.com' } as any,
    })
    await payload.delete({ id: customer.id, collection: 'customers' as CollectionSlug })

    await expectRefused('invoices', invoiceBody({ customer: customer.id, customerInfo: undefined }), 'The selected customer does not exist', {
      path: 'customer',
    })
  })

  test('still answers 500 without details when the host extractor throws', async () => {
    const customer = await payload.create({
      collection: 'customers' as CollectionSlug,
      data: { name: 'Broken', email: 'broken@example.com' } as any,
    })

    const response = await post('invoices', invoiceBody({ customer: customer.id, customerInfo: undefined }))
    expect(response.status).toBe(500)
    expect(((await response.json()) as ErrorBody).errors[0]?.message).toBe('Something went wrong.')

    await expect(
      payload.create({ collection: 'invoices', data: invoiceBody({ customer: customer.id, customerInfo: undefined }) as any }),
    ).rejects.toThrow('Failed to extract customer information')
  })

  test('without a customer collection, a missing name or email is refused with status 400', async () => {
    const collection = createInvoicesCollection({})
    const beforeValidate = collection.hooks!.beforeValidate![0]!

    // The hook is asynchronous (it may look up row ids), so the refusal is a rejection.
    let error: unknown
    try {
      await beforeValidate({ data: { customerInfo: { name: 'No email' } } } as any)
    } catch (thrown) {
      error = thrown
    }
    expect(error).toBeInstanceOf(APIError)
    expect((error as APIError).status).toBe(400)
    expect((error as APIError).message).toBe('Customer name and email are required')
  })
})

describe('provider URL checks in production', () => {
  const inProduction = (run: () => void) => {
    const previous = process.env.NODE_ENV
    // @ts-expect-error NODE_ENV is typed read-only by Next's ambient types
    process.env.NODE_ENV = 'production'
    try {
      run()
    } finally {
      // @ts-expect-error see above
      process.env.NODE_ENV = previous
    }
  }

  test('a redirect URL the caller can send is refused with 400; a configured-only URL stays a plain error', () => {
    inProduction(() => {
      let refused: unknown
      try {
        validateProductionUrl('http://localhost:3000/thanks', 'Redirect', 'redirectUrl')
      } catch (thrown) {
        refused = thrown
      }
      expect(refused).toBeInstanceOf(APIError)
      expect((refused as APIError).status).toBe(400)
      expect((refused as APIError).message).toBe('Redirect URL cannot use localhost in production')

      let failed: unknown
      try {
        validateProductionUrl(undefined, 'Webhook')
      } catch (thrown) {
        failed = thrown
      }
      expect(failed).toBeInstanceOf(Error)
      expect(failed).not.toBeInstanceOf(APIError)
      expect((failed as Error).message).toBe('Webhook URL is required for production')
    })
  })
})
