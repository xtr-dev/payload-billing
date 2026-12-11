import type { Payload } from 'payload'

import config, { vitestSqlitePath } from '@payload-config'
import { rm } from 'fs/promises'
import { configToJSONSchema, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

let payload: Payload

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  await payload.db.destroy?.()
  // The config gives every vitest process its own throwaway sqlite; remove it and the sidecar
  // files so runs do not accumulate temp files.
  await rm(`${vitestSqlitePath()}`, { force: true })
  await rm(`${vitestSqlitePath()}-wal`, { force: true })
  await rm(`${vitestSqlitePath()}-shm`, { force: true })
})

const invoiceData = {
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
  billingAddress: { line1: '1 Example Street', city: 'Example City', postalCode: '1234AB', country: 'NL' },
  items: [{ description: 'Test item', quantity: 1, unitAmount: 1000 }],
}

// `status` has a default on all three collections, so a create does not have to pass it. The
// types Payload generates for a host follow the field's `required` flag, not its default, and
// demanded `status` on every create as long as the field was marked required.
describe('status of payments, invoices and refunds', () => {
  test.each(['payments', 'invoices', 'refunds'])(
    'is not among the required properties of the generated %s type',
    (slug) => {
      const schema = configToJSONSchema(payload.config)
      const definition = schema.definitions?.[slug] as { required?: string[] } | undefined

      expect(definition).toBeDefined()
      expect(definition?.required ?? []).not.toContain('status')
    },
  )

  test('gets its default when a create leaves it out', async () => {
    const invoice = await payload.create({ collection: 'invoices', data: invoiceData as any })
    const payment = await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test' } as any,
    })

    expect(invoice.status).toBe('draft')
    expect(payment.status).toBe('pending')
  })

  test.each([
    ['null', null],
    ['an empty string', ''],
    ['a value that is no option', 'bogus'],
  ])('cannot be set to %s', async (_name, status) => {
    const invoice = await payload.create({ collection: 'invoices', data: invoiceData as any })
    const payment = await payload.create({
      collection: 'payments',
      data: { amount: 1000, currency: 'EUR', provider: 'test' } as any,
    })

    await expect(
      payload.update({ collection: 'invoices', id: invoice.id, data: { status } as any }),
    ).rejects.toMatchObject({ name: 'ValidationError' })
    await expect(
      payload.update({ collection: 'payments', id: payment.id, data: { status } as any }),
    ).rejects.toMatchObject({ name: 'ValidationError' })

    expect((await payload.findByID({ collection: 'invoices', id: invoice.id })).status).toBe('draft')
    expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('pending')
  })

  test('of a refund is validated the same way', async () => {
    const field = payload.collections.refunds.config.flattenedFields.find((candidate) => candidate.name === 'status')
    const validate = (field as any).validate as (value: unknown, options: unknown) => Promise<string | true> | string | true
    const options = { ...field, req: { t: (key: string) => key } }

    expect(await validate('succeeded', options)).toBe(true)
    expect(await validate(null, options)).toEqual(expect.any(String))
    expect(await validate('bogus', options)).toEqual(expect.any(String))
  })
})
