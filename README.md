# Payload Billing

<p align="center">
  <img src="https://raw.githubusercontent.com/xtr-dev/payload-billing/main/.github/assets/logo.svg" width="96" height="96" alt="">
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@xtr-dev/payload-billing"><img src="https://img.shields.io/npm/v/@xtr-dev/payload-billing?style=flat" alt="npm version"></a>
  <a href="https://github.com/xtr-dev/payload-billing/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/xtr-dev/payload-billing/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://payloadcms.com"><img src="https://img.shields.io/npm/dependency-version/@xtr-dev/payload-billing/peer/payload?style=flat" alt="Payload peer dependency range"></a>
  <a href="https://github.com/xtr-dev/payload-billing/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@xtr-dev/payload-billing?style=flat" alt="licence"></a>
  <a href="https://plugins.xtr.dev/billing/"><img src="https://img.shields.io/badge/docs-plugins.xtr.dev-informational?style=flat" alt="documentation"></a>
</p>

A [Payload CMS](https://payloadcms.com) 3 plugin for one-off payments. It adds `payments`,
`invoices` and `refunds` collections. When your server creates a payment document, the plugin
starts the payment at a provider, the service that collects the money: Mollie, Stripe, or a
built-in test provider that needs no account. The plugin registers the webhook endpoint through
which the provider reports the result, and updates the payment from it. Invoices are optional: a
payment that is linked to an invoice marks it paid.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-billing/main/.github/assets/screenshots/test-provider-checkout.png" width="420" alt="The test provider's checkout page for a EUR 189.00 payment, with iDEAL and the Instant Success scenario selected above the Process Test Payment button."></p>

It is for developers who sell from a Payload site (orders, tickets, bookings) and want the
payments and invoices as Payload documents.

The three providers do not support the same things:

| | Test provider | Mollie | Stripe |
|---|---|---|---|
| Take a payment | Checkout page served by the plugin | Mollie's hosted checkout page | A PaymentIntent (Stripe's object for one payment) that your own page confirms with Stripe.js, Stripe's browser library |
| Status updates | From the checkout page | Webhook | Webhook, only with the provider's `webhookSecret` option set |
| Ask the provider for a payment's current status (`syncPaymentFromProvider`) | No, the call throws | Yes. Fetches the payment from Mollie and applies it as the webhook would | No, the call throws |
| Issue refunds | Simulated | Yes | No |
| Refund documents for refunds made at the provider | Not applicable | Yes | No, only the payment's status changes |

It does not do subscriptions or recurring billing, Stripe Checkout sessions, refunds through
Stripe, partial payments of an invoice, tax calculation, invoice PDFs or emails. It ships no React
components and no frontend apart from the test provider's checkout page.

```typescript
// payload.config.ts
import { buildConfig } from 'payload'
import { billingPlugin, testProvider } from '@xtr-dev/payload-billing'

export default buildConfig({
  // ...
  plugins: [
    // The test provider refuses to run in production, so it is switched off there
    billingPlugin({ providers: [testProvider({ enabled: process.env.NODE_ENV !== 'production' })] }),
  ],
})
```

```typescript
// On your server, for example in a route handler
const payment = await payload.create({
  collection: 'payments',
  data: {
    provider: 'test',
    amount: 5000, // in the currency's smallest unit: EUR 50.00
    currency: 'EUR',
    status: 'pending', // the default, but Payload's generated types require it
    description: 'Order 123',
  },
})
// Send the customer to payment.checkoutUrl, the absolute URL of a page that the test provider
// serves from your own app.
// Once they have paid there, payment.status is 'succeeded'.
```

