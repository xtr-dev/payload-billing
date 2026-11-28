import type { Payload } from 'payload'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Payment } from '../src/index'
import { testFailingOnPostgres } from './helpers/knownPostgresDefects'

let payload: Payload

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  // payload@3.37 has no payload.destroy(); closing the db adapter is what releases the process
  await payload.db.destroy?.()
  // The config gives every vitest process its own throwaway sqlite (@see vitestSqlitePath);
  // remove it (plus any wal/shm a crashed worker left) so runs do not accumulate temp files
  await rm(`${vitestSqlitePath()}`, { force: true })
  await rm(`${vitestSqlitePath()}-wal`, { force: true })
  await rm(`${vitestSqlitePath()}-shm`, { force: true })
})

describe('billing plugin integration', () => {
  test('registers the payments, invoices and refunds collections', () => {
    expect(payload.collections['payments']).toBeDefined()
    expect(payload.collections['invoices']).toBeDefined()
    expect(payload.collections['refunds']).toBeDefined()
  })

  test('honours the extend option on the invoices collection', () => {
    // dev/payload.config.ts passes collections.invoices.extend adding a customMessage field
    const fields = payload.collections['invoices'].config.fields
    expect(fields.some((field) => 'name' in field && field.name === 'customMessage')).toBe(true)
  })

  test('creating a payment runs the test provider and stores its session data', async () => {
    // dev/payload-types.ts is stale (generated before checkoutUrl existed and with a required
    // status), so creates cast data like dev/seed.ts does and results assert against the
    // plugin's own published Payment type
    const payment = (await payload.create({
      collection: 'payments',
      data: {
        provider: 'test',
        amount: 1999,
        currency: 'EUR',
        description: 'Integration test payment',
      } as any,
    })) as unknown as Payment

    expect(payment.status).toBe('pending')
    expect(payment.providerId).toMatch(/^test_pay_/)
    // The dev config sets customUiRoute: '/test-payment', so checkout must point there
    expect(payment.checkoutUrl).toContain(`/test-payment/${payment.providerId}`)
    expect(payment.providerData).toMatchObject({ provider: 'test' })
  })

  test('uppercases the currency code before storing it', async () => {
    const payment = (await payload.create({
      collection: 'payments',
      data: {
        provider: 'test',
        amount: 500,
        currency: 'usd',
      } as any,
    })) as unknown as Payment
    expect(payment.currency).toBe('USD')
  })

  test('refuses a fractional amount', async () => {
    await expect(
      payload.create({
        collection: 'payments',
        data: {
          provider: 'test',
          amount: 10.5,
          currency: 'EUR',
        } as any,
      }),
    ).rejects.toThrow(/integer/i)
  })

  test('refuses a provider that is not registered', async () => {
    // stripe is a valid select option but no stripe provider is configured in dev/payload.config.ts
    await expect(
      payload.create({
        collection: 'payments',
        data: {
          provider: 'stripe',
          amount: 500,
          currency: 'EUR',
        } as any,
      }),
    ).rejects.toThrow(/not found/i)
  })

  // The invoice's hook updates the payment from outside the transaction that is creating the invoice.
  testFailingOnPostgres('links a payment back to an invoice created with payment set', async () => {
    const payment = await payload.create({
      collection: 'payments',
      data: {
        provider: 'test',
        amount: 1000,
        currency: 'EUR',
      } as any,
    })

    const invoice = await payload.create({
      collection: 'invoices',
      data: {
        customerInfo: {
          name: 'Invoice payment link customer',
          email: 'invoice-payment-link@example.com',
        },
        billingAddress: {
          line1: '1 Example Street',
          city: 'Example City',
          postalCode: '1234AB',
          country: 'NL',
        },
        items: [
          {
            description: 'Invoice payment link item',
            quantity: 1,
            unitAmount: 1000,
          },
        ],
        payment: payment.id,
      } as any,
    })

    const linkedPayment = await payload.findByID({
      collection: 'payments',
      id: payment.id,
    })

    expect(
      linkedPayment.invoice && typeof linkedPayment.invoice === 'object'
        ? linkedPayment.invoice.id
        : linkedPayment.invoice,
    ).toBe(invoice.id)
  })
})
