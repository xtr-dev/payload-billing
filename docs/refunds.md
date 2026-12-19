# Refunds

How to refund a payment, which function to call in which situation, and how the plugin keeps a
payment from being refunded for more than it is worth. The
[README](https://github.com/xtr-dev/payload-billing#refund-a-payment) has the short version.

On this page the **payment id** and the **refund id** are ids of Payload documents. The
**provider refund id** is the id the provider gave the refund, stored in `refund.providerId`
(`re_...` at Mollie, `test_re_...` for the test provider).

## Kinds of refund

A refund is a document in the `refunds` collection that belongs to one payment.

| Kind | How you create it | What the plugin does |
|---|---|---|
| Issued | `refundPayment(payload, { paymentId })` | Asks the provider to pay the money back. Mollie and the test provider only |
| Reserved | A refund document without `providerId` (admin panel, REST, `payload.create`) | Counts its amount against what can still be refunded. Nothing sends it until [refund jobs](#refund-jobs), `processRefund` or `processPendingRefunds` do |
| Recorded | A refund document with the provider refund id in `providerId`, or with `manual: true` | Stores it. No call to the provider |

The payment's status follows its `succeeded` refunds: `partially_refunded` while their sum is below
the payment's amount, `refunded` when it reaches it. An invoice that the payment paid stays `paid`.

## Which function to call

| Situation | Mollie, test provider | Stripe |
|---|---|---|
| Pay money back from your code | `refundPayment(payload, { paymentId })`, after your own transaction has committed | Refund in the Stripe dashboard or with the Stripe SDK. `refundPayment` throws |
| The refund must be saved together with your own writes, in one transaction | `payload.create({ collection: 'refunds', data, req })` and [refund jobs](#refund-jobs), or `processRefund(payload, refund.id)` after the commit | Not possible |
| Staff create refunds in the admin panel or over REST | Turn on [refund jobs](#refund-jobs). Without them, run `processPendingRefunds(payload)` from a cron | The create is refused, unless the refund is recorded (see below) |
| A refund is still `pending` after the provider could not be reached | `processPendingRefunds(payload)` from a cron, or the refund jobs sweep. For one refund: `processRefund(payload, refund.id)` | Does not occur |
| A refund is `processing` and no webhook reaches your site | Mollie: `syncOpenRefunds(payload)` from a cron, or the refund jobs sweep. Test provider: `POST /api/payload-billing/test/refund` | Does not occur |
| A refund was made in the provider's dashboard | Mollie: nothing, the next webhook creates the refund document. Without webhooks: `syncPaymentFromProvider(payload, paymentId)` | The `charge.refunded` webhook sets the payment's status; `syncPaymentFromProvider` does not read refunds. For a refund document, record it yourself |
| The money went back another way (bank transfer, cash) | Record it: `payload.create` with `manual: true` and `status: 'succeeded'` | The same |

What each function takes:

| Function | Takes | Does |
|---|---|---|
| `refundPayment(payload, args)` | `args.paymentId`: the payment id | Reserves a refund, checks it against the payment's other refunds and sends it |
| `processRefund(payload, refundId)` | The refund id | Checks and sends one `pending` refund |
| `processPendingRefunds(payload)` | | Runs `processRefund` for every `pending` refund without a `providerId` that is not `manual` |
| `syncPaymentRefunds(payload, payment)` | The payment document | Fetches the payment's refunds from the provider and creates or updates the refund documents. Mollie only: for other providers it returns `[]` |
| `syncOpenRefunds(payload)` | | Runs `syncPaymentRefunds` for every payment that has a `processing` refund with a `providerId` |

## Issue a refund

```typescript
import { refundPayment } from '@xtr-dev/payload-billing'

const refund = await refundPayment(payload, {
  paymentId: payment.id, // the payment id, not payment.providerId
  amount: 1000, // cents. Omit to refund everything still refundable
  reason: 'requested_by_customer', // or 'duplicate', 'fraudulent', 'other'
  description: 'Event sold out',
  idempotencyKey: `order-${order.id}-sold-out`, // optional, recommended. `order` is your own document
})

refund.status // 'processing' until Mollie has paid it out, then 'succeeded' or 'failed'
refund.providerId // the provider refund id, 're_...'
```

A payment is refundable while it is `succeeded` or `partially_refunded`, for its amount minus its
`pending`, `processing` and `succeeded` refunds.

**Check `refund.status` after the call.** A refund the provider refuses is returned as `failed`,
not thrown, so `try`/`catch` alone treats it as a success.

| Situation | Result |
|---|---|
| The payment is not refundable, or the amount is more than what is left | Throws an `Error`. Nothing is stored |
| The payment's provider cannot issue refunds (Stripe) | Throws an `Error`. Nothing is stored |
| The provider accepts | The refund, `processing` or `succeeded`, with its `providerId` |
| The provider refuses (a 4xx answer) | The refund, `failed`, with `failureReason` |
| The provider cannot be reached (network error, 5xx, 408, 429) | The refund, still `pending`. `processPendingRefunds` or the refund jobs sweep sends it later |
| Another refund of the same payment was reserved at the same moment and together they exceed the payment | The refund, `failed`, with a `failureReason` that starts with `Exceeds the refundable amount`. When both were reserved before either was checked, both fail. Call again for one of them |
| The `idempotencyKey` was used before for the same payment and amount | The refund from the first call. No second payout |
| The `idempotencyKey` was used before for another payment or amount | Throws an `Error` |

- **Call it after your own transaction has committed**, not from a hook of the request that is
  still saving your order. A payout cannot be rolled back. On Postgres there is also a deadlock:
  when your open transaction has changed the payment, the call waits for a row lock that your
  transaction holds, and never returns. No timeout ends it unless your database sets
  `lock_timeout`.
- **Pass an `idempotencyKey` derived from your own event**, such as an order id. It makes a retry
  of your code return the first refund instead of paying twice. Without one, a key is generated,
  which protects only the provider call.
- **Payload must read from the primary database**, see
  [What this needs from the database](#what-this-needs-from-the-database).

Mollie reports a refund's progress through the payment's webhook, and the plugin updates the refund
documents from it.

## Refund from the admin panel or REST

Creating a refund in the admin panel or over REST needs `create` access on the refunds collection,
which nobody has by default: set `collections.refunds.access`, see
[Access control](./configuration.md#access-control). `payload.create` from your own code needs
none.

A refund created under **Billing > Refunds**, over REST or with `payload.create`, without a
`providerId`, is only reserved. Turn on [refund jobs](#refund-jobs) to have it sent through
Payload's jobs queue, or call `processRefund(payload, refund.id)` yourself after the create has
committed.

Creating it is refused in the same cases in which `refundPayment` throws. The error is Payload's
`APIError` with status 400: over REST the refusal is answered with HTTP 400 and the reason, for
example `Refund amount 6000 exceeds the 5000 still refundable on payment 12`, and the admin panel
shows it.

A refund created or updated this way cannot say that it was paid out. For a caller of the API
(REST, GraphQL, the admin panel, the Local API with `overrideAccess: false`):

- `status: 'succeeded'` is refused with HTTP 400 at `status`, on create and on update, also with
  `manual` or a `providerId`. A refund created without a status is `pending`; it becomes
  `succeeded` when the provider reports it (after it was sent, or for a `providerId` you
  supplied, at the next webhook or `syncPaymentRefunds`).
- A refund that is `succeeded` keeps that status: changing it is refused with 400. Taking it
  away would make the payment refundable a second time.
- The `payment` of a refund cannot be changed after it is created (400).

Sending back the values the refund has is no change. A pending refund can still be set to
`canceled` or `failed` (which releases its amount), and `manual` can be set or cleared, by
whoever may update refunds. Your own code (the Local API with default access) is not held to
these rules, and `context: { billingAllowStatusBack: true }` lifts them for one call with
`overrideAccess: false`. To let some staff mark a refund as paid out by hand in the admin
panel, set that context for them in a `beforeOperation` hook on the collection:

```typescript
billingPlugin({
  collections: {
    refunds: {
      extend: (collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          beforeOperation: [
            ...(collection.hooks?.beforeOperation ?? []),
            ({ args, req }) => {
              if (req.user?.role === 'finance') {
                req.context.billingAllowStatusBack = true
              }
              return args
            },
          ],
        },
      }),
    },
  },
})
```

## Record a refund made elsewhere

For a refund that already happened, such as one made in the Stripe dashboard, store it with the
provider refund id:

```typescript
await payload.create({
  collection: 'refunds',
  data: {
    payment: payment.id,
    amount: 1000,
    currency: payment.currency,
    providerId: 're_from_stripe',
    status: 'succeeded',
    reason: 'requested_by_customer',
  },
})
// The payment becomes 'partially_refunded', or 'refunded' for the full amount
```

This is for your own code: over the API, `status: 'succeeded'` is refused (see
[Refund from the admin panel or REST](#refund-from-the-admin-panel-or-rest)).

A refund with a `providerId` is stored as given. The plugin does not check the id with the
provider, the amount against the payment, or the payment's status, and `status` is `pending`
unless you pass one. Pass `status: 'succeeded'` for a refund that has been paid out.

The amount is not held to what the payment has left, because what the provider paid out is a
fact to record and not a request to judge: the webhook and sync code store the refunds a provider
reports in this same way, and refusing one would lose it. Such a refund is stored with the amount
that was reported. Its [tax](#the-tax-in-a-refund) stops at what the payment has left.

`amount` is a whole number of at least 1 and at most 9,007,199,254,740,991, for every kind of
refund; anything else is refused with status 400. It cannot be changed after the refund is
created: an update with another `amount` is refused with status 400. To correct a refund, cancel
it or record a second one.

For a refund without a provider refund id, or one you want to hold back, set `manual: true` (the
**Manual** checkbox in the admin sidebar). The plugin never sends a manual refund and never asks
the provider about it.

Its amount and the payment's status are checked as for a reserved refund,
and it counts against the refundable amount while it is `pending`, `processing` or `succeeded`.
Clearing `manual` on a pending refund releases it to be sent. Anyone who can update refunds can do
that, so if not all staff may pay out refunds, restrict `manual` and `providerId` with field
access through `collections.refunds.extend`.

## The tax in a refund

A refund stores how much of its `amount` is tax:

- `taxAmount`: the tax part in cents.
- `taxBreakdown`: the refunded amount per tax rate, as rows of `netAmount` and `taxAmount`, in the
  form of the invoice's [breakdown](./invoices.md#the-stored-breakdown).

The plugin fills both when the refund is created, from the invoice that the refunded payment is
linked to. The refunds of a payment together return exactly the tax that the payment paid, per
rate, in however many parts the payment is refunded. For refunds that are created at the same
moment this depends on the database, see
[Refunds created at the same moment](#refunds-created-at-the-same-moment).

- **The invoice has a breakdown.** The refund is spread over the invoice's rates in proportion to
  what each rate has left after the earlier refunds of the payment, in whole cents that add up to
  the refund. Within a rate, the tax part is in proportion to the tax that rate has left. The
  first refund is therefore split in the proportions of the invoice, and the refund that returns
  the last of the payment gets exactly what is left in every row.
- **The invoice has one tax figure** (no rates on its lines, or a `taxAmount` you supplied). The
  same is done with that one figure, and `taxBreakdown` is empty.
- **The payment has no invoice.** Both stay empty.

A refund of 94.52 for an invoice of 189.04 with rows of 114.09 at 21%, 51.38 at 9% and 23.57 at
0% is split 57.05 / 25.69 / 11.78, of which 9.90 and 2.12 are tax: `taxAmount` is 1202. A second
refund of the other 94.52 gets the rest, 57.04 / 25.69 / 11.79 with 9.90 and 2.12 tax, and the
two together are the invoice's rows to the cent.

What counts as an earlier refund: every refund of the same payment that is `pending`,
`processing` or `succeeded` when the new one is created. A refund that failed or was canceled
took nothing. If a refund fails after a later one was created, the later one keeps the split it
got, and the sum over the remaining refunds can then be off by the failed refund's part. A
refund from before refunds had a tax split (it has no `taxAmount`) counts as if it had been
split by this rule at the time.

**A payment that is not for the invoice's amount.** What a payment paid of the invoice's tax is
its proportional part of every row. A payment of half the invoice paid half of each row, and its
refunds return that half. What a payment paid above the invoice's amount carries no tax and is
in no row: the rows of a refund of such a payment add up to less than its `amount`.

**A refund above what the payment has left.** It is stored (see
[Record a refund made elsewhere](#record-a-refund-made-elsewhere)), and it carries the tax that
is left and no more. A refund after that carries no tax.

To record another split, pass `taxAmount` (and `taxBreakdown` if you have one) when you create the
refund document. The plugin then calculates nothing, and checks what you pass. It refuses, with
status 400 and the field in the error:

- a `taxAmount`, or a row's `netAmount` or `taxAmount`, that is not a whole number from 0;
- a row's `rate` that is not a percentage from 0 to 100 with at most four decimals;
- rows whose `taxAmount` do not add up to the refund's `taxAmount` (with rows and no `taxAmount`,
  the plugin fills in their sum);
- a `taxAmount` above the refund's `amount`, or rows that add up to more than it;
- a `taxBreakdown` that is not a list of rows;
- text in one of these figures that is not a plain number (`"1,5"`), as for
  [the amounts of an invoice](./invoices.md#amounts).

Your split is not compared with the invoice: a `taxAmount` above the tax the invoice has is
stored as you pass it.

A later refund of the same payment counts yours with the split you gave it: with your rows when
you passed rows, and otherwise with your `taxAmount`, divided over the invoice's rates the way
the plugin would have divided that refund itself. A row never goes below zero, so later refunds
carry no tax once yours have taken all of it.
`refundPayment` takes no tax arguments; a refund it creates always follows the invoice.

The plugin settles the split when the refund is created and does not change it afterwards, and
the `amount` it belongs to cannot be changed. You can still correct `taxAmount` and
`taxBreakdown` in an update; they are checked in the same way.

### Refunds created at the same moment

A refund's split is what is left after the earlier refunds, so two refunds of one payment must
not be calculated at the same moment: each would miss the other, both would be split as the
first refund, and together they would return more tax than the invoice has. The plugin keeps
them apart while it creates a refund of a payment that has an invoice. How depends on the
database:

| Database | Two refunds of one payment at the same moment |
|---|---|
| Postgres at the default isolation level, `read committed` | The second waits until the first is committed, also when another server handles it, and counts it. The plugin writes the payment's row, with the values it already has, which locks the row for that time; reads of the payment are not held up |
| Postgres with `transactionOptions: { isolationLevel: 'repeatable read' }` or `'serializable'` | The second waits in the same way, but at these levels it cannot see the first refund afterwards, so Postgres ends its transaction with a serialization failure. From there it goes as on a MongoDB replica set below: the plugin's own calls try again by themselves and then count the first refund, and a `payload.create` or REST request of your own is answered with status 503 and the same message; nothing of it is stored. See [Postgres above the default isolation level](#postgres-above-the-default-isolation-level) |
| MongoDB as a replica set | MongoDB ends the second request's transaction, on whichever server it runs. `refundPayment`, `processRefund`, the sweeps and the webhook's refund sync then try again by themselves. A `payload.create` or REST request of your own is answered with status 503 and "Another refund of this payment was being stored at the same moment. Try again."; nothing of it is stored. To make the two collide, creating a refund writes the payment's `updatedAt` |
| SQLite, and MongoDB without a replica set | Within one server process the refunds of a payment take turns: the second starts when the first is stored. If the first fails after its split was calculated, the second waits 5 seconds at most. Two server processes on one database are not kept apart; there the two refunds can still both be split as the first |

A split you supply yourself is stored as you pass it and takes no part in this.

`calculateRefundTax`, exported from the main entry, is the same calculation without a database:

```typescript
import { calculateRefundTax } from '@xtr-dev/payload-billing'

const split = calculateRefundTax(9452, invoice, {
  // What the payment paid. Leave it out when the payment was for the invoice's amount.
  paymentAmount: payment.amount,
  // The refunds of the payment so far, oldest first, without failed and canceled ones.
  earlierRefunds: [{ amount: 9452, taxAmount: 1202, taxBreakdown: firstRefund.taxBreakdown }],
})
// { taxAmount: 1202, taxBreakdown: [...] }, or null for an invoice without an amount
```

It throws a `RangeError` for a refund amount, payment amount or earlier refund amount that is
not a whole number from 0.

## Refund hooks

The plugin's `hooks` option holds refund hooks only. They are separate from Payload's collection
hooks.

```typescript
billingPlugin({
  hooks: {
    onRefundSucceeded: async ({ refund, payment, payload, req }) => { /* tell the buyer */ },
    onRefundFailed: async ({ refund, payment, payload, req }) => { /* alert staff: refund.failureReason */ },
    onRefundStatusChange: async ({ refund, previousStatus }) => {},
  },
})
```

| Hook | Called when |
|---|---|
| `onRefundStatusChange` | A refund is created (`previousStatus` is `null`) or its status changes |
| `onRefundSucceeded` | A refund reaches `succeeded` |
| `onRefundFailed` | A refund reaches `failed` |

Each receives `{ refund, previousStatus, payment, payload, req }`. `payment` is the refunded
payment at depth 0, or `null` when it no longer exists. `refund.metadata` is yours to fill, for
example with the order lines being refunded, and is there in every hook.

- A hook runs once per change of status, however the refund was changed: `refundPayment`, a
  webhook, the admin panel, REST.
- **It runs before the refund's transaction commits.** On a database with transactions, an email
  sent from the hook can go out for a refund that is rolled back afterwards. Queue a Payload job
  with the `req` you receive, as in
  [Run work when a payment is paid](./payments.md#run-work-when-a-payment-is-paid), and send the
  email from the job.
- An error thrown by a hook is logged and the refund is kept. One case differs: when the error
  comes from a Payload call the hook made with that `req`, Payload has already rolled the
  transaction back, and the whole request fails.

## Refund jobs

`refundJobs` sends reserved refunds through
[Payload's jobs queue](https://payloadcms.com/docs/jobs-queue/overview). It is off by default.

```typescript
billingPlugin({
  refundJobs: true, // or { queue: 'billing', sweepSchedule: '*/5 * * * *' }
})
```

| Option | Type | Default | |
|---|---|---|---|
| `queue` | `string` | `'default'` | The queue both tasks run in. Your `jobs.autoRun` entry, or your call to `/api/payload-jobs/run`, has to name the same queue |
| `sweepSchedule` | `string \| false` | `'*/5 * * * *'` | Cron for the sweep task. With `false` the task is registered without a schedule and runs only when you queue it: `payload.jobs.queue({ task: REFUND_SWEEP_TASK_SLUG, input: {} })` |

It registers two tasks:

- `billingProcessRefund` (`REFUND_TASK_SLUG`) sends one refund. It is queued, in the same
  transaction, when a refund is created without a `providerId` or when `manual` is cleared on a
  pending refund. `refundPayment` sends its refund itself and queues nothing.
- `billingRefundSweep` (`REFUND_SWEEP_TASK_SLUG`) runs `processPendingRefunds` and then
  `syncOpenRefunds`: it sends refunds left `pending` when the provider could not be reached, and
  asks the provider about refunds that are still `processing`.

**Your app has to run the queue**, or refunds stay `pending`. Use `jobs.autoRun` on a long-running
server, or call `GET /api/payload-jobs/run` from a cron on serverless hosting. Both also queue the
scheduled sweep.

The option adds Payload's `payload-jobs` collection, and `payload-job-stats` for the schedule, so
create and run a migration on Postgres and SQLite.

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
next read.

That holds for a single primary at read committed or stronger. It does not hold for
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
payment. When syncing one payment throws, for example because the provider does not answer, the
error is logged and the run continues with the next payment. It resolves with
`{ synced, failed }`: the refunds it synced, and for each payment it could not sync
`{ paymentId, error }`. Those refunds are still `processing`, so the next run polls them again.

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
  `updatedAt`. On Postgres at the default isolation level, `read committed`, a second request
  waits for the first and then sees its refund. On MongoDB, and on Postgres at `repeatable read`
  or `serializable`, the database ends the second request's transaction; the plugin's own calls
  run it again, and that run sees both refunds.
- **Without transactions**, the request derives the status again after writing it, until what is
  stored matches the refunds.

## Postgres above the default isolation level

Payload's Postgres adapter runs each request in a transaction at `read committed` unless you set
`transactionOptions: { isolationLevel: 'repeatable read' }` or `'serializable'`. At those levels
a transaction keeps reading the database as it was when its first statement ran, so a request
that waited for another refund of the same payment does not see that refund afterwards.
Postgres ends such a transaction when it writes a row that was changed in the meantime, with a
serialization failure (SQLSTATE 40001). Nothing of the ended transaction is stored.

The plugin makes two refunds of one payment meet on the payment's row, both when they are
created and when they settle, and answers the failure by trying again:

- `refundPayment`, `processRefund`, the sweeps and the webhook's refund sync wait briefly and
  try again, up to ten times, as they do for a write conflict on MongoDB. The new attempt runs
  in a new transaction and sees what the other request committed. A deadlock that Postgres
  resolves by ending one transaction (SQLSTATE 40P01) is answered in the same way.
- A refund request of your own over REST that Postgres ended is answered with status
  503 and a message that ends in "Try again." Send it again. A `payload.create` or
  `payload.update` of your own throws: an error with `status: 503` when the two refunds met
  while the refund was being created, the database's own error (`cause.code` is `'40001'`)
  otherwise.
- The verify step of [Reserve, verify, send](#reserve-verify-send) reads outside any
  transaction and is not affected: the provider is never asked for more than the payment.

Measured on Postgres 16 with two and four server processes refunding 40 payments at the same
instant, a half or a quarter of the payment each, at `repeatable read` and at `serializable`:
every refund `succeeded`, the splits of each payment add up to the invoice's tax per rate, and
every payment ends `refunded`. A call took 70 to 170 ms at the median, against 50 to 120 ms at
the default level. With four processes sending refunds that together exceed the payment, one
refund per payment succeeded and the provider was asked for that one only.

At `serializable` Postgres also ends transactions that only read what another one wrote, so a
call needs more attempts there: with four processes the slowest call took 1.9 seconds, where
`repeatable read` stayed under 0.7. A call that uses up its ten attempts throws the database's
error.

If the provider had been asked by then, the refund is stored as `pending` and
`processPendingRefunds` or the refund jobs settle it; the provider is not asked to pay twice,
because the retry carries the refund's idempotency key. The invoice counter has a cost of its
own at these levels, see
[What each database guarantees](./invoices.md#what-each-database-guarantees). The default level
needs no retries for either.

Use `serializable` only with Payload 3.95 or newer. At that level Postgres can also refuse a
transaction at the moment it is committed, and Payload's Postgres adapter before 3.95 does not
pass that failure on: the operation returns its document as if it was stored. `refundPayment`
then looks for a refund that was never written and throws `NotFound`. `repeatable read` and the
default level are not affected, because there Postgres refuses at a statement, not at the commit.

## Write conflicts on MongoDB

On a MongoDB replica set, two requests that write the same payment or refund at the same moment
collide, and MongoDB aborts one with a write conflict. `refundPayment`, `processRefund`, the sweeps
and the webhook's refund sync wait briefly and try again, up to ten times. Parallel `refundPayment`
calls with one idempotency key all return the same refund, and a provider's answer is stored even
when another refund of the payment settles at that moment.

Your own writes are not retried: a `payload.update` on a payment or refund, or a refund recorded
with `payload.create`, can fail with a write conflict. Repeat the request. Creating a refund of a
payment that has an invoice writes to that payment in every status (see
[Refunds created at the same moment](#refunds-created-at-the-same-moment)) and is answered with
status 503 when it collides; creating a `pending` or `processing` refund of a payment without an
invoice does not write to the payment and does not collide.