This runs on localhost as it is. With `provider: 'mollie'` the same call needs a public HTTPS URL
that Mollie can reach, see [Go live with Mollie](#go-live-with-mollie).

**v0.x**: minor versions may contain breaking changes until 1.0. See the
[changelog](https://github.com/xtr-dev/payload-billing/blob/main/CHANGELOG.md) and the
[upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md). Report problems
in the [issue tracker](https://github.com/xtr-dev/payload-billing/issues). The repository has a
[demo app](https://github.com/xtr-dev/payload-billing/tree/main/dev).

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Security defaults](#security-defaults)
- [How a payment moves](#how-a-payment-moves)
- [Go live with Mollie](#go-live-with-mollie)
- [Go live with Stripe](#go-live-with-stripe)
- [React to a paid payment](#react-to-a-paid-payment)
- [Create an invoice and charge it](#create-an-invoice-and-charge-it)
- [Refund a payment](#refund-a-payment)
- [Let customers read their own payments](#let-customers-read-their-own-payments)
- [Limits and known caveats](#limits-and-known-caveats)
- [Troubleshooting](#troubleshooting)
- [More documentation](#more-documentation)

## Requirements

| | |
|---|---|
| Payload | `^3.37.0`. The test suite runs on 3.90 |
| Node.js | `^18.20.2` or `>=20.9.0` |
| Database | SQLite, Postgres or MongoDB. Use one with transactions in production: Postgres, MongoDB as a replica set, or SQLite with `transactionOptions`. [Databases and transactions](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#databases-and-transactions) explains what changes without them |
| `stripe` | `>=18.5.0 <23`, only if you use Stripe |
| `@mollie/api-client` | `^3.7.0` or `^4`, only if you use Mollie |

The plugin does not import Next.js or React. It registers Payload endpoints and collections, so it
runs wherever Payload does.

## Quick start

This uses only the test provider: no account, no provider SDK and no secrets. It ends with a
payment that is `succeeded` and an invoice that is `paid`. It assumes a Payload 3 app with Next.js
on `http://localhost:3000`.

**1. Install the plugin.**

```bash
pnpm add @xtr-dev/payload-billing
```

**2. Add it to `payload.config.ts`** with the test provider. The `payload.config.ts` example at
the top of this page is the whole change.

**3. Update the types and the schema.**

```bash
pnpm payload generate:types
```

In development, Postgres and SQLite push the three new collections to the database themselves, and
MongoDB needs nothing. Where you deploy with migrations, create and run one:
`pnpm payload migrate:create billing`, then `pnpm payload migrate`. There is no import map step:
the plugin adds no admin components.

**4. Add a route that creates an invoice and a payment for it**, in `src/app/checkout/route.ts`,
next to Payload's `(payload)` folder and not inside it. Your server creates both documents through
Payload's Local API and gives the browser only the checkout URL. The invoice is optional. It is
here to show how a payment marks it paid.

```typescript
import config from '@payload-config'
import { getPayload } from 'payload'

export async function POST(request: Request) {
  const payload = await getPayload({ config })

  // Work out what the customer owes on the server. Never take the amount from the request.
  const invoice = await payload.create({
    collection: 'invoices',
    data: {
      status: 'open', // a label for "sent, not paid yet". The default is 'draft'
      currency: 'EUR',
      // Name, email and these four address fields are required unless you configure a customers
      // collection, see "Create an invoice and charge it"
      customerInfo: { name: 'Ada Lovelace', email: 'ada@example.com' },
      billingAddress: { line1: 'Keizersgracht 1', city: 'Amsterdam', postalCode: '1015 CJ', country: 'NL' },
      items: [{ description: 'Workshop ticket', quantity: 2, unitAmount: 2500 }], // 2 x EUR 25.00
    },
  })

  const payment = await payload.create({
    collection: 'payments',
    data: {
      provider: 'test',
      status: 'pending',
      // The plugin calculated invoice.amount from the items: 5000. Payload's generated types
      // make a calculated field optional, hence the `!`.
      amount: invoice.amount!,
      currency: invoice.currency,
      description: `Invoice ${invoice.number}`, // the number was generated: INV-<timestamp>-<3 digits>
      invoice: invoice.id,
      // Where the customer goes after paying. The plugin replaces {returnToken} with a random
      // token that it stores on the payment as payment.returnToken.
      redirectUrl: `${new URL(request.url).origin}/checkout/return?token={returnToken}`,
    },
  })

  return Response.json({ checkoutUrl: payment.checkoutUrl })
}
```

**5. Add the return route**, in `src/app/checkout/return/route.ts`. It finds the payment by the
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
    depth: 1, // payment.invoice is the invoice document, not its id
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

Open the `checkoutUrl` in a browser. The page lists payment methods and scenarios, where a
scenario decides how the payment ends. Pick a method and **Instant Success**, and press
**Process Test Payment**. Two seconds later the page sends you to the return route, which answers:

```json
{"payment":"succeeded","invoice":"paid"}
```

Both documents are also in the admin panel under **Billing**. With **Declined Payment** the return
route answers `{"payment":"failed","invoice":"open"}`.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-billing/main/.github/assets/screenshots/admin-invoice-paid.png" width="820" alt="An invoice in the Payload admin panel with status Paid and its Payment field linked to the payment that paid it."></p>

- If your app runs on another port or host, set the environment variable `PAYLOAD_SERVER_URL`
  (for example `http://localhost:4000`). The plugin reads it itself and builds the test provider's
  `checkoutUrl` and Mollie's webhook URL from it. It does not read `serverURL` from your Payload
  config. With only `serverURL` set, `checkoutUrl` still points at `http://localhost:3000`, and in
  production Mollie payments fail for lack of a webhook URL. With only `PAYLOAD_SERVER_URL` set,
  the plugin works and Payload's `serverURL` stays empty. To set both from one value, write
  `serverURL: process.env.PAYLOAD_SERVER_URL` in your Payload config.
- On SQLite, and on MongoDB without a replica set, Payload logs a warning from the plugin at
  startup about writes that are not atomic. It does not affect the quick start.

Next: read [Security defaults](#security-defaults), then go live with
[Mollie](#go-live-with-mollie) or [Stripe](#go-live-with-stripe).

## Security defaults

- **Who can read and write the billing collections.** Over REST, GraphQL and the admin panel:
  every user who signed in through the collection Payload uses for the admin panel (`admin.user`,
  normally `users`), and nobody else. Anonymous visitors and users of other auth collections are
  denied. There is no role check, and access includes `delete`. So if your customers sign up in
  that same collection, every customer can read all invoices, set a payment to `succeeded` and
  create refunds, until you set
  [`access`](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#access-control)
  yourself. `status` is an ordinary field, so access control is the only guard on it. Your own
  server code and the plugin use the Local API, which skips these checks.
- **The test provider refuses to run in production.** Its endpoints take no authentication:
  whoever has a test payment's `checkoutUrl` can mark that payment paid. With the provider enabled
  and `NODE_ENV` set to `production`, Payload's first initialization fails with an error that
  names the `allowInProduction` option. A Next.js server keeps running after that and answers
  later requests without having run the plugin's initialization. On those requests the provider's
  endpoints answer 403 and creating a test payment throws. Pass
  [`allowInProduction: true`](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#in-production)
  only on a staging or demo server. The endpoints only act on payments whose provider is `test`.
- **Create payments on the server, from `invoice.amount` and `invoice.currency`.** The plugin does
  not stop you creating a payment for another amount. It only declines to mark the invoice paid,
  see [Create an invoice and charge it](#create-an-invoice-and-charge-it).
- **The return token is a secret for one payment.** It is in the return URL, so it ends up in
  browser history and logs. It does not expire and is not single-use: the same URL finds the
  payment for as long as the document exists. On the return route, show only what the customer
  may see.
- **Webhooks.** Stripe requests are verified with `webhookSecret`. Mollie's webhook carries only
  Mollie's id of a payment, and the plugin fetches that payment from Mollie instead of trusting
  the request.

Before deploying, check three more things:

- **The site's URL is read when the server starts, not when it is built.** Set
  `PAYLOAD_SERVER_URL`. Next.js fixes `NEXT_PUBLIC_*` variables at `next build`. With only
  `NEXT_PUBLIC_SERVER_URL` set, an image built once and deployed under another URL sends Mollie the
  webhook URL it was built with, see
  [Server URL](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#server-url).
- **The database has transactions, and Payload reads from the primary.** Without transactions, a
  failed write can leave a `succeeded` payment with an unpaid invoice. The primary is the database
  node that takes the writes, as opposed to a read replica or a MongoDB secondary. A replica can
  lag behind, and the check that keeps refunds below a payment's amount has to see a refund that
  was just written. On a lagging replica, two refunds made at the same moment can both be paid.
- **Migrations have run** on Postgres and SQLite, or the tables of the three collections do not
  exist.

## How a payment moves

1. Your server creates a payment document. A hook calls the provider, which returns its own id for
   the payment and, for Mollie and the test provider, a `checkoutUrl`. If the provider call fails,
   the create throws and no document is stored.
2. The customer pays on the provider's page (Mollie, test provider) or in your Stripe.js form.
3. The provider reports the result to the plugin's webhook, which updates `payment.status`. A
   payment that becomes `succeeded` marks its linked invoice `paid`, if it covers the invoice.
4. The customer comes back to the payment's `redirectUrl`. Mollie and the test provider send the
   customer there after a failed or canceled payment too. The webhook and the customer arrive
   independently: your return route can answer while the payment is still `pending`. Say that the
   payment is being processed and ask again after a few seconds.

A payment has two ids, and this documentation keeps them apart:

| Name here | Field | Example | Used by |
|---|---|---|---|
| Payment id | `payment.id` | `42` | The exported functions `refundPayment` and `syncPaymentFromProvider`, and every Payload call |
| Provider payment id | `payment.providerId` | `tr_...` (Mollie), `pi_...` (Stripe), `test_pay_...` | The provider, its dashboard and webhooks, and the test provider's endpoints |

`amount` is an integer in the currency's smallest unit: cents for EUR, whole yen for JPY, which
has no decimals, and thousandths for KWD, which has three. The plugin converts it to Mollie's
decimal notation for all three kinds. Stripe gets the integer unchanged.

`payment.status` is one of `pending`, `processing`, `succeeded`, `failed`, `canceled`,
`partially_refunded` and `refunded`. A provider's update never moves a `succeeded` or refunded
payment back to an earlier status.
[docs/payments.md](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md) has the
mapping from each provider's statuses, the fields of a payment, the return token, and what to do
when a webhook was missed.

## Go live with Mollie

1. `pnpm add @mollie/api-client`
2. Give your site a public HTTPS URL and put it in the environment variable `PAYLOAD_SERVER_URL`.
   The plugin sends Mollie a webhook URL with every payment, and Mollie has to reach it. This
   holds on a development machine too: run a tunnel (for example `ngrok http 3000`) and use the
   tunnel's `https://` URL. There is nothing to set up in the Mollie dashboard.
3. Add the provider:

   ```typescript
   import { mollieProvider } from '@xtr-dev/payload-billing/mollie'

   billingPlugin({
     // The test provider can stay in this list next to Mollie
     providers: [mollieProvider({ apiKey: process.env.MOLLIE_API_KEY! })], // test_... or live_...
   })
   ```

4. In the quick start's checkout route, set `provider: 'mollie'`, and build `redirectUrl` from
   your public URL. Send the browser to `payment.checkoutUrl`, which is Mollie's checkout page.

With a `test_...` key, Mollie's checkout page lets you choose the outcome, and the return route
answers as in the quick start once Mollie has called the webhook. In production, creating a
payment throws when the webhook URL or the `redirectUrl` is missing, is not `https://` or points
at localhost.

## Go live with Stripe

1. `pnpm add stripe`, and in your frontend `@stripe/stripe-js`, the package that loads Stripe.js.
2. In the Stripe dashboard, under Developers > Webhooks, add the endpoint
   `https://<your site>/api/payload-billing/stripe/webhook` with the events
   `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled` and
   `charge.refunded`, and copy its signing secret. On a development machine,
   `stripe listen --forward-to localhost:3000/api/payload-billing/stripe/webhook` forwards events
   and prints a secret.
3. Add the provider. Without `webhookSecret` the plugin registers no webhook endpoint and no
   payment ever leaves `pending`.

   ```typescript
   import { stripeProvider } from '@xtr-dev/payload-billing/stripe'

   billingPlugin({
     providers: [
       stripeProvider({
         secretKey: process.env.STRIPE_SECRET_KEY!, // sk_test_... or sk_live_...
         webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!, // whsec_...
       }),
     ],
   })
   ```

4. Stripe has no `checkoutUrl`. In the quick start's checkout route, set `provider: 'stripe'` and
   return the PaymentIntent's client secret, which the browser needs to confirm the payment:

   ```typescript
   // `payment` is the document from payload.create. providerData.raw is the PaymentIntent.
   // payment.redirectUrl already has {returnToken} replaced by the payment's token.
   const intent = (payment.providerData as { raw: { client_secret: string } }).raw
   return Response.json({ clientSecret: intent.client_secret, returnUrl: payment.redirectUrl })
   ```

5. In the browser, follow Stripe's
   [Payment Element guide](https://docs.stripe.com/payments/accept-a-payment?ui=elements). The
   route above replaces its "create a PaymentIntent" step. Its last step becomes:

   ```typescript
   // `stripe` and `elements` come from Stripe.js, as set up in Stripe's guide.
   // `clientSecret` and `returnUrl` are the values your checkout route returned.
   const { error } = await stripe.confirmPayment({
     elements,
     clientSecret,
     confirmParams: { return_url: returnUrl },
   })
   ```

To check the result, use an `sk_test_...` key and pay with Stripe's test card
`4242 4242 4242 4242`, any future expiry date and any CVC. Stripe.js sends the browser to
`returnUrl`. The return route answers `{"payment":"pending","invoice":"open"}` until Stripe has
delivered `payment_intent.succeeded` to the webhook, and `{"payment":"succeeded","invoice":"paid"}`
after that.

## React to a paid payment

The plugin has no "payment succeeded" option. Add a Payload `afterChange` hook to the payments
collection through `extend`, and have it queue a
[Payload job](https://payloadcms.com/docs/jobs-queue/overview) that does the work:

```typescript
import type { CollectionAfterChangeHook } from 'payload'

// Statuses of a payment that has been paid. A refunded payment was paid first.
const PAID = ['succeeded', 'partially_refunded', 'refunded']

const queueFulfilment: CollectionAfterChangeHook = async ({ doc, previousDoc, operation, req }) => {
  const wasPaid = operation === 'update' && PAID.includes(previousDoc?.status)
  if (doc.status !== 'succeeded' || wasPaid) return doc

  // 'fulfilOrder' is a task you define in your Payload config under jobs.tasks.
  // Passing `req` inserts the job in the same transaction as the payment update.
  await req.payload.jobs.queue({ task: 'fulfilOrder', input: { paymentId: doc.id }, req })
  return doc
}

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
})
```

Do the work in the job and not in the hook: the hook runs before the new status is committed, and
a hook that throws undoes the payment update without the provider sending it again.
[Run work when a payment is paid](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#run-work-when-a-payment-is-paid)
has the task definition and the details.

## Create an invoice and charge it

The [quick start](#quick-start) creates an invoice and a payment for it. An invoice can also carry
a discount and tax:

```typescript
const invoice = await payload.create({
  collection: 'invoices',
  data: {
    // status, currency, customerInfo and billingAddress as in the quick start
    items: [{ description: 'Website development', quantity: 40, unitAmount: 15000 }],
    discountAmount: 50000, // at most the subtotal
    taxAmount: 115500, // the plugin does not calculate tax
  },
})
// invoice.subtotal is 600000, invoice.amount is 600000 - 50000 + 115500 = 665500
```

- **A payment marks its invoice paid only when it covers it.** Set `payment.invoice`. When that
  payment becomes `succeeded`, the invoice becomes `paid` and gets a `paidAt`, provided the
  payment is in the invoice's currency and its `amount` is at least `invoice.amount`. Otherwise
  the payment is still `succeeded`, the invoice keeps its status and a warning is logged. An
  invoice created without `currency` is in `USD`.
- **One payment pays an invoice.** Payments below the invoice amount are not added up. After a
  failed or canceled payment, create a new payment for the same invoice. Nothing stops two
  payments for one invoice from both succeeding, so do not offer a second one while the first is
  `pending`. When a second one does succeed, the invoice keeps the payment that paid it and a
  warning names both payments.
- **A `void` or `uncollectible` invoice keeps its status when a payment arrives for it.** The
  payment is still `succeeded`. The invoice gets the payment in `payment` and the time in
  `paidAt`, and a warning is logged. Find these invoices with
  `where: { and: [{ status: { in: ['void', 'uncollectible'] } }, { payment: { exists: true } }] }`,
  then refund the payment or set the invoice's status yourself, see
  [Invoices](https://github.com/xtr-dev/payload-billing/blob/main/docs/reference.md#invoices).
- **Marking an invoice paid yourself leaves its payment alone.** Use it for an invoice paid outside
  the provider. Refunding the payment does not change the invoice either.
- The plugin sets only `paid`. `draft` (the default) and `open` are labels for your own use.
  `void` and `uncollectible` are yours to set too, and keep a payment from marking the invoice
  paid.
- `customerInfo` and `billingAddress` are required because no customers collection is configured.
  With the `customerRelationSlug` option an invoice can point at a customer document instead, see
  [Customers](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#customers).

## Refund a payment

A refund is a document in the `refunds` collection. The plugin can issue refunds through Mollie
and the test provider. For Stripe it can only store a refund that you made in the Stripe dashboard.

```typescript
import { refundPayment } from '@xtr-dev/payload-billing'

const refund = await refundPayment(payload, {
  paymentId: payment.id, // the payment id, not payment.providerId
  amount: 1000, // cents. Omit to refund everything that is left
  reason: 'requested_by_customer', // optional. Or 'duplicate', 'fraudulent', 'other'
})

if (refund.status === 'failed') {
  // The provider refused. refund.failureReason says why.
}
```

**Check `refund.status`.** The call throws when the payment cannot be refunded at all (wrong
status, amount too high, a Stripe payment). A refund that the provider refuses does not throw: it
is returned as `failed`. A refund for which the provider could not be reached is returned as
`pending`, and a refund Mollie has accepted is `processing` until Mollie has paid it out.

Which function to call. The three functions are exported from `@xtr-dev/payload-billing`:

| Situation | Mollie, test provider | Stripe |
|---|---|---|
| Pay money back from your code | `refundPayment`. Call it after the request that decided on the refund has committed, not from a hook inside it: a payout cannot be rolled back | Refund in the Stripe dashboard |
| Staff create a refund in the admin panel or over REST | Turn on the `refundJobs` option, or the refund is stored and never sent | The create is refused, unless the refund has Stripe's refund id in `providerId` (last row) or has `manual` set, which keeps it as a record that is never sent |
| A refund stayed `pending` because the provider was unreachable | `processPendingRefunds(payload)` from a cron, or `refundJobs` | Does not occur |
| A refund is `processing` and Mollie's webhook cannot reach you | `syncOpenRefunds(payload)` from a cron, or `refundJobs` | Does not occur |
| The refund was made in the provider's dashboard | Mollie: nothing, the webhook creates the refund document | The webhook updates only the payment's status. To have a refund document as well, create one with Stripe's refund id (`re_...`) in `providerId` |

`refundJobs` is an option of the plugin and is off by default:

```typescript
billingPlugin({
  providers: [/* ... */],
  refundJobs: true, // or { queue: 'billing', sweepSchedule: '*/5 * * * *' }
})
```

It registers two tasks in [Payload's jobs queue](https://payloadcms.com/docs/jobs-queue/overview).
One sends each new refund document that has no `providerId`. The other runs
`processPendingRefunds` and `syncOpenRefunds` every five minutes. Your app has to run the queue,
and on Postgres and SQLite the option needs a migration.

[docs/refunds.md](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md) has the
full table, every outcome of `refundPayment`, idempotency keys, refund hooks, refund jobs and how
concurrent refunds are kept below the payment's amount.

## Let customers read their own payments

By default only users of the admin collection can read the billing collections.
[Let customers read their own payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#let-customers-read-their-own-payments)
has a config that lets users of a separate `customers` auth collection read their own invoices and
payments over REST and GraphQL. It also hides `providerData`, which for Stripe holds the
PaymentIntent's client secret, and `returnToken` from them.

## Limits and known caveats

- The plugin sends the provider an amount, a currency, a description and the URLs. You cannot
  choose a Mollie payment method or locale, or a Stripe customer, per payment.
- A webhook whose processing fails on your side (a database error, a hook of yours that throws,
  Mollie not answering) is answered with 500 and logged, and the provider delivers it again
  later. Its dashboard shows those deliveries as failed. On a database without transactions a
  payments hook that threw is not run again for that payment, see
  [Recover a missed webhook](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#recover-a-missed-webhook).
- Payments that stay `pending` are not expired unless you turn on the `pendingPaymentExpiry`
  option, which asks the provider before it cancels one. It cannot ask Stripe or the test
  provider, so their payments stay `pending`. See
  [Expire pending payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#expire-pending-payments).
- A new payment for an invoice that is `paid`, `void` or `uncollectible` is refused with 400.
  Nothing prevents a double submit of your checkout from creating two payments while the invoice
  is still open, and both can be paid. The invoice keeps the first, the second stays `succeeded`,
  and the plugin refunds nothing: it calls your `onDuplicatePayment` hook. See
  [Two payments for one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#two-payments-for-one-invoice).
- A new payment's fields are validated before the provider is called, so a create that fails
  validation starts nothing at the provider. A create that fails after the provider call (the
  insert fails, or a hook of yours throws on a database with transactions) leaves a payment at
  the provider that has no document; the plugin cannot cancel it there. It logs an error with
  the provider's payment id, except for a Local API create on a database without transactions.
  See [What happens on create](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#what-happens-on-create).
- A create that the plugin refuses (unknown provider, refund amount too high) throws Payload's
  `APIError` with status 400 and the reason as its message. REST answers with that status and
  message, and the admin panel shows it. An error from the provider itself, or from a hook of
  yours, is still an HTTP 500 with Payload's generic message and the reason in the server log.
- Refund checks need Payload to read from the primary database, and at most 1000 refunds per
  payment are counted.
- A generated invoice number is the clock's millisecond and three random digits. One server never
  hands out the same number twice. Two servers that create an invoice in the same millisecond draw
  the same digits once in a thousand times; the second create then fails on the unique `number`
  and can be sent again.
- The test provider's `checkoutUrl` and Mollie's default webhook URL assume Payload's API is
  served under `/api`. With another `routes.api`, pass Mollie's `webhookUrl` option yourself. The
  test provider's checkout page has no such option.

## Troubleshooting

- **A payment stays `pending`.** Look at the webhook deliveries in the provider's dashboard. For
  Stripe, check that `webhookSecret` is set. For Mollie, check that the webhook URL is your public
  HTTPS address, then call `syncPaymentFromProvider`.
- **Mollie refuses the payment because of its URL.** The webhook URL or redirect URL is not a
  public HTTPS address. Set `PAYLOAD_SERVER_URL`, during development to your tunnel's URL.
- **The invoice is not marked paid.** The payment needs its `invoice` set, has to reach
  `succeeded`, and has to cover the invoice. The log names the payment and the invoice when they
  do not match. An invoice that is `void` or `uncollectible`, or that another payment has paid
  already, is not marked paid either; the log says which.
- **`Invoice <id> is already paid; another payment for it would charge the customer twice`**, or
  `Invoice <id> is void` / `is uncollectible`. A payment was created for an invoice that needs
  none. For a `void` or `uncollectible` invoice you do want paid, set its status to `open` first.
- **`Provider <key> not found.`** The provider is not in `providers`, or it is the test provider
  with `enabled: false`.
- **Payload fails to start with an error about `testProvider`.** The test provider is enabled
  while `NODE_ENV` is `production`.
- **`Billing plugin not initialized`.** `getPayload` was called with a config other than the one
  the plugin is in, or the plugin's `disabled` option is set.
- **Problems after upgrading.** See the
  [upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md), which also
  list errors specific to older versions.

Set `PAYLOAD_BILLING_LOG_LEVEL=debug` for more detail in the log.

## More documentation

The `docs` folder is not in the npm package. The links go to GitHub.

- [Payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md): statuses, the
  return token, running work when a payment is paid, missed webhooks, two payments for one
  invoice, expiring pending payments.
- [Providers](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md): options,
  endpoints and scenarios of each provider, the server URL, custom providers.
- [Refunds](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md): issuing,
  recording and following refunds, refund hooks and jobs.
- [Configuration](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md): all
  plugin options, customers, access control, environment variables, databases and transactions.
- [Reference](https://github.com/xtr-dev/payload-billing/blob/main/docs/reference.md): collection
  fields and exported functions, constants and types.
- [Upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md) and
  [contributing](https://github.com/xtr-dev/payload-billing/blob/main/CONTRIBUTING.md), with the
  demo app and how to run the tests on each database.

License: MIT.
