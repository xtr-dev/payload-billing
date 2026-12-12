import type { refundPayment, RefundPaymentArgs } from '../src/index'
import type { Id, Payment, Refund } from '../src/plugin/types/index'
import type { StripeProviderConfig } from '../src/providers/stripe'

import { describe, expectTypeOf, test } from 'vitest'

// These assertions are checked by `pnpm typecheck`; at runtime they are no-ops. They pin the
// exported document types to `Id` (string | number) so hosts on MongoDB (string ids) and on SQL
// adapters (number ids) can use them without casting.
describe('exported document types', () => {
  test('Refund ids and relations use Id', () => {
    expectTypeOf<Refund['id']>().toEqualTypeOf<Id>()
    expectTypeOf<Refund['payment']>().toEqualTypeOf<Id | Payment>()
  })

  test('Payment.refunds is a join result whose entries use Id', () => {
    type Refunds = NonNullable<Payment['refunds']>
    expectTypeOf<NonNullable<Refunds['docs']>[number]>().toEqualTypeOf<Id | Refund>()
    expectTypeOf<Refunds['hasNextPage']>().toEqualTypeOf<boolean | undefined>()
  })
})

describe('StripeProviderConfig', () => {
  test('still accepts the deprecated, ignored webhookUrl so existing configs keep compiling', () => {
    expectTypeOf<{ secretKey: string; webhookUrl: string }>().toExtend<StripeProviderConfig>()
  })
})

describe('RefundPaymentArgs', () => {
  test('is exported from the main entry and is the second argument of refundPayment', () => {
    expectTypeOf<Parameters<typeof refundPayment>[1]>().toEqualTypeOf<RefundPaymentArgs>()
    expectTypeOf<{ paymentId: Id }>().toExtend<RefundPaymentArgs>()
  })
})
