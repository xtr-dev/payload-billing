import { beforeEach, describe, expect, test, vi } from 'vitest'

import { createInvoicesCollection } from '../src/collections/invoices'

const createPayload = () => {
  const logger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }

  return {
    // The hooks ask the database adapter whether the request is in a transaction. This one
    // keeps no transactions, like SQLite by default.
    db: {},
    findByID: vi.fn(),
    logger: {
      child: vi.fn(() => logger),
    },
    update: vi.fn(),
  } as any
}

// Marking an invoice paid says nothing about its linked payment: only the payment's provider
// (webhook or sync), the test endpoints or an explicit update of the payment settle it. Up to
// 0.9.x the invoice hook moved a pending or processing payment to `succeeded`, which made a
// provider payment refundable that the provider had never collected.
describe('invoice afterChange hook when an invoice is marked paid', () => {
  const hook = createInvoicesCollection({}).hooks!.afterChange![0] as any

  const runHook = async (paymentStatus: string) => {
    const payload = createPayload()
    payload.findByID.mockResolvedValue({ id: 'pay1', status: paymentStatus })

    await hook({
      doc: { id: 'inv1', payment: 'pay1', status: 'paid' },
      operation: 'update',
      previousDoc: { status: 'open' },
      req: { payload },
    })

    return payload
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  test.each(['pending', 'processing', 'succeeded', 'failed', 'canceled', 'refunded', 'partially_refunded'])(
    'neither reads nor writes its %s payment',
    async (paymentStatus) => {
      const payload = await runHook(paymentStatus)

      expect(payload.findByID).not.toHaveBeenCalled()
      expect(payload.update).not.toHaveBeenCalled()
    },
  )
})
