# @xtr-dev/payload-billing

[![npm version](https://badge.fury.io/js/@xtr-dev%2Fpayload-billing.svg)](https://badge.fury.io/js/@xtr-dev%2Fpayload-billing)

A [Payload CMS](https://payloadcms.com) 3 plugin that adds `payments`, `invoices` and `refunds`
collections and connects them to Mollie, Stripe and a local test provider. Creating a payment
document starts the payment at the provider, and the provider's webhook updates the payment, its
invoice and its refunds.

It is for developers who take one-off payments on a Payload site and want the records in Payload:
a shop, tickets, bookings, invoices paid online.

It does not do subscriptions or recurring billing, Stripe Checkout sessions (it creates
PaymentIntents that you confirm with Stripe.js), tax calculation, invoice PDFs, emails or any
frontend. It ships no React components.

```typescript
// payload.config.ts
billingPlugin({ providers: [mollieProvider({ apiKey: process.env.MOLLIE_API_KEY! })] })

// Server-side, for example in a route handler
const payment = await payload.create({
  collection: 'payments',
  data: { provider: 'mollie', status: 'pending', amount: 5000, currency: 'EUR', description: 'Order 123' },
})
// Send the customer to payment.checkoutUrl. The webhook moves payment.status to 'succeeded'.
```

**v0.x**: minor versions may contain breaking changes until 1.0. See the
[changelog](https://github.com/xtr-dev/payload-billing/blob/main/CHANGELOG.md) and the
[upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md). Report problems
in the [issue tracker](https://github.com/xtr-dev/payload-billing/issues).

## Contents

- [What each provider supports](#what-each-provider-supports)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Security and production](#security-and-production)
- [How a payment moves](#how-a-payment-moves)
- Tasks
  - [Take a payment from your site](#take-a-payment-from-your-site)
  - [Find the payment on your return page](#find-the-payment-on-your-return-page)
  - [React to a paid payment](#react-to-a-paid-payment)
  - [Create an invoice and charge it](#create-an-invoice-and-charge-it)
  - [Refund a payment](#refund-a-payment)
  - [Recover a missed webhook](#recover-a-missed-webhook)
- [Providers](#providers): [test](#test-provider), [Mollie](#mollie), [Stripe](#stripe),
  [server URL](#server-url), [custom](#custom-providers)
- [Configuration](#configuration): [customers](#customers),
  [slugs and extensions](#collection-slugs-and-extensions), [access control](#access-control),
  [refund hooks](#refund-hooks), [refund jobs](#refund-jobs),
  [environment variables](#environment-variables)
- [Collections](#collections): [payments](#payments), [invoices](#invoices), [refunds](#refunds)
- [API reference](#api-reference)
- [Databases and transactions](#databases-and-transactions)
- [Limits and known caveats](#limits-and-known-caveats)
- [Troubleshooting](#troubleshooting)
- [Upgrading, contributing, license](#upgrading-contributing-license)

## What each provider supports

| | Test provider | Mollie | Stripe |
|---|---|---|---|
| Create a payment | Yes. `checkoutUrl` is a local test page | Yes. `checkoutUrl` is Mollie's hosted checkout | Yes. A PaymentIntent that your frontend confirms with Stripe.js. No `checkoutUrl` |
| Status updates by webhook | Not needed: the test page settles the payment itself | Yes. The endpoint is always registered | Only when `webhookSecret` is set. Without it there is no endpoint and statuses never change |
| Pull the status (`syncPaymentFromProvider`) | No, it throws | Yes | No, it throws |
| Issue a refund (`refundPayment`) | Yes, simulated | Yes | No. The call is rejected and nothing is stored |
| Follow a refund the provider is still processing | Settle it by hand with `POST /api/payload-billing/test/refund` | Yes, by webhook and by `syncOpenRefunds` | No |
| Refunds made in the provider's dashboard | Not applicable | Recorded as refund documents at the next webhook or sync | The `charge.refunded` webhook sets the payment to `refunded` or `partially_refunded`. No refund document is created |
| Record a refund made elsewhere | Yes | Yes | Yes. This is the only way to get a refund document for a Stripe payment |

## Requirements

| | |
|---|---|
| Payload | `^3.37.0` |
| Node.js | `^18.20.2` or `>=20.9.0` |
| Database | SQLite, Postgres or MongoDB. The test suite runs on all three, MongoDB as a replica set. Use one with transactions in production, see [Databases and transactions](#databases-and-transactions) |
| `stripe` | `^18.5.0` up to `^22`, only if you use Stripe |
| `@mollie/api-client` | `^3.7.0` or `^4`, only if you use Mollie |

The plugin does not import Next.js or React. It registers Payload endpoints and collections, so it
runs wherever Payload does. `@xtr-dev/payload-tx`, which it uses for transaction checks, is
installed with it.

## Installation

```bash
pnpm add @xtr-dev/payload-billing

# The SDK of each provider you use. The test provider needs neither.
pnpm add stripe
pnpm add @mollie/api-client
```

After adding the plugin to your config:

- **Schema.** The plugin adds three collections. On Postgres and SQLite, create and run a
  migration before deploying: `pnpm payload migrate:create billing`, then `pnpm payload migrate`.
  In development those adapters push the schema themselves. MongoDB needs nothing. Turning on
  [`refundJobs`](#refund-jobs) later adds Payload's jobs collections and needs another migration.
- **Types.** Run `pnpm payload generate:types` so `payments`, `invoices` and `refunds` are typed
  in the Local API.
- **Import map.** Nothing to do. The plugin adds no admin components.

## Quick start

This uses only the test provider: no account, no SDK and no secrets. It ends with a payment that
is `succeeded` and an invoice that is `paid`. It assumes a Payload 3 app with Next.js on
`http://localhost:3000`.

**1. Install the plugin.**

```bash
pnpm add @xtr-dev/payload-billing
```

**2. Add it to `payload.config.ts`.**

```typescript
import { buildConfig } from 'payload'
import { billingPlugin, testProvider } from '@xtr-dev/payload-billing'

export default buildConfig({
  // ...
  plugins: [
    billingPlugin({
      // Keep the test provider out of production: anyone can settle its payments, and
      // Payload fails to initialize there with it enabled.
      providers: [testProvider({ enabled: process.env.NODE_ENV === 'development' })],
    }),
  ],
})
```

**3. Generate types.**

```bash
pnpm payload generate:types
```

**4. Add a route that creates an invoice and a payment for it**, in `src/app/checkout/route.ts`.
The billing collections cannot be written by visitors, so your server creates the documents through
the Local API and gives the browser only the checkout URL.

```typescript
import config from '@payload-config'
import { getPayload } from 'payload'

export async function POST(request: Request) {
  const payload = await getPayload({ config })

  // Work out what the customer owes on the server. Never take the amount from the request.
  const invoice = await payload.create({
    collection: 'invoices',
    data: {
      status: 'open',
      currency: 'EUR',
      customerInfo: { name: 'Ada Lovelace', email: 'ada@example.com' },
      billingAddress: { line1: 'Keizersgracht 1', city: 'Amsterdam', postalCode: '1015 CJ', country: 'NL' },
      items: [{ description: 'Workshop ticket', quantity: 2, unitAmount: 2500 }],
    },
  })

  const payment = await payload.create({
    collection: 'payments',
    data: {
      provider: 'test',
      status: 'pending',
      amount: invoice.amount!, // 5000, in cents: EUR 50.00
      currency: invoice.currency,
      description: `Invoice ${invoice.number}`,
      invoice: invoice.id,
      // The plugin replaces {returnToken} with a random token stored on the payment
      redirectUrl: `${new URL(request.url).origin}/checkout/return?token={returnToken}`,
    },
  })

  return Response.json({ checkoutUrl: payment.checkoutUrl })
}
```

**5. Add the return page**, in `src/app/checkout/return/route.ts`. It finds the payment by the
token and shows only its status.

```typescript
import config from '@payload-config'
import { getPayload } from 'payload'

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('token')
  if (!token) return Response.json({ error: 'Missing token' }, { status: 400 })

  const payload = await getPayload({ config })
  const { docs } = await payload.find({
    collection: 'payments',
    where: { returnToken: { equals: token } },
    depth: 1,
    limit: 1,
  })
  const payment = docs[0]
  if (!payment) return Response.json({ error: 'Unknown payment' }, { status: 404 })

  const invoice = typeof payment.invoice === 'object' ? payment.invoice : null
  return Response.json({ payment: payment.status, invoice: invoice?.status ?? null })
}
```

**6. Run it.**

```bash
pnpm dev
curl -X POST http://localhost:3000/checkout
# {"checkoutUrl":"http://localhost:3000/api/payload-billing/test/payment/test_pay_..."}
```

Open the `checkoutUrl` in a browser, pick a payment method and **Instant Success**, and press
**Process Test Payment**. Two seconds later the page sends you to the return route, which answers:

```json
{"payment":"succeeded","invoice":"paid"}
```

Both documents are also in the admin panel under **Billing**. Pick **Declined Payment** instead and
the return route answers `{"payment":"failed","invoice":"open"}`.

If your app runs on another port or host, set `PAYLOAD_SERVER_URL` (for example
`http://localhost:4000`), which the test provider uses to build `checkoutUrl`.

On SQLite, and on MongoDB without a replica set, Payload logs a warning from the plugin at startup
about writes that are not atomic. It does not affect the quick start.
[Databases and transactions](#databases-and-transactions) explains it.

Next: read [Security and production](#security-and-production) before you deploy, then set up
[Mollie](#mollie) or [Stripe](#stripe) and [react to a paid payment](#react-to-a-paid-payment).

## Security and production

These are the defaults as the code has them. Read them before going live.

- **The test provider refuses to run in production.** Its endpoints take no authentication:
  whoever has a test payment's `checkoutUrl` can settle that payment as paid, which marks its
  invoice paid. With the provider enabled and `NODE_ENV` set to `production`, Payload's
  initialization therefore fails with an error that names the `allowInProduction` option, and the
  provider's endpoints answer 403. Enable the provider only outside production, as the quick start
  does, and pass `allowInProduction: true` only on a production build that takes no real payments,
  such as a staging or demo server. The endpoints act on test payments only. They answer for a
  Mollie or Stripe payment as for an unknown id.
- **Default access admits every user of your admin collection.** A request may read, create,
  update and delete billing documents when its user signed in through the collection Payload uses
  for the admin panel (`admin.user`, normally `users`). There is no role check. If customers sign
  up in that same collection, every customer can read all invoices, set a payment to `succeeded`
  and create refunds. Set [`access`](#access-control) yourself in that case.
- **A payment marks its invoice paid only when it covers it.** A linked payment that becomes
  `succeeded` marks the invoice `paid` when it is in the invoice's currency and its `amount` is at
  least the invoice's `amount` (the total after discount and tax). Otherwise the payment is still
  `succeeded`, the invoice keeps its status, and a warning with both ids, amounts and currencies
  is logged. There are no partial payments: an invoice links one payment, and a payment below the
  invoice amount never closes it. The plugin does not stop you creating such a payment, so create
  payments on the server from `invoice.amount` and `invoice.currency`, never from values the
  browser sent.
- **Marking an invoice paid by hand leaves its payment alone.** Updating an invoice to `paid` does
  not change the linked payment. A payment's status changes only through its provider (webhook or
  sync), the test provider, or an update of the payment itself.
- **`status` is an ordinary writable field.** Anyone with create or update access to payments can
  store `succeeded`. Access control is the only guard.
- **The return token is a bearer secret for one payment.** It is in the return URL, so it ends up
  in browser history, server logs and the provider's dashboard. On the return page, show only what
  the customer may see, and do not return the whole payment document from a public endpoint keyed
  by the token.
- **Webhooks.** Stripe requests are verified with `webhookSecret`. Mollie's webhook carries only a
  payment id, and the plugin fetches that payment from Mollie instead of trusting the request.

Before deploying:

1. The test provider is off (Payload's initialization fails in production otherwise).
2. `access` is set if customers share the admin collection.
3. Stripe has a `webhookSecret`. Mollie can reach your site over public HTTPS.
4. The server URL comes from a runtime variable or from the provider config, see
   [Server URL](#server-url).
5. The database has transactions, and Payload reads from the primary.
6. Migrations have run.
7. If you use `refundJobs`, something runs Payload's jobs queue.

## How a payment moves

1. Your server creates a payment document. A hook calls the provider, which returns its payment id
   (stored as `providerId`) and, for Mollie and the test provider, a `checkoutUrl`. If the provider
   call fails, the create throws and no document is stored.
2. The customer pays on the provider's page (Mollie, test) or in your Stripe.js form (Stripe).
3. The provider reports the result to the plugin's webhook, which updates `payment.status`. A
   payment that becomes `succeeded` marks its linked invoice `paid` and sets `paidAt`, when it is
   in the invoice's currency for at least the invoice's `amount`.
4. The customer comes back to the payment's `redirectUrl`. Mollie and the test page send the
   customer there after a failed or canceled payment too, so the return page has to handle those.
   The webhook and the customer arrive independently: the return page can load while the payment
   is still `pending`.

`Payment.status` is one of `pending`, `processing`, `succeeded`, `failed`, `canceled`, `refunded`
and `partially_refunded`. Each provider's own statuses map onto these:

| Test scenario outcome | Mollie payment status | Stripe webhook event | `Payment.status` |
|---|---|---|---|
| `paid` | `paid` | `payment_intent.succeeded` | `succeeded` |
| `failed` | `failed` | `payment_intent.payment_failed` | `failed` |
| `cancelled`, `expired` | `canceled`, `expired` | `payment_intent.canceled` | `canceled` |
| `pending` | `open`, `pending`, `authorized` | | `pending` |
| | any other status | | `processing` |
| | | `charge.refunded`, full amount | `refunded` |
| | | `charge.refunded`, part of the amount | `partially_refunded` |

Other Stripe events are logged and ignored. On every provider, a refund document that becomes
`succeeded` also moves its payment to `partially_refunded` or `refunded`.

A provider's update never moves a settled payment backwards:

| Current status | A provider update may set |
|---|---|
| `pending`, `processing` | any status |
| `succeeded` | `partially_refunded`, `refunded` |
| `failed` | `succeeded`, `canceled` |
| `canceled` | `succeeded` |
| `partially_refunded` | `refunded` |
| `refunded` | nothing |

`failed` and `canceled` can still become `succeeded` because Stripe lets a customer retry a
PaymentIntent. This guard applies to webhooks and `syncPaymentFromProvider`. It does not apply to
your own `payload.update` calls or to the test provider's checkout page.

## Take a payment from your site

The [quick start](#quick-start) shows the whole flow for the test provider. The same route works
for a real provider with these changes.

**Mollie.** Set `provider: 'mollie'` and redirect the browser to `payment.checkoutUrl`. The
`redirectUrl` must be a public HTTPS URL in production.

**Stripe.** There is no `checkoutUrl`. Give the browser the PaymentIntent's client secret and the
return URL, and confirm the payment with Stripe.js:

```typescript
// Server: src/app/checkout/route.ts
const payment = await payload.create({
  collection: 'payments',
  data: {
    provider: 'stripe',
    status: 'pending',
    amount: invoice.amount!,
    currency: invoice.currency,
    invoice: invoice.id,
    redirectUrl: `${new URL(request.url).origin}/checkout/return?token={returnToken}`,
  },
})

const intent = (payment.providerData as { raw: { client_secret: string } }).raw
return Response.json({ clientSecret: intent.client_secret, returnUrl: payment.redirectUrl })
```

```typescript
// Browser, with @stripe/stripe-js and a mounted Payment Element
const { error } = await stripe.confirmPayment({
  elements,
  clientSecret,
  confirmParams: { return_url: returnUrl },
})
```

The PaymentIntent is created with `automatic_payment_methods` enabled. Stripe accepts a return URL
only when the payment is confirmed, so the plugin does not send it to Stripe. It stores the URL on
`payment.redirectUrl`, with the token filled in, for you to pass to `confirmPayment`.

What a payment needs:

| Field | Required | Notes |
|---|---|---|
| `provider` | Yes | `'test'`, `'mollie'` or `'stripe'`. The provider must be in `providers`, otherwise the create throws `Provider <key> not found.` |
| `amount` | Yes | Integer of at least 1, in the currency's smallest unit (cents). At most 99,999,999,999 |
| `currency` | Yes | A current ISO 4217 code. Stored in upper case |
| `status` | In TypeScript | Defaults to `pending`, but Payload's generated types ask for it. Pass `'pending'` |
| `description` | No | Sent to the provider. For Stripe at most 1000 characters |
| `redirectUrl` | No | Falls back to the provider's `redirectUrl` or `returnUrl` option |
| `invoice` | No | The invoice this payment pays |
| `metadata` | No | Yours. An object is also sent to Stripe as the PaymentIntent's metadata |

An invalid amount or currency, an unknown provider and an error from the provider (wrong API key,
network failure, a URL the provider refuses) all make `payload.create` throw, and no document is
stored.

## Find the payment on your return page

The return URL goes to the provider while the payment is being created, before the document has an
id, so there is no `{paymentId}` placeholder. Instead every payment gets a `returnToken` on create:
32 random hex characters, unique, generated by the plugin and never taken from your data. The
plugin replaces `{returnToken}` in the payment's `redirectUrl`, and in the provider option
`redirectUrl` (Mollie) or `returnUrl` (Stripe, test provider).

```typescript
const { docs } = await payload.find({
  collection: 'payments',
  where: { returnToken: { equals: token } },
  limit: 1,
})
```

The stored `payment.redirectUrl` has the token filled in. An update cannot change the token. Treat
it as a secret, see [Security and production](#security-and-production).

The customer can arrive before the webhook. If the payment is still `pending` on the return page,
show that the payment is being processed and let the page check again, or for Mollie
[pull the status](#recover-a-missed-webhook).

## React to a paid payment

The plugin has no "payment succeeded" option. Add an `afterChange` hook to the payments collection
with `extend`, and have it queue a [Payload job](https://payloadcms.com/docs/jobs-queue/overview)
that does the work:

```typescript
import type { CollectionAfterChangeHook } from 'payload'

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

The work goes in a job, and not in the hook, for two reasons:

- **The hook runs before the status is committed.** On a database with transactions, the webhook
  writes the new status in a transaction, and `afterChange` hooks run inside it. An email sent
  straight from the hook goes out even if the transaction rolls back afterwards, and a read without
  `req` still sees the old status. A job queued with `req` is stored only if the status is.
- **A hook that throws undoes the payment update.** The transaction rolls back, the payment stays
  as it was, and the webhook still answers the provider with 200, so the provider does not try
  again. On a database without transactions the status is kept, and the error is logged and not
  passed on. Keep the hook to the one `jobs.queue` call.

The hook runs after the plugin's own hook, so an invoice the payment covers is already `paid` when
read with `req`. It also fires when a payment is created as `succeeded`. Marking an invoice paid by
hand does not change the payment, so it does not fire then.
It fires once per change of status: a provider that reports `succeeded` twice does not trigger it
again. Adding `jobs` to a config adds Payload's jobs collections, which needs a migration on
Postgres and SQLite.

## Create an invoice and charge it

```typescript
const invoice = await payload.create({
  collection: 'invoices',
  data: {
    status: 'open',
    currency: 'EUR',
    customerInfo: { name: 'Acme Corp', email: 'billing@acme.com' },
    billingAddress: { line1: '123 Business Blvd', city: 'Amsterdam', postalCode: '1011 AA', country: 'NL' },
    items: [
      { description: 'Website development', quantity: 40, unitAmount: 15000 },
      { description: 'Hosting (annual)', quantity: 1, unitAmount: 50000 },
    ],
    discountAmount: 50000, // optional
    taxAmount: 126000, // the plugin does not calculate tax
  },
})
// subtotal 650000, amount 650000 - 50000 + 126000 = 726000

const payment = await payload.create({
  collection: 'payments',
  data: {
    provider: 'mollie',
    status: 'pending',
    amount: invoice.amount!,
    currency: invoice.currency,
    invoice: invoice.id,
  },
})
```

- The plugin calculates each item's `totalAmount`, the `subtotal` and the `amount`. Work out
  `taxAmount` yourself, on the discounted amount.
- To show a discount, keep the items at their normal prices and set `discountAmount`. A discount
  larger than the subtotal is refused.
- The link that matters is `payment.invoice`: it is what marks the invoice paid, when the payment
  is in the invoice's currency for at least `invoice.amount`. `invoice.payment`
  is filled in by the Mollie and Stripe webhooks. Creating an invoice with `payment` set also sets
  that payment's `invoice`.
- `void` and `uncollectible` are labels for your own use. The plugin attaches no behaviour to them,
  nor to `dueDate`.
- Who the invoice is billed to depends on the [customer options](#customers).

## Refund a payment

A refund is a document in the `refunds` collection that belongs to one payment. It is one of three
things:

| Kind | How you create it | What the plugin does |
|---|---|---|
| Issued by the plugin | `refundPayment(payload, { paymentId })` | Asks the provider to pay the money back. Mollie and the test provider only |
| Reserved for sending | A refund document without `providerId` (admin panel, REST, `payload.create`) | Nothing, until [refund jobs](#refund-jobs), `processRefund` or `processPendingRefunds` send it |
| A record | A refund document with the provider's `providerId`, or with `manual: true` | Stores it. No call to the provider |

The payment's status follows its `succeeded` refunds: `partially_refunded` while their sum is below
the payment's amount, `refunded` when it reaches it.

### Issue a refund

```typescript
import { refundPayment } from '@xtr-dev/payload-billing'

const refund = await refundPayment(payload, {
  paymentId: payment.id, // the Payload document id, not the provider's
  amount: 1000, // cents. Omit to refund everything still refundable
  reason: 'requested_by_customer', // or 'duplicate', 'fraudulent', 'other'
  description: 'Event sold out',
  idempotencyKey: `order-${order.id}-sold-out`, // optional, recommended
})

refund.status // 'processing' until Mollie settles it, then 'succeeded' or 'failed'
refund.providerId // Mollie's refund id, 're_...'
```

The outcomes:

| Situation | Result |
|---|---|
| The payment is not `succeeded` or `partially_refunded` | Throws. Nothing is stored |
| The amount is more than what is left after pending, processing and succeeded refunds | Throws. Nothing is stored |
| The payment's provider cannot issue refunds (Stripe) | Throws. Nothing is stored |
| The provider accepts | The refund, `processing` or `succeeded`, with its `providerId` |
| The provider refuses (a 4xx answer) | The refund, `failed`, with `failureReason` |
| The provider cannot be reached (network error, 5xx, 429) | The refund, still `pending`. `processPendingRefunds` or the [refund jobs](#refund-jobs) sweep sends it later |
| Another refund of the same payment was reserved at the same moment and together they exceed the payment | The refund, `failed`, with a `failureReason` that starts with `Exceeds the refundable amount`. In a tie both fail. Call again for one of them |
| The `idempotencyKey` was used before for the same payment and amount | The refund from the first call. No second payout |
| The `idempotencyKey` was used before for another payment or amount | Throws |

Three rules:

- **Call it after your own transaction has committed**, not from a hook of the request that is
  still saving your order. A payout cannot be rolled back, and on Postgres the call waits forever
  if your open transaction has changed the payment. To make a refund part of your transaction,
  create the refund document with your `req` and turn on [refund jobs](#refund-jobs).
- **Pass an `idempotencyKey` derived from your own event**, such as an order id. It makes a retry
  of your code return the first refund instead of paying twice. Without one, a key is generated,
  which protects only the provider call.
- **Payload must read from the primary database.** The check against concurrent refunds needs a
  committed write to be visible to the next read. With lagging read replicas, two simultaneous
  refunds can both pass and overpay.

[docs/refunds.md](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md) explains
how the reservation and the concurrency checks work.

Mollie reports a refund's progress through the payment's webhook, and the plugin updates the refund
documents from it. Refund statuses only move forward, so a late webhook cannot undo a later state.
Refunds made in the Mollie dashboard are recorded as new refund documents the same way. Without
webhooks, call `syncOpenRefunds(payload)` from a cron.

### Refund from the admin panel or REST

A refund created under **Billing > Refunds**, over REST or with `payload.create`, without a
`providerId`, is only reserved: its amount counts against what can still be refunded, and nothing
sends it. Turn on [`refundJobs`](#refund-jobs) to have such a refund sent through Payload's jobs
queue, or call `processRefund(payload, refund.id)` yourself after the create has committed.

Creating it is refused in the same cases as `refundPayment`: wrong payment status, amount too
high, provider that cannot issue refunds.

### Record a refund made elsewhere

For a refund that already happened, such as one made in the Stripe dashboard, store it with the
provider's refund id:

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

A refund with a `providerId` is stored as given. The plugin does not check the id with the
provider, the amount against the payment, or the payment's status, and `status` is `pending`
unless you pass one. Pass `status: 'succeeded'` for a refund that has been paid out.

To keep a refund as a record without a provider id, or to hold one back, set `manual: true` (the
**Manual** checkbox in the admin sidebar). The plugin never sends or polls a manual refund. It
still counts against the refundable amount while it is `pending`, `processing` or `succeeded`.
Clearing `manual` on a pending refund releases it to be sent. Anyone who can update refunds can do
that, so if not all staff may pay out refunds, restrict `manual` and `providerId` with field
access through `collections.refunds.extend`.

### Refunds on the test provider

Pick the outcome per refund with `metadata: { testScenario }`:

| `testScenario` | What happens |
|---|---|
| `refund-success` (default) | `succeeded` at once |
| `refund-processing` | Stays `processing` until you settle it with `POST /api/payload-billing/test/refund` and the body `{ "refundId": "test_re_...", "outcome": "succeeded" }` (or `"failed"`). `refundId` is the refund's `providerId` |
| `refund-failed` | The provider accepts the refund and reports it `failed` |
| `refund-rejected` | The provider refuses the request. The refund is `failed` |

The ids and descriptions are exported as `TEST_REFUND_SCENARIOS`.

## Recover a missed webhook

After a webhook request has passed verification, the plugin answers 200 even when the payment is
unknown or its own processing fails. The error is logged and the provider does not retry.

**Mollie.** Pull the payment through the same code the webhook uses: status, invoice, refunds.

```typescript
import { syncPaymentFromProvider } from '@xtr-dev/payload-billing'

const payment = await syncPaymentFromProvider(payload, paymentId) // the Payload document id
```

It is safe to run next to the webhook, from a cron or from the return page. It returns the payment
as stored afterwards, which may be unchanged when the update was refused, so check `status`.

**Stripe.** The plugin cannot pull a Stripe payment. Have Stripe deliver the event again, from its
dashboard or CLI.

**Test provider.** Open the payment's `checkoutUrl` again and pick a scenario.

## Providers

### Test provider

A provider that runs inside your app. Its checkout page lets you choose a payment method and an
outcome. Payload fails to initialize with it enabled when `NODE_ENV` is `production`, see
[Security and production](#security-and-production).

```typescript
import { testProvider } from '@xtr-dev/payload-billing'

testProvider({ enabled: process.env.NODE_ENV === 'development' })
```

| Option | Type | Default | |
|---|---|---|---|
| `enabled` | `boolean` | required | With `false`, `testProvider()` returns `undefined` and nothing is registered. Creating a `provider: 'test'` payment then throws `Provider test not found.` |
| `allowInProduction` | `boolean` | `false` | Lets the provider run when `NODE_ENV` is `production`. Without it Payload's initialization fails there, each endpoint answers 403 and creating a `provider: 'test'` payment throws. `next build` and `payload generate:types` are not affected |
| `scenarios` | `PaymentScenario[]` | the six below | Replaces the default list |
| `defaultDelay` | `number` (ms) | `1000` | Used by scenarios without their own `delay` |
| `baseUrl` | `string` | the [server URL](#server-url), then `http://localhost:3000` | Origin used in `checkoutUrl` and the default return URL |
| `returnUrl` | `string` | `/payment/success` | A path on `baseUrl`, used when the payment has no `redirectUrl`. `{returnToken}` is filled in |
| `customUiRoute` | `string` | none | Makes `checkoutUrl` point at your own page: `<baseUrl><customUiRoute>/<providerId>` |
| `testModeIndicators` | `{ showWarningBanners?, showTestBadges?, consoleWarnings? }` | all `true` | Banners and badges on the checkout page, and warnings in the server log and the browser console |

Default scenarios:

| Name | `id` | Outcome | `Payment.status` | Delay |
|---|---|---|---|---|
| Instant Success | `instant-success` | `paid` | `succeeded` | 0 ms |
| Delayed Success | `delayed-success` | `paid` | `succeeded` | 3000 ms |
| Cancelled Payment | `cancelled-payment` | `cancelled` | `canceled` | 1000 ms |
| Declined Payment | `declined-payment` | `failed` | `failed` | 2000 ms |
| Expired Payment | `expired-payment` | `expired` | `canceled` | 5000 ms |
| Pending Payment | `pending-payment` | `pending` | `pending` | 1500 ms |

A scenario is `{ id, name, description, outcome, delay?, method? }`. `outcome` is one of `paid`,
`failed`, `cancelled`, `expired` and `pending`. After a `paid`, `failed`, `cancelled` or `expired`
outcome, the checkout page sends the customer to the payment's redirect URL.

A scenario is applied like a provider webhook, so a settled payment does not move back: a
`succeeded` or refunded payment keeps its status whatever scenario is processed afterwards, while a
`failed` or `canceled` payment can still become `succeeded`.

Endpoints, all under `/api` and all without authentication. They only act on payments whose
`provider` is `test`, and on refunds of those payments:

| Endpoint | Request | Response |
|---|---|---|
| `GET /payload-billing/test/payment/:id` | `:id` is the payment's `providerId` (`test_pay_...`) | The checkout page (HTML) |
| `GET /payload-billing/test/config` | | `{ enabled, scenarios, methods, testModeIndicators, defaultDelay, customUiRoute }` (type `TestProviderConfigResponse`) |
| `POST /payload-billing/test/process` | `{ paymentId, scenarioId, method }`. `paymentId` is the `providerId`. `method` is `ideal`, `creditcard`, `paypal`, `applepay` or `banktransfer` | `{ success, status: 'processing', scenario, delay }`. The payment is updated after `delay` ms |
| `GET /payload-billing/test/status/:id` | | `{ status, scenario?, method? }`. `status` is the scenario outcome, not `Payment.status` |
| `POST /payload-billing/test/refund` | `{ refundId, outcome }` | `{ status }` of the refund |

A page of your own behind `customUiRoute` uses the `config`, `process` and `status` endpoints. The
demo app has one in
[dev/app/test-payment](https://github.com/xtr-dev/payload-billing/tree/main/dev/app/test-payment).

### Mollie

```typescript
import { mollieProvider } from '@xtr-dev/payload-billing/mollie'

mollieProvider({
  apiKey: process.env.MOLLIE_API_KEY!, // test_... or live_...
  redirectUrl: 'https://example.com/checkout/return?token={returnToken}',
})
```

Prerequisites:

- `pnpm add @mollie/api-client`.
- **A public HTTPS URL for your site.** The plugin sends Mollie a webhook URL with every payment,
  and Mollie has to reach it. On a development machine, run a tunnel (for example `ngrok http 3000`)
  and set `PAYLOAD_SERVER_URL` to the tunnel's `https://` URL. There is nothing to set up in the
  Mollie dashboard.

| Option | Type | Default | |
|---|---|---|---|
| `apiKey` | `string` | required | `mollieProvider()` throws without it |
| `webhookUrl` | `string` | `<server URL>/api/payload-billing/mollie/webhook` | See [Server URL](#server-url) |
| `redirectUrl` | `string` | none | Used when the payment has no `redirectUrl`. `{returnToken}` is filled in |
| other | | | Passed to `createMollieClient` from `@mollie/api-client` |

- Outside production (`NODE_ENV` is not `production`), a missing webhook URL falls back to
  `https://localhost:3000/api/payload-billing/mollie/webhook` and a missing redirect URL to
  `https://localhost:3000/payment/success`. Mollie cannot call localhost, so set the server URL.
- In production, creating a payment throws when the webhook URL or the redirect URL is missing,
  is not `https://`, or contains `localhost` or `127.0.0.1`.
- Amounts are sent as decimal strings in the currency's own precision: `5000` EUR is `"50.00"`,
  `5000` JPY is `"5000"`, `5000` KWD is `"5.000"`.
- The webhook is `POST /api/payload-billing/mollie/webhook` with the body `id=tr_...`.

### Stripe

```typescript
import { stripeProvider } from '@xtr-dev/payload-billing/stripe'

stripeProvider({
  secretKey: process.env.STRIPE_SECRET_KEY!, // sk_test_... or sk_live_...
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!, // whsec_...
})
```

Prerequisites:

- `pnpm add stripe`, and Stripe.js in your frontend to confirm payments.
- **A webhook secret.** Without `webhookSecret` the plugin registers no webhook endpoint, logs a
  warning at startup, and no payment ever leaves `pending`. In the Stripe dashboard, under
  Developers > Webhooks, add the endpoint `https://<your site>/api/payload-billing/stripe/webhook`
  with the events `payment_intent.succeeded`, `payment_intent.payment_failed`,
  `payment_intent.canceled` and `charge.refunded`, and copy its signing secret.
- Locally, `stripe listen --forward-to localhost:3000/api/payload-billing/stripe/webhook` forwards
  events and prints a secret to use as `STRIPE_WEBHOOK_SECRET`.

| Option | Type | Default | |
|---|---|---|---|
| `secretKey` | `string` | required | `stripeProvider()` throws without it |
| `webhookSecret` | `string` | none | Required in practice, see above |
| `apiVersion` | `string` | `'2025-08-27.basil'` | The Stripe API version the SDK is created with, whichever SDK version is installed |
| `returnUrl` | `string` | none | Stored as the payment's `redirectUrl` when it has none. `{returnToken}` is filled in |

- `payment.providerId` is the PaymentIntent id. The whole PaymentIntent, with its `client_secret`,
  is in `payment.providerData.raw`.
- A webhook request without a valid `stripe-signature` gets a 400.
- The plugin cannot issue Stripe refunds or pull a Stripe payment's status, see
  [What each provider supports](#what-each-provider-supports).

### Server URL

When Mollie has no `webhookUrl` or the test provider has no `baseUrl`, the plugin builds the URL
from the environment, checking in this order:

1. `PAYLOAD_SERVER_URL`
2. `PAYLOAD_PUBLIC_SERVER_URL`
3. `SERVER_URL`
4. `NEXT_PUBLIC_SERVER_URL`

`NEXT_PUBLIC_SERVER_URL` is checked last, and the plugin logs a warning when it uses it. Next.js
replaces every `process.env.NEXT_PUBLIC_*` with its value at `next build`, so an image built once
and deployed under another URL would send Mollie webhooks and test-checkout redirects to the URL it
was built with. Set one of the first three, which are read at runtime, or pass the URL in the
config:

```typescript
mollieProvider({
  apiKey: process.env.MOLLIE_API_KEY!,
  webhookUrl: `${process.env.PAYLOAD_SERVER_URL}/api/payload-billing/mollie/webhook`,
})
```

### Custom providers

A provider is an object of type `PaymentProvider`:

| Member | Signature | |
|---|---|---|
| `key` | `string` | The value stored in `payment.provider` |
| `initPayment` | `(payload, payment) => Partial<Payment>`, sync or async | Called while the payment is created. Start the payment at the provider and return the payment data with `providerId` set, plus `checkoutUrl` and `providerData` where they apply. Throw to refuse the payment |
| `onConfig` | `(config, pluginConfig) => void` | Optional. Runs while the Payload config is built, for example to register a webhook endpoint |
| `onInit` | `(payload) => void`, sync or async | Optional. Runs when Payload starts |
| `refundPayment` | `(payload, request: ProviderRefundRequest) => Promise<ProviderRefund>` | Optional. Without it, refunds of this provider's payments can only be recorded. A second call with the same `request.idempotencyKey` must return the same refund |
| `fetchRefunds` | `(payload, payment) => Promise<ProviderRefund[]>` | Optional. Lists the provider's refunds of a payment, for `syncPaymentRefunds` and `syncOpenRefunds` |
| `syncPayment` | `(payload, pluginConfig, payment) => Promise<boolean>` | Optional. Used by `syncPaymentFromProvider`. Returns whether the payment document was updated |

Two things the plugin does not do for a custom provider:

- The `provider` field accepts only `stripe`, `mollie` and `test`. Add your key to the field's
  options through `collections.payments.extend`, or the create fails validation.
- The function the built-in webhooks update a payment with is not exported. A webhook of your own
  updates the payment with `payload.update`, without the [backwards guard](#how-a-payment-moves)
  and the version check.

## Configuration

```typescript
billingPlugin({ providers: [/* ... */] })
```

| Option | Type | Default | |
|---|---|---|---|
| `providers` | `PaymentProvider[]` | `[]` | `undefined` and `null` entries are skipped, so `testProvider({ enabled: false })` can stay in the list |
| `collections` | `{ payments?, invoices?, refunds? }` | slugs `payments`, `invoices`, `refunds` | Each a slug string or `{ slug?, access?, extend? }`, see [below](#collection-slugs-and-extensions) |
| `customerRelationSlug` | `string` | none | Slug of your customers collection. Adds a `customer` relationship to invoices |
| `customerInfoExtractor` | `(customer) => CustomerInfo` | none | Fills the invoice's customer fields from the customer document, see [Customers](#customers) |
| `hooks` | `{ onRefundStatusChange?, onRefundSucceeded?, onRefundFailed? }` | none | See [Refund hooks](#refund-hooks) |
| `refundJobs` | `boolean \| { queue?, sweepSchedule? }` | off | See [Refund jobs](#refund-jobs) |
| `disabled` | `boolean` | `false` | Keeps the collections in the schema, so stored data stays, but denies all access to them, hides them in the admin panel and skips their hooks, the endpoints and the providers |

### Customers

Every invoice stores the customer's details on the invoice itself, in `customerInfo` and
`billingAddress`, so an invoice does not change when the customer record does. There are three
options for filling them.

**Option 1: `customerRelationSlug` and `customerInfoExtractor`.** When an invoice is created with a
`customer`, or its `customer` changes, the plugin loads that customer document and calls the
extractor. The result replaces any `customerInfo` passed alongside, and the `billingAddress` when
the extractor returns one. The extractor is synchronous. When it throws, the invoice is refused
with `Failed to extract customer information`.

```typescript
import type { CustomerInfoExtractor } from '@xtr-dev/payload-billing'

const customerInfoExtractor: CustomerInfoExtractor = (customer) => ({
  name: customer.name,
  email: customer.email,
  phone: customer.phone,
  company: customer.company,
  taxId: customer.taxId,
  billingAddress: customer.address, // { line1, line2?, city, state?, postalCode, country }
})

billingPlugin({ customerRelationSlug: 'customers', customerInfoExtractor })
```

An invoice for a guest leaves `customer` empty and passes a name and an email in `customerInfo`.
The extractor is not called. An invoice with neither is refused. The customer fields are read-only
in the admin panel with this option, so guest invoices are created through the Local API or REST.

**Option 2: `customerRelationSlug` only.** Give a `customer`, or a name and an email in `customerInfo`.
Nothing is copied: an invoice created with only a `customer` has empty customer fields.

**Option 3: neither.** There is no `customer` field. `customerInfo.name`, `customerInfo.email` and the
address fields `line1`, `city`, `postalCode` and `country` are required.

### Collection slugs and extensions

```typescript
billingPlugin({
  collections: {
    payments: 'billing-payments',
    invoices: {
      slug: 'bills',
      extend: (collection) => ({
        ...collection,
        fields: [...collection.fields, { name: 'customMessage', type: 'textarea' }],
      }),
    },
    refunds: { access: { create: isFinance } },
  },
})
```

`extend` receives the finished collection config and runs last, so it can change fields, hooks,
admin options and access. Spread the existing hooks when adding your own, as in
[React to a paid payment](#react-to-a-paid-payment): dropping them removes the plugin's behaviour.

### Access control

The default for `read`, `create`, `update` and `delete` on all three collections: the request's
user signed in through the admin collection (`admin.user`). Anonymous requests and users of other
auth collections are denied. API-key users of the admin collection count as its users. This covers
REST, GraphQL and the admin panel. The plugin's own work (webhooks, providers, `refundPayment`, the
refund jobs) uses the Local API without a user and is not affected.

> If customers sign up in the same collection as your staff, the default lets every customer in.
> See [Security and production](#security-and-production).

`access` replaces the operations it names. The others keep the default:

```typescript
import type { Access } from 'payload'

const isStaff: Access = ({ req }) => req.user?.role === 'staff'

billingPlugin({
  collections: {
    payments: { access: { read: isStaff, create: isStaff, update: isStaff, delete: () => false } },
    invoices: { access: { read: isStaff, create: isStaff, update: isStaff, delete: isStaff } },
    refunds: { access: { read: isStaff, create: isStaff, update: isStaff, delete: () => false } },
  },
})
```

Creating a refund reserves a payout, and with [refund jobs](#refund-jobs) sends it, so keep
`refunds.create` to staff.

To let customers from their own auth collection read their invoices and payments, return a query
from `read`. Payments have no customer field. They are reached through their invoice:

```typescript
billingPlugin({
  customerRelationSlug: 'customers',
  collections: {
    invoices: {
      access: {
        read: ({ req }) => {
          if (!req.user) return false
          if (req.user.collection === 'users') return true
          return { customer: { equals: req.user.id } }
        },
      },
    },
    payments: {
      access: {
        read: ({ req }) => {
          if (!req.user) return false
          if (req.user.collection === 'users') return true
          return { 'invoice.customer': { equals: req.user.id } }
        },
      },
    },
  },
})
```

A customer who can read a payment can read all of it, `providerData` and `returnToken` included.

### Refund hooks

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
  with the `req` you receive, as in [React to a paid payment](#react-to-a-paid-payment), and send
  the email from the job.
- An error thrown by a hook is logged and the refund is kept. The exception is a Payload call made
  with that `req` that fails: Payload has rolled the transaction back by then, so the whole
  request fails.

### Refund jobs

`refundJobs` sends reserved refunds through
[Payload's jobs queue](https://payloadcms.com/docs/jobs-queue/overview). It is off by default.

```typescript
billingPlugin({
  refundJobs: true, // or { queue: 'billing', sweepSchedule: '*/5 * * * *' }
})
```

| Option | Type | Default | |
|---|---|---|---|
| `queue` | `string` | `'default'` | The queue both tasks run in |
| `sweepSchedule` | `string \| false` | `'*/5 * * * *'` | Cron for the sweep task. With `false` the task is registered without a schedule and runs only when you queue it: `payload.jobs.queue({ task: REFUND_SWEEP_TASK_SLUG, input: {} })` |

It registers two tasks:

- `billingProcessRefund` (`REFUND_TASK_SLUG`) sends one refund. It is queued, in the same
  transaction, when a refund is created without a `providerId` or when `manual` is cleared on a
  pending refund. `refundPayment` sends its refund itself and queues nothing.
- `billingRefundSweep` (`REFUND_SWEEP_TASK_SLUG`) runs `processPendingRefunds` and then
  `syncOpenRefunds`: it sends refunds left `pending` by a provider outage and polls refunds the
  provider is still processing.

**Your app has to run the queue**, or refunds stay `pending`. Use `jobs.autoRun` on a long-running
server, or call `GET /api/payload-jobs/run` from a cron on serverless hosting. Both also queue the
scheduled sweep.

The option adds Payload's `payload-jobs` collection, and `payload-job-stats` for the schedule, so
create and run a migration on Postgres and SQLite.

### Environment variables

The plugin reads these itself:

| Variable | Used for |
|---|---|
| `PAYLOAD_SERVER_URL`, `PAYLOAD_PUBLIC_SERVER_URL`, `SERVER_URL`, `NEXT_PUBLIC_SERVER_URL` | The site's public origin, in that order, for the Mollie webhook URL and the test checkout. See [Server URL](#server-url) |
| `NODE_ENV` | With `production`, Mollie refuses missing, non-HTTPS and localhost URLs instead of falling back to localhost, and an enabled test provider makes Payload's initialization fail unless it has `allowInProduction` |
| `PAYLOAD_BILLING_LOG_LEVEL` | Level of the plugin's logger, for example `debug`. Defaults to `info` |
| `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` | `true` or `1` silences the startup warning on a database without transactions |

The examples in this README read the following, but the names are yours to choose, because you
pass the values in the config:

| Variable | Passed to |
|---|---|
| `MOLLIE_API_KEY` | `mollieProvider({ apiKey })` |
| `STRIPE_SECRET_KEY` | `stripeProvider({ secretKey })` |
| `STRIPE_WEBHOOK_SECRET` | `stripeProvider({ webhookSecret })` |

## Collections

All three collections are in the **Billing** group of the admin panel, with Payload's standard list
and edit views. Amounts are integers in the currency's smallest unit: cents for EUR and USD, whole
units for currencies without decimals such as JPY.

### Payments

| Field | Notes |
|---|---|
| `provider` | `'stripe'`, `'mollie'` or `'test'`. Required |
| `providerId` | The provider's payment id. Set by the plugin. Unique |
| `status` | See [How a payment moves](#how-a-payment-moves). Defaults to `pending` |
| `amount`, `currency` | Required. `currency` is checked on create only |
| `description` | Text, sent to the provider |
| `checkoutUrl` | Where to send the customer (Mollie, test). Read-only in the admin panel |
| `redirectUrl` | Where the customer goes afterwards, `{returnToken}` filled in |
| `returnToken` | Random token set on create. Read-only. Payments created before version 0.4.0 have none |
| `invoice` | The invoice this payment pays |
| `metadata` | JSON, yours |
| `providerData` | The provider's last response. Read-only in the admin panel |
| `refunds` | The payment's refunds, read from the refunds collection. See below |
| `version` | A counter the plugin raises on every update and uses to detect two provider updates arriving at once. Not related to Payload's document versions. Leave it out of your own updates |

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

### Invoices

| Field | Notes |
|---|---|
| `number` | Unique. Generated as `INV-<unix time in ms>` when left blank |
| `customer` | Relationship to your customers collection. Only with `customerRelationSlug` |
| `customerInfo` | `{ name, email, phone?, company?, taxId? }` |
| `billingAddress` | `{ line1, line2?, city, state?, postalCode, country }`. `country` is two letters |
| `status` | `draft` (default), `open`, `paid`, `void`, `uncollectible` |
| `currency` | ISO 4217 code. Defaults to `USD` |
| `items` | At least one `{ description, quantity, unitAmount }`. `quantity` is at least 1, `unitAmount` at least 0. `totalAmount` is calculated |
| `subtotal` | Sum of the items' `totalAmount`. Calculated |
| `discountAmount` | From 0 up to `subtotal`. Defaults to 0 |
| `taxAmount` | Defaults to 0 |
| `amount` | `subtotal` - `discountAmount` + `taxAmount`. Calculated |
| `dueDate` | Defaults to 30 days after creation |
| `paidAt` | Set when the status becomes `paid` |
| `payment` | Linked payment. Shown in the admin panel once the invoice is paid |
| `notes`, `metadata` | Text and JSON, yours |

Marking an invoice `paid`, on create or by an update, leaves its linked payment alone. Use it for
an invoice settled outside the provider, such as a bank transfer.

### Refunds

| Field | Notes |
|---|---|
| `payment` | Required |
| `amount`, `currency` | Required when recording. For a refund the plugin sends, they default to the refundable remainder and the payment's currency |
| `status` | `pending` (default), `processing`, `succeeded`, `failed`, `canceled` |
| `reason` | `duplicate`, `fraudulent`, `requested_by_customer`, `other` |
| `providerId` | The provider's refund id. Unique. Set when the provider accepts the refund, or by you to record one |
| `idempotencyKey` | Unique. Generated for a refund the plugin sends, unless given. Sent to the provider |
| `failureReason` | Why the refund failed or was canceled. Anyone who can read refunds can read it |
| `manual` | A record only: never sent or polled |
| `description` | Text. Sent to Mollie as the refund's description |
| `metadata` | JSON, yours. An object is sent to Mollie as the refund's metadata. The test provider reads `testScenario` from it |
| `providerData` | The provider's last response |

Mollie's refund statuses `queued`, `pending` and `processing` become `processing`, `refunded`
becomes `succeeded`, and `failed` and `canceled` keep their names.

## API reference

From `@xtr-dev/payload-billing`:

| Function | Arguments | Returns | Throws when |
|---|---|---|---|
| `billingPlugin` | `config?: BillingPluginConfig` | A Payload plugin | |
| `testProvider` | `config: TestProviderConfig` | A provider, or `undefined` when `enabled` is `false` | |
| `refundPayment` | `payload`, `{ paymentId, amount?, description?, reason?, metadata?, idempotencyKey? }` | `Promise<Refund>`, see [Issue a refund](#issue-a-refund) | The payment does not exist or is not refundable, the amount is too high, the provider cannot issue refunds, or the key was used for a different refund |
| `processRefund` | `payload`, `refundId` | `Promise<Refund>`. Sends one `pending` refund. A refund that has a `providerId`, is not `pending` or is `manual` is returned unchanged | The refund does not exist, or was created in a transaction that has not committed |
| `processPendingRefunds` | `payload` | `Promise<Refund[]>`: the refunds it processed, oldest first, whatever their outcome. Sends every `pending`, non-manual refund without a `providerId`. One that throws is logged, stays `pending` and is left out | |
| `syncPaymentRefunds` | `payload`, `payment: Payment` | `Promise<Refund[]>`: the payment's refunds as the provider reports them, created or updated. `[]` for a provider without `fetchRefunds` | The provider call fails |
| `syncOpenRefunds` | `payload` | `Promise<void>`. Runs `syncPaymentRefunds` for every payment with a `processing`, non-manual refund that has a `providerId` | A provider call fails |
| `syncPaymentFromProvider` | `payload`, `paymentId` | `Promise<Payment>`: the payment as stored afterwards | The payment does not exist, has no `providerId`, or its provider has no `syncPayment` (only Mollie has) |
| `removeStoredPaymentRefunds` | `payload` | `Promise<number>`. A one-time MongoDB cleanup after upgrading from 0.7.0 or older, see the [upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md) | |
| `getPluginLogger` | `payload` | The plugin's logger: a child of `payload.logger` at the level in `PAYLOAD_BILLING_LOG_LEVEL` | |
| `createContextLogger` | `payload`, `context: string` | `{ debug, info, warn, error }` that prefix messages with `[context]` | |

The refund and sync functions also throw when `billingPlugin` is not in that Payload instance's
config, or is `disabled`. A `pending` refund whose provider cannot
issue refunds is stored as `failed` by `processRefund` and `processPendingRefunds`, which calls
`onRefundFailed`.

Constants: `REFUND_TASK_SLUG`, `REFUND_SWEEP_TASK_SLUG`, `TEST_REFUND_SCENARIOS`.

From `@xtr-dev/payload-billing/stripe`: `stripeProvider(config)`.

From `@xtr-dev/payload-billing/mollie`: `mollieProvider(config)` and
`mapMollieStatusToPaymentStatus(status: string)`, which returns the `Payment.status` for a Mollie
payment status, as in the [table above](#how-a-payment-moves).

Types, from the main entry: `Payment`, `Invoice`, `Refund`, `PaymentStatus`, `InvoiceStatus`,
`RefundStatus`, `RefundReason`, `Address`, `InvoiceItem`, `CustomerInfo`, `BillingPluginConfig`,
`CustomerInfoExtractor`, `BillingCollectionAccess`, `RefundJobsConfig`, `RefundHook`,
`RefundHookArgs`, `PaymentProvider`, `ProviderData`, `InitPayment`, `ProviderRefund`,
`ProviderRefundRequest`, `StripeProviderConfig`, `MollieProviderConfig`, `TestProviderConfig`,
`AdvancedTestProviderConfig`, `TestProviderConfigResponse`, `PaymentScenario`, `PaymentOutcome`,
`PaymentMethod`, `RefundScenarioId`.

There are no `/client` or `/rsc` entry points.

## Databases and transactions

The plugin keeps documents in step by writing several of them in one request: a refund that
succeeds updates its payment, a payment that succeeds marks its invoice paid. These writes use the
request that triggered them.

| Database | Transactions |
|---|---|
| Postgres | Yes |
| MongoDB | Only as a replica set (a single node is enough) with `replicaSet` in the connection URL |
| SQLite | Only when the adapter is given `transactionOptions` |

**With transactions**, the related writes are committed or rolled back together with the document
being saved. If one of them fails, the request fails and nothing is stored.

**Without transactions**, a related write that fails is logged and the document you saved is kept.
That can leave a `succeeded` payment with an unpaid invoice. The plugin checks for this when
Payload starts and logs one warning, for example on SQLite:

```
Writes spanning several documents are not atomic on this database (SQLite). Reported for: @xtr-dev/payload-billing. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
```

The check opens a transaction and rolls it back, so it writes nothing, and the plugin starts even
when the check itself fails. It comes from
[`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), and other plugins that use it share
the one warning.

**Two provider updates of one payment at the same moment.** When two webhooks, or a webhook and
`syncPaymentFromProvider`, read the same payment at once, one of them is written and the other is
refused and logged as a version conflict. This holds on Postgres, SQLite and MongoDB, with or
without transactions. On other database adapters the plugin compares versions after reading again,
which narrows the window but does not close it.

**A related document that no longer exists** is not a failure. When a payment succeeds and its
invoice is gone, when an invoice is created and its payment is gone, or when a refund changes
and its payment is gone, the plugin logs a warning, skips that update and saves your document.
Refund hooks then get `payment: null`. This happens on MongoDB, which keeps the id of a deleted
document in the documents that point at it. On Postgres and SQLite, deleting an invoice clears
`payment.invoice`, and a payment that has refunds cannot be deleted.

**Write conflicts on MongoDB.** Two requests that change the same payment at the same moment can
collide, and MongoDB aborts one of them. `refundPayment`, `processRefund` and the refund sweeps
wait and try again themselves. Your own `payload.update` of a payment or refund is not retried:
repeat the request.

## Limits and known caveats

- Stripe: no refunds issued by the plugin, no status sync, no refund documents from webhooks, and
  no status updates at all without `webhookSecret`.
- The plugin does not compare a payment with its invoice, and an enabled test provider lets
  anyone settle test payments. See [Security and production](#security-and-production).
- A webhook whose processing fails is answered with 200 and not retried by the provider. See
  [Recover a missed webhook](#recover-a-missed-webhook).
- Hooks run before the transaction commits, both your own `afterChange` hooks and the
  [refund hooks](#refund-hooks).
- The provider is called before Payload validates the payment's other fields and inserts the
  document. A create that fails after that point, on a field that fails validation or on a
  database error, leaves a payment at the provider that has no document.
- Refund checks need Payload to read from the primary database, and at most 1000 refunds per
  payment are counted.
- Invoice numbers come from the clock. Two invoices created in the same millisecond get the same
  number, and the second create fails on the unique `number`. Pass your own `number` if you create
  invoices in parallel.
- The test provider, and Mollie's default webhook URL, assume Payload's API is served under `/api`.
- With Stripe, the `payloadPaymentId` key the plugin adds to the PaymentIntent's metadata is always
  empty, because the PaymentIntent is created before the payment document has an id.
- The `provider` field lists only the three built-in providers, see
  [Custom providers](#custom-providers).

## Troubleshooting

- **A payment stays `pending`.** Look at the webhook deliveries in the provider's dashboard. For
  Stripe, check that `webhookSecret` is set: without it there is no endpoint. For Mollie, check
  that the webhook URL is your public HTTPS address, then pull the payment with
  `syncPaymentFromProvider`. The webhook finds the payment by its `providerId`.
- **Mollie refuses the payment because of its URL.** The webhook URL or redirect URL is not a
  public HTTPS address. Set the [server URL](#server-url), during development to your tunnel's URL.
- **The invoice is not marked paid.** The payment needs its `invoice` set, has to reach
  `succeeded`, and has to be in the invoice's currency for at least the invoice's `amount`. An
  invoice created without `currency` is in USD. The log names the payment and the invoice when
  they do not match.
- **`Provider <key> not found.`** The provider is not in `providers`, or it is the test provider
  with `enabled: false`.
- **`Billing plugin not initialized`.** `getPayload` was called with a config other than the one
  the plugin is in, or the plugin is `disabled`.
- **TypeScript asks for `status` on create.** `status` has a default on all three collections, but
  Payload's generated types make it required. Pass it.
- **Problems after upgrading.** See the
  [upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md), which also
  list errors specific to older versions.

Set `PAYLOAD_BILLING_LOG_LEVEL=debug` for more detail in the log.

## Upgrading, contributing, license

- [UPGRADING.md](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md): what to do
  when moving between versions.
- [CONTRIBUTING.md](https://github.com/xtr-dev/payload-billing/blob/main/CONTRIBUTING.md): the demo
  app and how to run the tests on each database.
- License: MIT.
