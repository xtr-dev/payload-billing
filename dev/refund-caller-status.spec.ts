// A refund that is `succeeded` says the money went back, and the plugin marks its payment
// refunded for it. The plugin stores that status itself when the provider reports the refund;
// the host's own code can store it to record a refund made another way. A caller of the API
// cannot: nothing shows that a provider paid anything, and whoever may create refunds could
// otherwise mark any payment refunded, or make a refunded payment refundable again by taking
// the status away.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'
import { restClient } from './helpers/restClient'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'

type Doc = { id: number | string } & Record<string, any>

let payload: Payload
let rest: Awaited<ReturnType<typeof restClient>>

beforeAll(async () => {
  const config = await buildConfig({
    collections: [staffUsers],
    db: testDatabaseAdapter({ name: 'refund-caller-status' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [billingPlugin({ collections: withStaffWrites(), providers: [testProvider({ enabled: true })] })],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'refund-caller-status' })
  rest = await restClient(payload)
})

afterAll(async () => {
  await payload?.db.destroy?.()
})

const paidPayment = async (amount = 5000) =>
  (await payload.create({
    collection: 'payments',
    data: { amount, currency: 'EUR', provider: 'test', providerId: `test_pay_${Date.now()}_${Math.random()}`, status: 'succeeded' } as never,
  })) as unknown as Doc

const readPayment = (id: number | string) => payload.findByID({ id, collection: 'payments', depth: 0 }) as unknown as Promise<Doc>
const readRefund = (id: number | string) => payload.findByID({ id, collection: 'refunds', depth: 0 }) as unknown as Promise<Doc>
const refundsOf = async (id: number | string) => (await payload.find({ collection: 'refunds', where: { payment: { equals: id } } })).docs as unknown as Doc[]
const message = (response: { body: { errors?: { message: string }[] } }) => response.body.errors?.[0]?.message ?? ''

const user = async () => {
  const found = (await payload.find({ collection: 'users', limit: 1 })).docs[0] as unknown as Doc
  return { ...found, collection: 'users' } as never
}

/** A refund kept as a record, which nothing sends to the provider. */
const recordedRefund = async (payment: Doc, status: string, amount = 5000) =>
  (await payload.create({ collection: 'refunds', data: { amount, currency: 'EUR', manual: true, payment: payment.id, status } as never })) as unknown as Doc

describe('a refund created by a caller of the API', () => {
  test('cannot be created as succeeded, with or without manual or a provider id, and the payment stays as it is', async () => {
    const payment = await paidPayment()
    for (const extra of [{}, { manual: true }, { providerId: `re_made_up_${Date.now()}` }]) {
      const created = await rest('POST', '/refunds?depth=0', { amount: 5000, currency: 'EUR', payment: payment.id, reason: 'other', status: 'succeeded', ...extra })
      expect(created.status).toBe(400)
      expect(message(created)).toContain('succeeded')
    }
    expect(await refundsOf(payment.id)).toHaveLength(0)
    expect((await readPayment(payment.id)).status).toBe('succeeded')

    await expect(
      payload.create({
        collection: 'refunds',
        data: { amount: 5000, currency: 'EUR', manual: true, payment: payment.id, status: 'succeeded' } as never,
        overrideAccess: false,
        user: await user(),
      }),
    ).rejects.toMatchObject({ status: 400 })
    expect((await readPayment(payment.id)).status).toBe('succeeded')
  })

  test('is stored as pending when it names no status, and as a manual record', async () => {
    const payment = await paidPayment()
    const created = await rest('POST', '/refunds?depth=0', { amount: 2000, currency: 'EUR', manual: true, payment: payment.id })
    expect(created.status).toBe(201)
    expect(created.body.doc?.status).toBe('pending')
    expect((await readPayment(payment.id)).status).toBe('succeeded')
  })
})

describe('a refund updated by a caller of the API', () => {
  test('cannot be moved to succeeded', async () => {
    const payment = await paidPayment()
    for (const from of ['pending', 'processing', 'failed', 'canceled']) {
      const refund = await recordedRefund(payment, from)
      const updated = await rest('PATCH', `/refunds/${refund.id}?depth=0`, { status: 'succeeded' })
      expect(updated.status).toBe(400)
      expect((await readRefund(refund.id)).status).toBe(from)
      await payload.update({ id: refund.id, collection: 'refunds', data: { status: 'canceled' } as never })
    }
    expect((await readPayment(payment.id)).status).toBe('succeeded')
  })

  test('cannot be taken out of succeeded, which would make the payment refundable again', async () => {
    const payment = await paidPayment()
    const refund = await recordedRefund(payment, 'succeeded')
    expect((await readPayment(payment.id)).status).toBe('refunded')

    for (const to of ['failed', 'canceled', 'pending']) {
      const updated = await rest('PATCH', `/refunds/${refund.id}?depth=0`, { status: to })
      expect(updated.status).toBe(400)
    }
    expect((await readRefund(refund.id)).status).toBe('succeeded')
    expect((await readPayment(payment.id)).status).toBe('refunded')
  })

  test('cannot be moved to another payment', async () => {
    const payment = await paidPayment()
    const other = await paidPayment()
    const refund = await recordedRefund(payment, 'succeeded')

    const updated = await rest('PATCH', `/refunds/${refund.id}?depth=0`, { payment: other.id })
    expect(updated.status).toBe(400)
    const stored = await readRefund(refund.id)
    expect(String(typeof stored.payment === 'object' ? stored.payment.id : stored.payment)).toBe(String(payment.id))
  })

  test('saves when the whole document is sent back unchanged, and can be canceled while pending', async () => {
    const payment = await paidPayment()
    const done = await recordedRefund(payment, 'succeeded', 1000)
    const { id: _id, createdAt: _createdAt, ...fields } = (await rest('GET', `/refunds/${done.id}?depth=0`)).body as Doc
    const saved = await rest('PATCH', `/refunds/${done.id}?depth=0`, { ...fields, description: 'checked' })
    expect(saved.status).toBe(200)
    expect((await readRefund(done.id)).status).toBe('succeeded')

    const waiting = await recordedRefund(payment, 'pending', 1000)
    const canceled = await rest('PATCH', `/refunds/${waiting.id}?depth=0`, { status: 'canceled' })
    expect(canceled.status).toBe(200)
    expect((await readPayment(payment.id)).status).toBe('partially_refunded')
  })
})

describe("the host's own code", () => {
  test('records a succeeded refund, takes one back, and can allow both for a call with the access of a user', async () => {
    const payment = await paidPayment()
    const refund = await recordedRefund(payment, 'succeeded')
    expect((await readPayment(payment.id)).status).toBe('refunded')
    await payload.update({ id: refund.id, collection: 'refunds', data: { status: 'canceled' } as never })
    expect((await readPayment(payment.id)).status).toBe('succeeded')

    const allowed = (await payload.create({
      collection: 'refunds',
      context: { billingAllowStatusBack: true },
      data: { amount: 5000, currency: 'EUR', manual: true, payment: payment.id, status: 'succeeded' } as never,
      overrideAccess: false,
      user: await user(),
    })) as unknown as Doc
    expect(allowed.status).toBe('succeeded')
    expect((await readPayment(payment.id)).status).toBe('refunded')
  })
})
