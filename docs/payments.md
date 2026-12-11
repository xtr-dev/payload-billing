# Payments

How a payment's status is set, how to find a payment on your return page, how to run your own work
when a payment is paid, and what to do when a webhook was missed. The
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

| Test scenario outcome | Mollie payment status | Stripe webhook event | `Payment.status` |
|---|---|---|---|
| `paid` | `paid` | `payment_intent.succeeded` | `succeeded` |
| `failed` | `failed` | `payment_intent.payment_failed` | `failed` |
| `cancelled`, `expired` | `canceled`, `expired` | `payment_intent.canceled` | `canceled` |
| `pending` | `open`, `pending`, `authorized` | | `pending` |
| | a status not listed above | | `processing` |
| | | `charge.refunded`, full amount | `refunded` |
| | | `charge.refunded`, part of the amount | `partially_refunded` |

`processing` is where a Mollie status ends up that the plugin does not know. None of the statuses
Mollie documents today map to it, and no Stripe event does. Other Stripe events are logged and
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

The plugin does not expire or clean up payments that stay `pending`. Mollie reports a payment the
customer abandoned as `expired`, which becomes `canceled`.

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
history, server logs and the provider's dashboard. On the return page, show only what the customer
may see, and do not return the whole payment document from a public endpoint keyed by the token.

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
        handler: async ({ input, req }) => {
          const payment = await req.payload.findByID({
            collection: 'payments',
            id: input.paymentId as number, // string on MongoDB
            depth: 1, // payment.invoice is the invoice document
          })
          // Ship the order, send the receipt. A failed job runs again, so make this safe to repeat.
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

**Mollie.** Fetch the payment through the same code the webhook uses: status, invoice, refunds.

```typescript
import { syncPaymentFromProvider } from '@xtr-dev/payload-billing'

const synced = await syncPaymentFromProvider(payload, payment.id) // the payment id, not providerId
```

It is safe to run next to the webhook, from a cron or from the return page. It returns the payment
as stored afterwards. When the update was refused, because the payment already had a final status
or a webhook wrote it at the same moment, the stored payment is returned unchanged and a warning is
logged, so check `status` and do not read a resolved promise as "updated". When Mollie cannot be
reached or storing the update fails, for example because a hook of yours throws, the call rejects
with that error.

**Stripe.** The plugin cannot fetch a Stripe payment. Have Stripe deliver the event again, from its
dashboard or CLI.

**Test provider.** Open the payment's `checkoutUrl` again and pick a scenario.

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
