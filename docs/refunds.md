# How refunds are issued

This page explains what `refundPayment`, `processRefund` and the refund sweeps do to keep a payment
from being refunded for more than it is worth, and what that asks of your setup. The
[README](https://github.com/xtr-dev/payload-billing#refund-a-payment) covers how to use them.

## Reserve, verify, send

A refund the plugin sends goes through three steps.

1. **Reserve.** The refund document is created with status `pending` and committed. Creating it
   already rejects what clearly cannot be refunded: a payment that is not `succeeded` or
   `partially_refunded`, a provider that cannot issue refunds, another currency than the
   payment's, or an amount above what is left after the payment's pending, processing and
   succeeded refunds. This first check reads and then writes, so by itself it cannot stop two
   refunds made at the same moment.
2. **Verify.** `processRefund` adds up every other pending, processing or succeeded refund of the
   payment. If those plus this refund exceed the payment's amount, this refund is stored as
   `failed` with a `failureReason` that starts with `Exceeds the refundable amount`,
   `onRefundFailed` is called, and the provider is never asked.
3. **Send.** The provider is asked to pay, and its answer is stored on the refund.

`refundPayment` does all three. A refund document created another way (admin panel, REST,
`payload.create`) stops after step 1 until `processRefund`, `processPendingRefunds` or the
`refundJobs` tasks run steps 2 and 3.

Of two refunds reserved at the same moment that together exceed the payment, the one that verifies
later sees the other's committed reservation, so at least one fails. When both verify after both
have committed, both fail. No money has moved in that case: call `refundPayment` again for the one
you want.

## What this needs from the database

The verify step uses no transactions and no locks. It needs a committed write to be visible to the
next read. That holds for a single primary at read committed or stronger. It does not hold for
lagging read replicas or MongoDB reads from secondaries: there, two simultaneous refunds can both
pass verification and both be paid. Point Payload at the primary.

At most 1000 refunds of one payment are counted.

## Why these functions take no `req`

`refundPayment`, `processRefund` and `processPendingRefunds` work on committed data only. The
reservation has to be visible to other requests before the provider is asked to pay, and a payout
cannot be rolled back, so the provider's answer is stored in a write of its own.

- Call them after your own transaction has committed. Called inside an open transaction, the
  refund would be paid even if that transaction rolls back afterwards.
- On Postgres, a call made while your open transaction has changed the payment being refunded
  waits for a row lock your transaction holds, and never returns.
- `processRefund` does not find a refund that was created in a transaction that is still open.

To make a refund part of your own transaction, create the refund document with your `req`
(`payload.create({ collection: 'refunds', data, req })`) and turn on `refundJobs`. The job is
written in the same transaction and sends the refund once that transaction has committed. Without
`refundJobs`, call `processRefund` after the commit.

## Idempotency

Every refund the plugin sends has an `idempotencyKey`: the one you passed, or a generated UUID.

- `refundPayment` with a key that already exists returns that refund and does not create a second
  one, also when several calls with the same key run at the same time. The key is unique in the
  refunds collection, and the call that loses the race picks up the winner's refund.
- A key reused for another payment, or for another amount, throws.
- The key is sent to Mollie as the `Idempotency-Key` header and stored in the Mollie refund's
  metadata. Before creating a refund at Mollie, the plugin looks for an existing Mollie refund
  with that key, because the header protects only for a limited time.
- The test provider derives its refund id from the key, so the same refund always gets the same
  provider id.

A job and the sweep, or a webhook and a retry, can therefore process the same refund without
paying twice.

## Provider errors

| The provider answers | The refund becomes |
|---|---|
| Accepted | `processing` or `succeeded`, with `providerId` |
| A 4xx status other than 408 and 429 | `failed`, with the provider's message (at most 300 characters) as `failureReason` |
| A network error, 5xx, 408 or 429 | stays `pending`, with the message as `failureReason`, for a later run |
| The provider has no `refundPayment`, or is no longer in the config | `failed` |

`processPendingRefunds` goes through every `pending`, non-manual refund without a `providerId`,
oldest first. When processing one of them throws, for example on a database error, the error is
logged, that refund stays `pending` for the next run, and the run continues with the next refund.
`syncOpenRefunds` polls only refunds that are `processing` and have a `providerId`, once per
payment.

## Refund statuses

A refund's status only moves forward: `pending`, then `processing`, then `succeeded`, `failed` or
`canceled`. A late or repeated webhook that reports an earlier state changes nothing. Mollie's
`queued`, `pending` and `processing` map to `processing`, and `refunded` to `succeeded`.

When Mollie reports a refund the plugin does not know, such as one made in the Mollie dashboard, a
refund document is created for it. A known refund is matched by its provider id first, then by its
idempotency key.

A `manual` refund is never sent and never polled. A manual refund with a `providerId` is still
updated when the payment's webhook or `syncPaymentRefunds` reports that refund.

## The payment's status

A payment that is `succeeded`, `partially_refunded` or `refunded` gets its status from the sum of
its `succeeded` refunds whenever a refund enters or leaves `succeeded`: `refunded` when the sum
reaches the payment's amount, `partially_refunded` when it is above zero, `succeeded` when it is
zero. Mollie keeps reporting a refunded payment as `paid`. The webhook does not set such a payment
back to `succeeded`.

Refunds of one payment that succeed at the same moment are all counted:

- **In a transaction**, the request that settles a refund writes the payment first, touching only
  `updatedAt`. On Postgres a second request waits for the first and then sees its refund. This
  relies on the default isolation level, read committed. On MongoDB the second request is aborted
  with a write conflict.
- **Without transactions**, the request derives the status again after writing it, until what is
  stored matches the refunds.

## Write conflicts on MongoDB

On a MongoDB replica set, two requests that write the same payment or refund at the same moment
collide, and MongoDB aborts one with a write conflict. `refundPayment`, `processRefund`, the sweeps
and the webhook's refund sync wait briefly and try again, up to six times. Parallel `refundPayment`
calls with one idempotency key all return the same refund, and a provider's answer is stored even
when another refund of the payment settles at that moment.

Your own writes are not retried: a `payload.update` on a payment or refund, or a refund recorded
with `payload.create` as `succeeded`, can fail with a write conflict. Repeat the request. Creating
a refund as `pending` or `processing` does not write to its payment and does not collide.
