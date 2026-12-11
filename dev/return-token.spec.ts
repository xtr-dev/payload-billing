import type { Payload } from 'payload'
import type { Payment } from '../src/plugin/types/payments'

import { rm } from 'fs/promises'

import config, { vitestSqlitePath } from '@payload-config'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { testProvider } from '../src/providers/test'
import { fillReturnToken, generateReturnToken } from '../src/utils/returnToken'

let payload: Payload

afterAll(async () => {
  await payload.db.destroy?.()
  await rm(`${vitestSqlitePath()}`, { force: true })
  await rm(`${vitestSqlitePath()}-wal`, { force: true })
  await rm(`${vitestSqlitePath()}-shm`, { force: true })
})

beforeAll(async () => {
  payload = await getPayload({ config })
})

describe('fillReturnToken', () => {
  test('replaces every {returnToken} with the payment token', () => {
    expect(fillReturnToken('https://shop.example/thanks/{returnToken}?t={returnToken}', { returnToken: 'abc' }))
      .toBe('https://shop.example/thanks/abc?t=abc')
  })

  test('leaves the URL alone without a placeholder or without a token', () => {
    expect(fillReturnToken('https://shop.example/thanks', { returnToken: 'abc' })).toBe('https://shop.example/thanks')
    expect(fillReturnToken('https://shop.example/{returnToken}', {})).toBe('https://shop.example/{returnToken}')
    expect(fillReturnToken(undefined, { returnToken: 'abc' })).toBeUndefined()
  })

  test('generates distinct 32-character hex tokens', () => {
    const a = generateReturnToken()
    const b = generateReturnToken()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(a).not.toBe(b)
  })
})

describe('returnToken on payment create', () => {
  test('sets a token and puts it in the redirect URL before the provider sees it', async () => {
    const payment = (await payload.create({
      collection: 'payments',
      data: {
        amount: 1500,
        currency: 'EUR',
        provider: 'test',
        redirectUrl: 'https://shop.example/thanks?t={returnToken}',
      } as any,
    })) as unknown as Payment

    expect(payment.returnToken).toMatch(/^[0-9a-f]{32}$/)
    expect(payment.redirectUrl).toBe(`https://shop.example/thanks?t=${payment.returnToken}`)

    // What a host's return page does with the token from the URL
    const found = await payload.find({
      collection: 'payments',
      where: { returnToken: { equals: payment.returnToken } },
    })
    expect(found.docs.map((doc) => doc.id)).toEqual([payment.id])
  })

  test('ignores a caller-supplied token and keeps the token fixed on update', async () => {
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 1500, currency: 'EUR', provider: 'test', returnToken: 'chosen-by-caller' } as any,
    })) as unknown as Payment

    expect(payment.returnToken).toMatch(/^[0-9a-f]{32}$/)

    const changed = (await payload.update({
      collection: 'payments',
      id: payment.id,
      data: { returnToken: 'changed' } as any,
    })) as unknown as Payment
    expect(changed.returnToken).toBe(payment.returnToken)

    const cleared = (await payload.update({
      collection: 'payments',
      id: payment.id,
      data: { returnToken: null } as any,
    })) as unknown as Payment
    expect(cleared.returnToken).toBe(payment.returnToken)
  })

  test('sets a token even without a redirect URL', async () => {
    const payment = (await payload.create({
      collection: 'payments',
      data: { amount: 1500, currency: 'EUR', provider: 'test' } as any,
    })) as unknown as Payment

    expect(payment.returnToken).toMatch(/^[0-9a-f]{32}$/)
  })
})

// Payments stored before the field existed have no token. The field is unique, and MongoDB's
// index for it is sparse: it skips documents without the field but not documents that hold an
// explicit null, so two of those collide. An update of such a payment must therefore leave the
// field absent, also when the caller sends it (the admin panel submits every field of the form).
describe('payments stored without a returnToken', () => {
  let sequence = 0
  const legacyPayment = async () =>
    (await payload.db.create({
      collection: 'payments',
      data: {
        amount: 1500,
        currency: 'EUR',
        provider: 'test',
        providerId: `test_pay_legacy_${process.pid}_${++sequence}`,
        status: 'pending',
        version: 1,
      },
    })) as unknown as Payment

  test('can all be updated, with or without the field in the update', async () => {
    const payments = [await legacyPayment(), await legacyPayment(), await legacyPayment()]

    for (const payment of payments) {
      const described = (await payload.update({
        id: payment.id,
        collection: 'payments',
        data: { description: 'Updated after the upgrade' } as any,
      })) as unknown as Payment
      expect(described.description).toBe('Updated after the upgrade')

      for (const sent of [null, '', 'chosen-by-caller']) {
        const updated = (await payload.update({
          id: payment.id,
          collection: 'payments',
          data: { description: `Sent ${JSON.stringify(sent)}`, returnToken: sent } as any,
        })) as unknown as Payment
        expect(updated.description).toBe(`Sent ${JSON.stringify(sent)}`)
        expect(updated.returnToken ?? null).toBeNull()
      }
    }

    // No payment was given a token, so none can be found by one
    const stored = await payload.find({
      collection: 'payments',
      where: { id: { in: payments.map((payment) => payment.id) } },
    })
    expect(stored.docs.map((doc) => (doc as unknown as Payment).returnToken ?? null)).toEqual([null, null, null])
  })
})

test('the test provider fills {returnToken} in its configured returnUrl', async () => {
  const provider = testProvider({
    enabled: true,
    baseUrl: 'https://shop.example',
    returnUrl: '/thanks/{returnToken}',
  })!
  const payment: any = { amount: 1234, currency: 'EUR', returnToken: 'tok123' }
  await provider.initPayment(null as any, payment)

  const endpointConfig: any = { endpoints: [] }
  provider.onConfig!(endpointConfig, {} as any)
  const uiEndpoint = endpointConfig.endpoints.find((e: any) => e.path === '/payload-billing/test/payment/:id')
  const res: Response = await uiEndpoint.handler({ url: `/api/payload-billing/test/payment/${payment.providerId}` })
  const html = await res.text()

  expect(html).toContain('https://shop.example/thanks/tok123')
  expect(html).not.toContain('{returnToken}')
})
