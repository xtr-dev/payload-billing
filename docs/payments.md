# Payments

How a payment's status is set, how to find a payment on your return page, how to run your own work
when a payment is paid, and what to do when a webhook was missed, when an invoice is paid twice,
or when a payment is never paid. The
[README](https://github.com/xtr-dev/payload-billing#readme) covers setup.

Two ids appear on this page. The **payment id** is the id of the Payload document (`payment.id`).
The **provider payment id** is the id the provider gave the payment, stored in
`payment.providerId`: `tr_...` at Mollie, `pi_...` at Stripe, `test_pay_...` for the test provider.

## Fields of a new payment

| Field | Required | Notes |
|---|---|---|
| `provider` | Yes | `'test'`, `'mollie'`, `'stripe'` or the `key` of a [provider of your own](./providers.md#custom-providers). The provider must be in `providers`, otherwise the create throws `Provider <key> not found.` |
| `amount` | Yes | Integer of at least 1, in the currency's smallest unit: cents for EUR and USD, whole units for a currency without decimals such as JPY. At most 99,999,999,999 |
| `currency` | Yes | A current ISO 4217 code. Stored in upper case |
| `status` | In TypeScript | Defaults to `pending`, but Payload's generated types ask for it. Pass `'pending'` |
| `description` | No | Sent to the provider. For Stripe at most 1000 characters |
| `redirectUrl` | No | Where the customer goes after paying. Falls back to the provider's `redirectUrl` (Mollie) or `returnUrl` (Stripe, test provider) option |
| `invoice` | No | The invoice this payment pays |
| `metadata` | No | Yours. An object is also sent to Stripe as the PaymentIntent's metadata |

These are the only values the plugin sends to the provider. There is no field for a Mollie payment
method or locale, or for a Stripe customer or receipt email.

An invalid amount or currency and an unknown provider make `payload.create` throw Payload's
`APIError` with status 400, and no document is stored. Over REST the create is answered with HTTP
400 and the reason, for example `Amount must be an integer (in cents)`, and the admin panel shows
it at the field.

An error from the provider (wrong API key, network failure, a URL the provider refuses) makes
`payload.create` throw that error. Over REST it is answered with HTTP 500 and Payload's generic
message; the reason is in the server log.

### What happens on create

The provider is called while the payment is created, from a `beforeChange` hook of the payments
collection. In order:

1. The plugin checks the amount, the currency and the provider, and sets `returnToken`.
2. The plugin validates the payment's fields the way Payload does after its hooks. A create that
   fails here throws Payload's `ValidationError` (HTTP 400) and nothing is started at the
   provider. This covers fields you added with `collections.payments.extend`.
3. The provider is called and fills in `providerId`, `checkoutUrl` and `providerData`.
4. Payload runs the remaining hooks, validates the fields itself and inserts the document.

Three things follow from running the validation in step 2:

- Field-level `beforeChange` hooks on the payments collection run twice for a create: once in
  step 2 on a copy of the data, and once in step 4. Keep them free of side effects.
- When you add a collection-level `beforeChange` hook after the plugin's, it may still change the
  data, so step 2 then refuses only for the plugin's own fields. An invalid field of yours is
  caught in step 4, after the provider call. A `beforeValidate` hook, or a `beforeChange` hook
  placed before the plugin's, does not have this effect.
- A draft, on a payments collection you gave drafts, is not checked in step 2.

A create can still fail in step 4: the database refuses the insert or is unreachable, or a hook
throws. The payment started in step 3 then exists at the provider without a document, a webhook
for it is ignored, and the plugin cannot cancel it because providers have no cancel call. The
plugin logs an error that names the provider and the provider payment id:

```text
[Payments Collection] Payment tr_7UhSN1zuXS was started at provider mollie, but its payment document was not stored: the create failed after the provider call. ...
```

On a database with transactions the error is logged when the create's transaction is rolled back.
On a database without them (SQLite by default, MongoDB without a replica set) it is logged for a
failed REST or GraphQL request, through the collection's `afterError` hook. A Local API create
that fails after step 3 on such a database is not logged.

## Statuses

`Payment.status` is one of `pending`, `processing`, `succeeded`, `failed`, `canceled`, `refunded`
and `partially_refunded`. Each provider's own statuses map onto these:

| Test scenario outcome | Mollie payment status | Stripe webhook event | Stripe PaymentIntent status, read by `syncPaymentFromProvider` | `Payment.status` |
|---|---|---|---|---|
| `paid` | `paid` | `payment_intent.succeeded` | `succeeded` | `succeeded` |
| `failed` | `failed` | `payment_intent.payment_failed` | `requires_payment_method` with a `last_payment_error`; a status not listed here | `failed` |
| `cancelled`, `expired` | `canceled`, `expired` | `payment_intent.canceled` | `canceled` | `canceled` |
| `pending` | `open`, `pending`, `authorized` | `payment_intent.amount_capturable_updated` | `requires_payment_method` without an error, `requires_confirmation`, `requires_action`, `requires_capture` | `pending` |
| | a status not listed above | | `processing` | `processing` |
| | | `charge.refunded`, full amount | | `refunded` |
| | | `charge.refunded`, part of the amount | | `partially_refunded` |

The webhook and `syncPaymentFromProvider` share one mapping for Stripe. Stripe has no failed
status: after a declined attempt the PaymentIntent is back in `requires_payment_method` and keeps
the error in `last_payment_error` until the customer tries again. The webhook knows the attempt
failed from the event's type, and `syncPaymentFromProvider` from that error.

### A form saved after the provider's message

An admin who has a payment's form open while the provider reports that the payment succeeded
holds a form with `status: 'pending'` in it. Saving it does not set the payment back, for
callers of the API (REST, GraphQL, the admin panel, the Local API with `overrideAccess: false`):

- An update that sends another `updatedAt` than the stored one, older or later, is refused
  with a 409, "This payment was changed after you opened it. Reload it and make your change
  again". The admin panel's form sends `updatedAt` with every save.
- A payment that is `succeeded`, `partially_refunded` or `refunded` is set to a status outside
  those three, or has its `invoice` emptied, only by an update that sends the payment's
  current `updatedAt`. Without it the update is refused with a 400. A bulk update that sets a
  status without `updatedAt` cannot do it; one that sends an `updatedAt` changes only a payment
  whose stored `updatedAt` is exactly that value. While an invoice records the payment, its
  `invoice` cannot be emptied at all, see [One payment, one invoice](#one-payment-one-invoice).

- The `invoice` and the `amount` of a payment that is `succeeded`, `partially_refunded` or
  `refunded` cannot be changed, with or without `updatedAt`: the update is refused with a 400.
  They record which invoice the money was collected for and how much it was. This includes
  giving an invoice to such a payment that has none. Sending back the values the payment has
  is no change, so the admin panel's form, which sends every field, saves as before.
- A payment that is `refunded` or `partially_refunded` is not set back to `succeeded` when
  one of its refunds went through (a refund with status `succeeded`), for a part of the amount
  or all of it: 400. A payment whose refunds all failed or were canceled can be set back.

Your own code through the Local API is not held to any of this, and neither are the plugin's
own writes. With `overrideAccess: false`, pass `context: { billingAllowStatusBack: true }` to
allow it for one update. The same rules protect a paid invoice, see
[A form saved after the payment](./invoices.md#a-form-saved-after-the-payment).

### When a payment marks its invoice paid

A payment looks at its invoice, and marks it paid when it covers it, at these moments only:

| What happens | Invoice settled |
|---|---|
| The payment is created as `succeeded`, or an update changes its status to `succeeded` (any caller) | Yes |
| The plugin stores a provider's report that the payment succeeded: a webhook, `syncPaymentFromProvider`, the expiry job's check, the test provider's checkout. Also when the payment already was `succeeded` (a webhook delivered again) | Yes |
| Any other update of a payment that already is `succeeded`: a description, the whole form saved from the admin panel, `status: 'succeeded'` sent again over REST or by your own code | No |

So an invoice you set back to `open` or `draft` by hand stays that way while you edit its
payment. It becomes `paid` again when the provider reports the payment again, which Mollie
does for every change on the payment and any provider does after a webhook that was answered
with an error. If the invoice is to stay unpaid, refund the payment, or take the payment off
the invoice: empty `payment` on the invoice first, then `invoice` on the payment (each with
the document's current `updatedAt`, or from your own code). The order matters, see
[One payment, one invoice](#one-payment-one-invoice).

The repeated report is also what settles an invoice whose update failed when the payment first
succeeded, on a database without transactions (a hook of yours that threw). For a provider
that cannot be asked again (the test provider, or a payment your own code set to `succeeded`),
settle such an invoice yourself: `payload.update({ collection: 'invoices', id, data: { status:
'paid', payment: payment.id } })`.

To record that a payment paid another invoice than the one it points at, do it from your
own code in two steps: empty `payment` on the invoice that records it now, then set the
invoice it did pay to `paid` with its `payment`. The second step points the payment at that
invoice. See [One payment, one invoice](#one-payment-one-invoice).

`requires_capture` is the status of a PaymentIntent that is authorised and waits for you to
capture it: the amount is held on the customer's payment method and no money has moved. The
plugin's own PaymentIntents capture automatically, so a payment reaches this status only when you
switch its PaymentIntent to manual capture with the Stripe SDK. Such a payment is `pending` and
its invoice stays unpaid.

To find these payments, look for `pending` payments whose
`providerData.raw.status` is `requires_capture`. When you capture the PaymentIntent, Stripe sends
`payment_intent.succeeded`, the payment becomes `succeeded` and its invoice is marked paid. When
you cancel it, or Stripe cancels it because the authorisation ran out (after about seven days for
a card), `payment_intent.canceled` makes the payment `canceled`. A payment that was already
`failed` or `canceled` when it was authorised keeps that status until the capture, see the table
below.

`processing` is where a Mollie status ends up that the plugin does not know, and none of the
statuses Mollie documents today map to it. For Stripe it is the PaymentIntent status of a payment
method that settles later, such as a SEPA direct debit.

No Stripe webhook event the plugin handles
arrives with it, so only `syncPaymentFromProvider` stores it. Other Stripe events are logged and
ignored. On every provider, a refund document that becomes `succeeded` also moves its payment to
`partially_refunded` or `refunded`.

A provider's update never moves a payment back from a final status:

| Current status | A provider update may set |
|---|---|
| `pending`, `processing` | any status |
| `succeeded` | `partially_refunded`, `refunded` |
| `failed` | `succeeded`, `canceled` |
| `canceled` | `succeeded` |
| `partially_refunded` | `refunded` |
| `refunded` | nothing |

`failed` and `canceled` can still become `succeeded` because Stripe lets a customer retry a
PaymentIntent. This guard applies to webhooks, `syncPaymentFromProvider` and the test provider's
scenarios. It does not apply to your own `payload.update` calls.

Payments that stay `pending` are not expired unless you turn that on, see
[Expire pending payments](#expire-pending-payments). Mollie reports a payment the customer
abandoned as `expired`, which becomes `canceled`. Stripe does not: an abandoned PaymentIntent
stays open.

## The return token

The return URL goes to the provider while the payment is being created, before the document has an
id, so the URL cannot contain the payment id. The plugin gives every payment a `returnToken` on
create instead: 32 random hex characters, unique, never taken from your data. It replaces
`{returnToken}` in the payment's `redirectUrl`, and in the provider option `redirectUrl` (Mollie)
or `returnUrl` (Stripe, test provider).

```typescript
const { docs } = await payload.find({
  collection: 'payments',
  where: { returnToken: { equals: token } },
  limit: 1,
})
```

The stored `payment.redirectUrl` has the token filled in. An update cannot change the token.
Payments created before version 0.4.0 have none.

The token is a bearer secret for one payment. It is in the return URL, so it ends up in browser
history, server logs and the provider's dashboard. It does not expire and can be used more than
once: the same URL finds the payment for as long as the document exists. On the return page, show
only what the customer may see, and do not return the whole payment document from a public endpoint
keyed by the token.

The customer can arrive before the webhook. If the payment is still `pending` on the return page,
say that the payment is being processed and have the page load again after a few seconds, or for
Mollie [fetch the status](#recover-a-missed-webhook) first.

## Run work when a payment is paid

Add an `afterChange` hook to the payments collection with `extend`, and have it queue a
[Payload job](https://payloadcms.com/docs/jobs-queue/overview) that does the work:

```typescript
import { buildConfig } from 'payload'
import type { CollectionAfterChangeHook } from 'payload'
import { billingPlugin } from '@xtr-dev/payload-billing'

// Statuses of a payment that has been paid. A refunded payment was paid first.
const PAID = ['succeeded', 'partially_refunded', 'refunded']

const queueFulfilment: CollectionAfterChangeHook = async ({ doc, previousDoc, operation, req }) => {
  // A payment that was already paid can come back to 'succeeded'; that is not a new sale
  const wasPaid = operation === 'update' && PAID.includes(previousDoc?.status)
  if (doc.status !== 'succeeded' || wasPaid) return doc

  // `req` writes the job in the same transaction as the payment's new status
  await req.payload.jobs.queue({ task: 'fulfilOrder', input: { paymentId: doc.id }, req })
  return doc
}

export default buildConfig({
  // ...
  jobs: {
    tasks: [
      {
        slug: 'fulfilOrder',
        inputSchema: [{ name: 'paymentId', type: 'json', required: true }],
        // Payload does not retry a task that has no `retries`
        retries: { attempts: 5, backoff: { type: 'exponential', delay: 30_000 } },
        handler: async ({ input, req }) => {
          const payment = await req.payload.findByID({
            collection: 'payments',
            id: input.paymentId as number, // string on MongoDB
            depth: 1, // payment.invoice is the invoice document
          })
          // Ship the order, send the receipt. A failed attempt runs again, so make this safe to repeat.
          req.payload.logger.info(`Fulfilling payment ${payment.id}`)
          return { output: {} }
        },
      },
    ],
    autoRun: [{ cron: '* * * * *' }], // or call GET /api/payload-jobs/run from a cron
  },
  plugins: [
    billingPlugin({
      providers: [/* ... */],
      collections: {
        payments: {
          extend: (collection) => ({
            ...collection,
            hooks: {
              ...collection.hooks,
              afterChange: [...(collection.hooks?.afterChange ?? []), queueFulfilment],
            },
          }),
        },
      },
    }),
  ],
})
```

The work goes in a job, and not in the hook, because of when the hook runs:

- **The hook runs before the status is committed.** On a database with transactions, the webhook
  writes the new status in a transaction, and `afterChange` hooks run inside it. An email sent
  straight from the hook goes out even if the transaction rolls back afterwards, and a read without
  `req` still sees the old status. A job queued with `req` is stored only if the status is.
- **A hook that throws undoes the payment update.** The transaction rolls back, the payment stays
  as it was, and the webhook answers the provider with 500, so the provider sends the update again
  later and the hook gets another chance. On a database without transactions the status is kept
  although the hook threw. The webhook still answers 500, but the delivery that follows repeats a
  status the payment already has, so a hook that acts on the change to `succeeded` does not run a
  second time. Keep the hook to the one `jobs.queue` call.

The hook runs after the plugin's own hook, so an invoice the payment covers is already `paid` when
read with `req`. It fires once per change of status: a provider that reports `succeeded` twice does
not trigger it again. It also fires when a payment is created as `succeeded`. Marking an invoice
paid by hand does not change the payment, so the hook does not fire then.

Payload retries a task only when the task sets `retries`. The default is no retry: a task that
throws once fails for good. With the settings above, a task that throws is tried up to five more
times, the first after 30 seconds and each later one after twice the pause before it. Every retry
runs the whole handler again, so the handler must be safe to repeat.

After the last attempt the job stays in the `payload-jobs` collection with `hasError: true` and the
error in `error`, and Payload logs `max retries reached`. Nothing runs it again. Find such jobs
with:

```typescript
const { docs: failed } = await payload.find({
  collection: 'payload-jobs',
  where: { taskSlug: { equals: 'fulfilOrder' }, hasError: { equals: true } },
})
```

Fix the cause, then queue a new job for each with
`payload.jobs.queue({ task: 'fulfilOrder', input: job.input })`. A webhook that arrives again does
not queue one, because the payment's status does not change.

`autoRun` runs the queue only on a long-running server, and only once Payload is loaded with its
crons. On serverless hosting, call `GET /api/payload-jobs/run` from a cron instead. To start the
crons when a Next.js server starts, see
[Start the job runner when the server starts](https://github.com/xtr-dev/payload-mailing/blob/main/docs/queue.md#start-the-job-runner-when-the-server-starts)
in the Mailing docs.

Adding `jobs` to a config adds Payload's jobs collections, which needs a migration on Postgres and
SQLite.

## Recover a missed webhook

What the webhooks answer, once a Stripe request has passed verification or a Mollie request
names a payment:

| Case | Answer | The provider |
|---|---|---|
| The update was stored | 200 | Is done |
| The payment is unknown, or it already has a status the reported one may not replace | 200 | Is done. A warning is logged for a refused status |
| Storing the update failed: a database error, a hook of yours on payments, invoices or refunds that throws, another update of the same payment at that moment | 500 | Delivers again later |
| Mollie could not be asked for the payment | 500 | Delivers again later |

A Stripe request without a valid signature gets 400. The body of a 500 is
`{ "received": false, "error": "Processing error" }`; the cause is in the server log.

Stripe retries a failed delivery for up to three days and Mollie ten times within about a day,
each with growing pauses. Both show the failed deliveries in their dashboard. A delivery that
arrives a second time is safe:

- The status is written again as the same status. A hook that acts on the change to `succeeded`,
  like the one above, does not run again.
- An invoice that this payment already paid is not written again.
- Mollie refunds are matched by their Mollie id: each gets one refund document, and
  `onRefundSucceeded` is called once per refund.

On a database with transactions a failed delivery leaves nothing behind, so the next one applies
the whole update. Without transactions the parts stored before the failure stay, and the next
delivery adds the rest: a payment can be `succeeded` for a moment while its invoice is still
open.

A webhook can still be missed: the site was down for longer than the provider retries, or the
webhook URL was wrong.

**Mollie and Stripe.** Ask the provider for the payment and store what it reports, through the
code the webhook uses.

```typescript
import { syncPaymentFromProvider } from '@xtr-dev/payload-billing'

const synced = await syncPaymentFromProvider(payload, payment.id) // the payment id, not providerId
```

It is safe to run next to the webhook, from a cron or from the return page. It returns the payment
as stored afterwards. When the update was refused, because the payment already had a final status
or a webhook wrote it at the same moment, the stored payment is returned unchanged and a warning is
logged, so check `status` and do not read a resolved promise as "updated". When the provider
cannot be reached or storing the update fails, for example because a hook of yours throws, the call
rejects with that error.

What it covers differs per provider:

| | Mollie | Stripe |
|---|---|---|
| Payment status | Yes | Yes, from the PaymentIntent |
| Invoice marked paid | Yes | Yes |
| Refunds | Yes, the refund documents are created or updated | No. A refund is on the PaymentIntent's charge, which the call does not read. A payment that is `refunded` or `partially_refunded` keeps that status. For a missed `charge.refunded`, have Stripe deliver the event again, from its dashboard or CLI |

**All `pending` payments at once.** `expirePendingPayments` does this for every payment that has
been `pending` for longer than a threshold, and cancels the ones that are still unpaid. See
[Expire pending payments](#expire-pending-payments).

**Test provider.** Open the payment's `checkoutUrl` again and pick a scenario.

## One payment, one invoice

A payment is the payment of at most one invoice. `invoice.payment` is the payment an invoice
records as the one that paid it, and `payment.invoice` is the invoice a payment was made for.
The plugin keeps the two in step with one rule:

> An invoice records only a payment that points at that invoice.

A payment has one `invoice`, so two invoices can never record the same payment. The rule
holds for every caller: REST, GraphQL, the admin panel, and your own code through the Local
API. It is about what the data may say, not about who asks.

What follows from it:

- **Giving an invoice a `payment`** (on create, or by an update that changes the field, such
  as marking an invoice `paid` by hand with its payment) writes the invoice into that payment.
  A payment that another invoice records is refused with a 400 at `payment`.
- **A payment that points at another invoice** which does not record it (a payment that was
  started for that invoice and never became its payment) is refused for a caller of the API
  as well: empty `invoice` on the payment first. Your own code takes such a payment over
  without that step.
- **A payment's `invoice` cannot be emptied or changed while an invoice records the payment**
  (400 at `invoice`). To move a payment, take it off the invoice first: empty `payment` on
  the invoice. That leaves the invoice's status as it is, so a `paid` invoice stays `paid`,
  now without a recorded payment, like an invoice that was marked paid by hand. Then change
  the payment, or give it to another invoice.
- **Two requests that reach for one payment at the same moment** are decided by the
  database: one of them links the payment, the other is answered 409 (on MongoDB with a
  replica set it can be a 503, "try again"). This holds on every database, with and without
  transactions.
- **Your own code that takes a payment over at the moment its invoice starts to record it**
  is decided by the database as well, although the payment's `invoice` does not change on
  the invoice's side. Both requests write the payment itself: each adds one to a counter on
  the payment, and the takeover only moves the payment while the counter still holds the
  number it left there.

  One of the two has the payment afterwards, never both. An ordinary
  save of the payment at the same moment (a note in the admin panel, the provider's report)
  does not change who gets it, whatever the clock of the server that runs it says. The
  request that does not get the payment is answered as follows.

  | Who loses | When | Answer |
  |---|---|---|
  | Your code (the takeover) | The invoice recorded the payment before your code looked at it | 400, "This payment is the payment of another invoice" |
  | Your code (the takeover) | The other request wrote the payment's link between your code's look and its write | 409, "Another request changed the link between this payment and its invoice at the same moment" |
  | The invoice's update | Your code had moved the payment before the update looked at it | 400, "This payment belongs to another invoice" |
  | The invoice's update | Your code moved the payment while the update was at work | 409. The payment is taken off the invoice again, and a status the same update changed is set back |
  | Either | On MongoDB with a replica set and transactions, the database ended the request for the other one | 503, "try again". Nothing of the request is stored |

  On MongoDB with a replica set and transactions, an ordinary save of the payment at that
  same moment can end both requests with a 503, and can itself be ended, see
  [Write conflicts on MongoDB](./configuration.md#databases-and-transactions). Nothing of an ended request is stored, and
  each of them can be sent again.

- **The counter is the hidden field `linkCounter` of a payment.** It is not part of what a
  payment says. The API and the admin panel do not show it, and a value for it in a document
  that is created or saved is ignored, so sending a whole payment back does not change it.
  Only the plugin's own statements add to it. Do not write it from your own code past
  Payload's operations (`payload.db`, SQL).

  One case writes past the plugin without your code doing so. If you turn on `versions` for
  the payments collection (the plugin does not), restoring a version of a payment on an older
  Payload (3.37.0 is one) writes the stored version straight to the database, without any
  hook: the `invoice` of that version comes back as it was, also when another invoice
  records the payment by now, and the counter does not keep its value, because a version holds
  no counter. Payload 3.96.0 runs the hooks for a restore: a restore that would break the rule
  is refused with a 400, and the counter stays. On an older Payload, do not restore
  versions of payments that are linked to an invoice.
- **A payment's `updatedAt` stays as it is when the invoice it points at starts to record
  it.** Nothing of the payment changes for a reader then. It moves, and your hooks on
  payments run, when the payment is pointed at another invoice than before.
- **A new invoice whose payment cannot be linked is not stored.** That is the invoice that
  loses to another request, and also one whose payment could not be updated for another
  reason, such as a hook of yours on payments that throws. On a database without transactions
  (SQLite by default, MongoDB without a replica set) the invoice has been stored by then. The
  plugin removes it again, so a caller that tries again does not get a second invoice. The
  number it drew stays used.
- **An update of many invoices that names one payment** gives it to one of them. The others
  are answered with an error that says the request gave the payment to more than one
  invoice.
- **A request that stops halfway** does not leave an invoice with a payment that does not
  point at it. After an update has stored an invoice with a new payment, the plugin writes
  the payment once more, which only works while the payment points at the invoice. When the
  request lost its database transaction in between (MongoDB ended it for another request, or
  an operation of a hook failed with the request), the payment is taken off the invoice
  again, a status the same update changed is set back, and the update is answered 503. This matters most in an update
  of many invoices, which goes on after one of its invoices failed.
- **Several payments can point at one invoice.** That is a second attempt to pay it, see
  [Two payments for one invoice](#two-payments-for-one-invoice). The invoice records one of
  them, and when a later one succeeds for an invoice that is not paid yet, it replaces the
  one recorded before.

Sending back the link a document already has is no change and is never refused.

Documents from 0.16.0 or older can break the rule, because those versions did not write an
invoice into its payment on an update. They keep working, a second invoice is still refused
for such a payment, and the upgrade step `linkRecordedPayments` writes the missing links. See
the [upgrade notes](../UPGRADING.md).

## Who may link a payment and an invoice

On top of that rule, a caller of the API (REST, GraphQL, the admin panel, the Local API with
`overrideAccess: false`) can only link a document that the caller can read, by the `read`
access you configured for its collection. `invoice.payment` and `payment.invoice` both refuse
another document with HTTP 400 at the field, on create and on update, and a document that does
not exist gets the same answer.

Your own code (the Local API with default access) is not asked what it can read, and you can
allow the same for one `overrideAccess: false` call with
`context: { billingAllowStatusBack: true }`. That context also lets the call take over a
payment that points at another invoice. It does not lift the rule of
[One payment, one invoice](#one-payment-one-invoice).

A payment carries no customer of its own. Whether a payment that has no invoice yet belongs
to the caller is therefore decided by your `read` access on payments alone: with the default
`read` access every user of the admin collection can read every payment, and so link it once
you let that user write (see [access control](./configuration.md#access-control)).

## Two payments for one invoice

An invoice records one payment, in `invoice.payment`. The plugin handles a second payment for the
same invoice in two ways, depending on when it is created.

**The invoice is already settled.** Creating a payment whose `invoice` is `paid`, `void` or
`uncollectible` is refused with HTTP 400 at the `invoice` field, before the provider is called, so
no second checkout exists:

```text
Invoice 42 is already paid; another payment for it would charge the customer twice
Invoice 42 is void; set its status back to open before starting a payment for it
```

To take money for a `void` or `uncollectible` invoice after all, set its status to `open` first.
Only a create is refused. Updating an existing payment so that its `invoice` points at a paid
invoice is allowed.

**Both payments were created while the invoice was open**, for example by a double submit of your
checkout. Both can be paid. When the second one succeeds:

- The second payment becomes `succeeded`. The money was collected.
- The invoice stays as it is and keeps pointing at the first payment.
- A warning is logged that names both payments.
- The `onDuplicatePayment` hook is called. The plugin refunds nothing by itself.

```typescript
import { billingPlugin, refundPayment } from '@xtr-dev/payload-billing'

billingPlugin({
  providers: [/* ... */],
  hooks: {
    onDuplicatePayment: async ({ payment, paidBy, invoice, payload, req }) => {
      // payment: the one that just succeeded. paidBy: the one the invoice records, or null
      // when that document no longer exists. Check paidBy.status: it may have been refunded.
      if (paidBy?.status === 'succeeded') {
        await refundPayment(payload, { paymentId: payment.id, idempotencyKey: `duplicate-${payment.id}` })
      }
    },
  },
})
```

| | |
|---|---|
| When it is called | A payment becomes `succeeded`, covers its invoice, and the invoice already records another payment: the invoice is `paid`, or it is `void` or `uncollectible` with a `paidAt`. By whatever route the status arrives: a webhook, `syncPaymentFromProvider`, the test provider, your own update |
| How often | Once per payment. It is called after the new status is committed, so a webhook that fails afterwards and is delivered again does not call it a second time |
| `req` | The request that stored the status, without its transaction, which has ended. What the hook writes is not undone by anything |
| When the hook throws | The error is logged with both payment ids. The payment stays `succeeded`, a webhook is still answered 200, and the hook is not called again for that payment |

`refundPayment` in the example works for Mollie and the test provider. Stripe payments cannot be
refunded through the plugin, so alert someone instead.

The hook is not called when the second payment does not cover the invoice (the log then says so),
and not for a second payment that is still `pending`.

To find double payments without the hook, or after a hook that threw, list the paid payments whose
invoice records a different payment. A `where` clause cannot compare two documents, so the last
step is a filter in your code:

```typescript
const { docs } = await payload.find({
  collection: 'payments',
  depth: 1, // payment.invoice is the invoice document, invoice.payment an id
  pagination: false,
  where: {
    and: [
      { status: { in: ['succeeded', 'partially_refunded'] } },
      { 'invoice.payment': { exists: true } },
    ],
  },
})
const idOf = (value) => (typeof value === 'object' && value !== null ? value.id : value)
const doublePayments = docs.filter(
  (payment) => typeof payment.invoice === 'object' && idOf(payment.invoice.payment) !== payment.id,
)
```

This also lists a paid payment that did not cover an invoice another payment paid.

## Expire pending payments

A customer who abandons a checkout leaves a payment that stays `pending`. The
`pendingPaymentExpiry` option cancels such payments. It is off by default.

```typescript
billingPlugin({
  providers: [/* ... */],
  pendingPaymentExpiry: true, // or { afterHours: 24, queue: 'default', schedule: '0 * * * *' }
})
```

| Option | Default | |
|---|---|---|
| `afterHours` | `24` | How long a payment may stay `pending`, counted from its `createdAt`. A positive number; fractions are allowed |
| `queue` | `'default'` | The jobs queue the task runs in |
| `schedule` | `'0 * * * *'` (every hour) | Cron for the task. `false` registers the task without a schedule |

The option registers a [Payload jobs](https://payloadcms.com/docs/jobs-queue/overview) task,
`billingExpirePendingPayments`. As with `refundJobs`, your app has to run the queue (`jobs.autoRun`,
or a cron that calls `/api/payload-jobs/run`), and the option adds Payload's jobs collection to the
schema if you had no jobs before. Without the jobs queue, call the function from your own cron:

```typescript
import { expirePendingPayments } from '@xtr-dev/payload-billing'

const { canceled, updated, skipped, failed } = await expirePendingPayments(payload, { afterHours: 24 })
```

The function works with or without the option. `afterHours` defaults to the option's value, and to
24 without the option.

A payment whose webhook was missed is also `pending`, although it was paid. So for each payment
that has been `pending` for longer than `afterHours`, the sweep asks the provider first:

1. It calls the provider's `syncPayment`, the code behind `syncPaymentFromProvider`. Whatever the
   provider reports is stored as its webhook would store it: a payment that was paid becomes
   `succeeded` and marks its invoice paid.
2. If the payment is still `pending` after that, the provider has confirmed it is unpaid, and the
   payment is marked `canceled`. Its `providerData` gets an `expiredAt` timestamp, which tells this
   cancel from one the provider reported.

What one run returns:

| Key | Contains |
|---|---|
| `canceled` | `Payment[]`: still unpaid at the provider, now `canceled` |
| `updated` | `Payment[]`: the provider reported another status, which was stored |
| `skipped` | `{ paymentId, reason }[]`: left as they are, see below |
| `failed` | `{ paymentId, error }[]`: the provider could not be asked or a write failed. Logged, and tried again by the next run. The run continues with the next payment |

What the sweep leaves alone:

- **Payments of a provider that cannot be asked.** Mollie and Stripe have `syncPayment`. Test
  provider payments are listed in `skipped` on every run and stay `pending`. A
  [custom provider](./providers.md#custom-providers) takes part when it has `syncPayment`.
- **`processing` payments**, however old.
- **Stripe payments that are authorised and wait for capture** (`requires_capture`), however old.
  They are listed in `skipped` on every run and stay `pending` until you capture or cancel the
  PaymentIntent, or Stripe cancels it when the authorisation runs out. A custom provider gets the
  same treatment for the payments its `isAwaitingCapture` answers `true` for. Mollie's
  `authorized` payments are not recognised: the sweep cancels one that is older than `afterHours`.
- **Payments without a `providerId`.**
- **A payment another writer changed during the run**, for example a webhook. It is listed in
  `skipped` or, when the provider's status had been stored by then, in `updated`.

Three things to know before turning it on:

- **The payment is not canceled at the provider.** A customer who still has the checkout open can
  pay a payment the sweep has canceled. That payment is not lost: the webhook moves it from
  `canceled` to `succeeded` and its invoice is marked paid.

  If you created a new payment for the
  invoice in the meantime and both get paid, that is a double payment, see
  [Two payments for one invoice](#two-payments-for-one-invoice). Mollie closes its own payment
  after a while. Stripe does not, so a PaymentIntent the sweep canceled here stays payable until
  you cancel it yourself with the Stripe SDK (`stripe.paymentIntents.cancel(payment.providerId)`).
- **The default of 24 hours is too short for payment methods that take days.** A payment that
  waits for the customer's bank transfer is `pending` at the provider and here: Mollie reports a
  bank transfer as `open` and then `pending`, and Stripe reports one as `requires_action`. After
  24 hours the sweep cancels it, and the customer sees a canceled payment until the money arrives
  and the webhook sets it to `succeeded`. If you accept such methods, set `afterHours` above the
  time the customer has to pay, for example `afterHours: 24 * 14` for a term of up to two weeks.

  For Mollie that term is the bank transfer's due date. Mollie expires its own payments, and the
  sweep stores that as `canceled` whatever `afterHours` is, so a high value does not keep
  abandoned Mollie payments open for longer than Mollie does. Abandoned Stripe payments do stay
  `pending` for the whole of `afterHours`. Methods Stripe reports as `processing`, such as SEPA
  direct debit, are not affected.
- **Your payments hooks see the change to `canceled`** like any other update. Two runs at the same
  time do not cancel a payment twice. On a database without transactions that holds for runs in
  one server process.

## Read a payment's refunds

`payment.refunds` is a Payload [join field](https://payloadcms.com/docs/fields/join) on the refunds'
`payment` relationship. Nothing is stored on the payment.

```typescript
const payment = await payload.findByID({ collection: 'payments', id, depth: 0 })
payment.refunds // { docs: [refundId, ...], hasNextPage: false }, oldest first

// Refund documents instead of ids: depth 1 or higher. All of them: limit 0.
const full = await payload.findByID({
  collection: 'payments',
  id,
  depth: 1,
  joins: { refunds: { limit: 0 } },
})
```

- `docs` holds at most 10 refunds unless the read sets `joins.refunds.limit`. `hasNextPage` tells
  whether there are more. `joins.refunds` also takes `sort`, `where`, `page` and `count`. Over
  REST: `?joins[refunds][limit]=0`.
- The field is missing from the document that `payload.create` and `payload.update` return, so
  also from `doc` in your `afterChange` hooks, and from reads with `joins: false` or a `select`
  that leaves it out. Read the payment again, or query the refunds collection by `payment`.
- It cannot be written. A refund belongs to a payment through its own `payment` field.
- Payments can be queried by it: `where: { 'refunds.status': { equals: 'failed' } }`.
