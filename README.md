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

A [Payload CMS](https://payloadcms.com) 3 plugin that takes payments. It adds `payments`,
`invoices` and `refunds` collections. When your server creates a payment document, the plugin
starts the payment at a provider, the service that collects the money: Mollie, Stripe, or a
built-in test provider that needs no account.

The plugin registers the webhook endpoint through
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
| Ask the provider for a payment's current status (`syncPaymentFromProvider`) | No, the call throws | Yes. Fetches the payment from Mollie and applies it as the webhook would | Yes. Retrieves the PaymentIntent and stores its status as the webhook would. Refunds are not read |
| Issue refunds | Simulated | Yes | No |
| Save a payment method and charge it later (`recurring`) | Yes, simulated | Yes | Yes |
| Refund documents for refunds made at the provider | Not applicable | Yes | No, only the payment's status changes |

It does not schedule subscriptions or renewals: it charges a saved payment method when your code
creates a renewal payment. It does not do Stripe Checkout sessions, refunds through Stripe,
partial payments of an invoice, or emails. It calculates tax from the rates you put on
the lines, and does not decide which rate applies or check tax ids. It ships no React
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
- [Set `access`: who may read and write](#set-access-who-may-read-and-write)
- [Other security defaults](#other-security-defaults)
- [Before you deploy](#before-you-deploy)
- [How a payment moves](#how-a-payment-moves)
- [Go live with Mollie](#go-live-with-mollie)
- [Go live with Stripe](#go-live-with-stripe)
- [React to a paid payment](#react-to-a-paid-payment)
- [Create an invoice and charge it](#create-an-invoice-and-charge-it)
- [Refund a payment](#refund-a-payment)
- [Invoice PDFs](#invoice-pdfs)
- [Limits and known caveats](#limits-and-known-caveats)
- [Troubleshooting](#troubleshooting)
- [Live demo](#live-demo)
- [Works with](#works-with)
- [More documentation](#more-documentation)

## Requirements

| | |
|---|---|
| Payload | `^3.37.0`. The test suite runs on 3.96, and most of it on 3.37.0 with Postgres and MongoDB as well |
| Node.js | `^22.23.5`, `^24.22.3` or `>=26.13.1` |
| Database | SQLite, Postgres or MongoDB. Use one with transactions in production: Postgres, MongoDB as a replica set, or SQLite with `transactionOptions`. [Databases and transactions](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#databases-and-transactions) explains what changes without them |
| `stripe` | `>=18.5.0 <24`, only if you use Stripe |
| `@mollie/api-client` | `^4.0.0`, only if you use Mollie |
| `pdfmake` | `^0.3.14`, only if you use [invoice PDFs](#invoice-pdfs) |

`stripe`, `@mollie/api-client` and `pdfmake` are optional peer dependencies: installing the plugin does not
install them. Add the SDK of each provider you use to your own `package.json`. The test provider
needs neither.

The main entry and the provider entries do not import Next.js or React. They register Payload
endpoints and collections, so they run wherever Payload does. Only the optional admin view for
[upgrade steps](https://github.com/xtr-dev/payload-billing/blob/main/docs/upgrade-steps.md), from
`@xtr-dev/payload-billing/rsc`, needs `react` and `@payloadcms/next`.

## Quick start

This uses only the test provider: no account, no provider SDK and no secrets. It ends with a
payment that is `succeeded` and an invoice that is `paid`. It assumes a Payload 3 app with Next.js
on `http://localhost:3000`.

**1. Install the plugin.**

```bash
pnpm add @xtr-dev/payload-billing
```

**2. Add it to `payload.config.ts`** with the test provider. The `payload.config.ts` example at
the top of this page is the whole change for this quick start.

The quick start needs no `access`: your own routes create the documents. Before you go further,
read [Set `access`](#set-access-who-may-read-and-write). Without it the billing collections are
read-only in the admin panel, and if customers can sign in to the same collection as your admin
users, each of them can read every invoice, payment and refund.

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
Payload's Local API and gives the browser only the checkout URL. The invoice is optional, and is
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
      description: `Invoice ${invoice.number}`, // the number was generated: INV-2026-0001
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

Both documents are also in the admin panel under **Billing**, read-only until you
[set `access`](#set-access-who-may-read-and-write). With **Declined Payment** the return route
answers `{"payment":"failed","invoice":"open"}`.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-billing/main/.github/assets/screenshots/admin-invoice-paid.png" width="820" alt="An invoice in the Payload admin panel with status Paid and its Payment field linked to the payment that paid it."></p>

- The plugin reads your site's URL from the environment variable `PAYLOAD_SERVER_URL`, not
  from `serverURL` in your Payload config. Set it when your app runs on another port or host
  (for example `http://localhost:4000`), or `checkoutUrl` points at `http://localhost:3000`. See
  [Server URL](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#server-url).
- On SQLite, and on MongoDB without a replica set, Payload logs a warning from the plugin at
  startup about writes that are not atomic. It does not affect the quick start.

Next: [set `access`](#set-access-who-may-read-and-write) for your staff and customers, check the
[other security defaults](#other-security-defaults), then go live with
[Mollie](#go-live-with-mollie) or [Stripe](#go-live-with-stripe).

## Set `access`: who may read and write

> [!IMPORTANT]
> Until you set the plugin's `access` option, payments, invoices and refunds are read-only in the
> admin panel, and REST and GraphQL refuse every create, update and delete with a 403. Every user
> who can sign in to the admin panel's user collection (normally `users`) can read all of them.

The defaults, for a caller of the API (REST, GraphQL, the admin panel, and the Local API with
`overrideAccess: false`):

| Operation | Default |
|---|---|
| `read` | Allowed when the request's user signed in through the collection named in `admin.user` of your Payload config. The plugin does not look at a role |
| `create`, `update`, `delete` | Refused for everyone |

Writes are refused because a billing document records money. A payment set to `succeeded` marks
its invoice paid, and a refund that is created gets paid out. The plugin cannot know who your staff
are, so you name them.

Your own server code is not a caller of the API. The Local API skips access control, so the
routes of the quick start, the plugin's webhooks, its jobs and its `refundPayment` function (see
[Refund a payment](#refund-a-payment)) work whatever `access` says. If only your server creates
payments and invoices, you need `access` for reads alone.

To let staff work on billing documents in the admin panel, and to keep customers who register in
the same users collection from reading other people's invoices, give all three collections an
`access` that tells staff from customers:

```typescript
import type { Access } from 'payload'
import { billingPlugin } from '@xtr-dev/payload-billing'

// `role` is a field of your own users collection
const isStaff: Access = ({ req }) => req.user?.collection === 'users' && req.user.role === 'staff'

// Staff read every document. Any other user of the users collection reads the documents whose `customerPath`
// field holds their own user id.
const staffOrOwner = (customerPath: string): Access => ({ req }) => {
  if (req.user?.collection !== 'users') return false
  if (req.user.role === 'staff') return true
  return { [customerPath]: { equals: req.user.id } }
}
const staffWrites = { create: isStaff, update: isStaff, delete: isStaff }

billingPlugin({
  providers: [/* ... */],
  customerRelationSlug: 'users', // adds invoice.customer, a relationship to your users collection
  collections: {
    invoices: { access: { read: staffOrOwner('customer'), ...staffWrites } },
    // A payment has no customer field, so it is matched through its invoice
    payments: { access: { read: staffOrOwner('invoice.customer'), ...staffWrites } },
    refunds: { access: { read: isStaff, ...staffWrites } },
  },
})
```

With this config, staff read and write all three collections. A customer reads the invoices whose
`customer` is their own user and the payments of those invoices, and gets a 403 on every write and
on refunds. Anonymous requests get a 403 on everything.

- `access` replaces only the operations it names. An operation you leave out keeps its
  default: `read` stays open to every user of the admin collection, and a write stays refused.
- Protect the `role` field too. Payload's default lets a signed-in user update user documents,
  so without field access on `role` a customer can make themselves staff.
- `status` is an ordinary writable field. `create` and `update` access are the only things
  between a user and a payment marked `succeeded`, which marks its invoice paid. Give them to staff
  only. [Access control](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#let-customers-create-payments)
  shows what to add before you let customers create payments over REST.
- Leave out what nobody needs. If staff never delete payments, do not set `delete`.
- More than one auth collection? Ask for the collection, as `isStaff` and `staffOrOwner` do
  above. A check on `req.user` or on a role alone also passes users of the other collection.
- Versions follow `read`. If you turn on versions for a billing collection, they are read by
  whoever may read the documents, see
  [Versions](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#versions).

If nobody but your staff can sign in to the admin collection, the plugin exports the check it
uses for `read`, and you can allow the writes with it:

```typescript
import { billingPlugin, isAdminCollectionUser } from '@xtr-dev/payload-billing'

const writes = { create: isAdminCollectionUser, update: isAdminCollectionUser, delete: isAdminCollectionUser }

billingPlugin({
  providers: [/* ... */],
  collections: { payments: { access: writes }, invoices: { access: writes }, refunds: { access: writes } },
})
```

It is only safe while customers cannot sign up in that
collection: `isAdminCollectionUser` allows every user of it.

[Access control](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#access-control)
has the config for customers in an auth collection of their own, and shows how to hide a payment's
`providerData` and `returnToken` fields from them.

## Other security defaults

| Default | What it means | What to do |
|---|---|---|
| The test provider's endpoints take no authentication | Whoever has a test payment's `checkoutUrl` can mark that payment paid. So the provider refuses to run when `NODE_ENV` is `production`: Payload's initialization fails with an error that names the `allowInProduction` option | Switch it off in production: `testProvider({ enabled: process.env.NODE_ENV !== 'production' })`. Pass [`allowInProduction: true`](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#in-production) only on a staging or demo server |
| A payment's `amount` and `currency` are not checked against its invoice | A payment for less than the invoice is collected like any other. The only difference is that the invoice is not marked paid | Create payments on your server, from `invoice.amount` and `invoice.currency`. Never take the amount from the request |
| The [return token](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#the-return-token) does not expire and can be used more than once | It is in the return URL, so it ends up in browser history and logs. That URL finds the payment for as long as the document exists | On the return route, show only what the customer may see |
| Stripe's webhook endpoint exists only when the provider's `webhookSecret` option is set | With it, every request's signature is verified. Without it Stripe's status updates do not arrive, and a payment stays `pending` until you call `syncPaymentFromProvider` for it | Set `webhookSecret` |
| Mollie does not sign its webhook | The plugin takes only Mollie's id of a payment from the request and fetches that payment from Mollie | Nothing |

## Before you deploy

- Set `PAYLOAD_SERVER_URL` on the server, not `NEXT_PUBLIC_SERVER_URL` at build time. Next.js
  fixes `NEXT_PUBLIC_*` variables at `next build`, so an image deployed under another URL sends
  Mollie the webhook URL it was built with. See
  [Server URL](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#server-url).
- Use a database with transactions. Without them, a failed write can leave a `succeeded`
  payment with an unpaid invoice. See
  [Databases and transactions](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#databases-and-transactions).
- Point Payload at the primary database, the node that takes the writes, not at a read replica
  or a MongoDB secondary. On a replica that lags behind, two refunds made at the same moment can
  both be paid, see
  [What this needs from the database](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md#what-this-needs-from-the-database).
- Run the migrations on Postgres and SQLite, or the tables of the three collections do not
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
   independently, so your return route can answer while the payment is still `pending`. In that
   case, say that the payment is being processed and ask again after a few seconds.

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
   tunnel's `https://` URL. The Mollie dashboard needs no setup.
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
answers as in the quick start once Mollie has called the webhook.

In production, creating a Mollie payment throws when the webhook URL or the `redirectUrl` is
missing, is not `https://` or points at localhost.

## Go live with Stripe

1. `pnpm add stripe@23`, and in your frontend `@stripe/stripe-js`, the package that loads
   Stripe.js. The plugin supports `stripe` 18.5 up to and including 23. Without a version,
   `pnpm add stripe` installs the newest major, and pnpm warns about the peer dependency when
   that major is newer than 23.
2. In the Stripe dashboard, under Developers > Webhooks, add the endpoint
   `https://<your site>/api/payload-billing/stripe/webhook` with the events
   `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled` and
   `charge.refunded`, and copy its signing secret. On a development machine,
   `stripe listen --forward-to localhost:3000/api/payload-billing/stripe/webhook` forwards events
   and prints a secret.
3. Add the provider, with `webhookSecret`. Without it the plugin registers no webhook endpoint
   and no status update from Stripe arrives.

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
   import { getStripeClientSecret } from '@xtr-dev/payload-billing/stripe'

   // `payment` is the document from payload.create.
   // payment.redirectUrl already has {returnToken} replaced by the payment's token.
   const clientSecret = await getStripeClientSecret(payload, payment.id)
   return Response.json({ clientSecret, returnUrl: payment.redirectUrl })
   ```

   The secret is not stored on the payment. `getStripeClientSecret` fetches it from Stripe, which
   is one API request per call. Whoever has the secret can confirm that payment, so send it only
   to the customer the payment belongs to, see
   [The client secret](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#the-client-secret).

5. In the browser, follow Stripe's
   [Payment Element guide](https://docs.stripe.com/payments/accept-a-payment?ui=elements). The
   checkout route from step 4 replaces the guide's "create a PaymentIntent" step. The guide's last
   step becomes:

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
collection through the plugin's `collections.payments.extend` option, and have it queue a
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

Do the work in the job, not in the hook. The hook runs before the new status is committed, so
an email sent from it goes out even when the update is rolled back afterwards. A hook that throws
undoes the payment update on a database with transactions. The webhook then answers 500 and the
provider delivers the update again later.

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
    items: [{ description: 'Website development', quantity: 40, unitAmount: 15000, taxRate: 21 }],
    discountAmount: 50000, // at most the subtotal
  },
})
// invoice.subtotal is 600000
// invoice.taxAmount is 115500: 21% of 600000 - 50000
// invoice.amount is 600000 - 50000 + 115500 = 665500
```

- The plugin calculates tax from the rates on the lines. A line takes a `taxRate` in percent,
  or a `taxCategory` that you named once in the plugin's `tax` option. With `pricesIncludeTax`
  prices include tax, and the invoice stores net and tax per rate in `taxBreakdown`. An invoice
  without rates keeps the `taxAmount` you pass, see
  [Tax](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#tax).

- A payment marks its invoice paid only when it covers it. Set `payment.invoice`. When that
  payment becomes `succeeded`, the invoice becomes `paid` and gets a `paidAt`, provided the
  payment is in the invoice's currency and its `amount` is at least `invoice.amount`. Otherwise
  the payment is still `succeeded`, the invoice keeps its status and a warning is logged.
- A line with a negative `unitAmount` is a credit line, for example a credit for the unused
  part of a plan. It can bring the invoice to 0, not below. See
  [Credit lines](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#credit-lines).
- Set `currency` on every invoice. An invoice created without one is in `USD`.
- Do not start a second payment for an invoice while one is `pending`. Both can be paid, and
  the plugin refunds nothing by itself: the invoice keeps the first payment, and the second is
  passed to `onDuplicatePayment`, a hook you can set in the plugin's `hooks` option. See
  [Two payments for one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#two-payments-for-one-invoice).
- One payment pays an invoice. Payments below the invoice amount are not added up. After a
  failed or canceled payment, create a new payment for the same invoice.
- A `void` or `uncollectible` invoice keeps its status when a payment arrives for it. The
  money was collected: the payment is `succeeded`, and the invoice records it in `payment` and
  `paidAt`. [Invoices](https://github.com/xtr-dev/payload-billing/blob/main/docs/reference.md#invoices)
  has the query that finds these invoices, so that you can refund the payment or change the status.
- Marking an invoice paid yourself leaves its payment alone. Use it for an invoice paid outside
  the provider. Refunding the payment does not change the invoice either.
- The plugin sets only `paid`. `draft` (the default) and `open` are labels for your own use.
  `void` and `uncollectible` are yours to set too, and keep a payment from marking the invoice
  paid.
- An invoice without a `number` gets the next one of the series: `INV-2026-0001`,
  `INV-2026-0002`, starting at 1 again each calendar year. The format, the time zone that decides
  the year, the first number and whether drafts take a number are options, see
  [Invoice numbers](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#invoice-numbers).
- `customerInfo` and `billingAddress` are required as long as the plugin's `customerRelationSlug`
  option is not set. With that option an invoice can point at a customer document instead, see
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

Check `refund.status`. The call throws when the payment cannot be refunded at all (wrong
status, amount too high, a Stripe payment). A refund that the provider refuses does not throw: it
is returned as `failed`. A refund for which the provider could not be reached is returned as
`pending`, and a refund Mollie has accepted is `processing` until Mollie has paid it out.

Call `refundPayment` after the request that decided on the refund has committed, not from a hook
inside it. A payout cannot be rolled back.

Which function to call depends on the situation and the provider. `refundPayment`,
`processPendingRefunds` and `syncOpenRefunds` are all exported from `@xtr-dev/payload-billing`:

| Situation | Mollie, test provider | Stripe |
|---|---|---|
| Pay money back from your code | `refundPayment` | Refund in the Stripe dashboard |
| Staff create a refund in the admin panel or over REST (needs `create` [access](#set-access-who-may-read-and-write) on refunds) | Turn on the `refundJobs` option, or the refund is stored and never sent | The create is refused, unless the refund has `manual` set, which keeps it as a record that is never sent, or has Stripe's refund id in `providerId`, which records a refund made in the Stripe dashboard |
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
`processPendingRefunds` and `syncOpenRefunds` every five minutes.

Your app has to run the queue, or the refunds stay `pending`. Use `jobs.autoRun`, or call
`GET /api/payload-jobs/run` from a cron. On Postgres and SQLite the option also needs a migration.

[docs/refunds.md](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md) has the
full table, every outcome of `refundPayment`, idempotency keys, refund hooks, refund jobs and how
concurrent refunds are kept below the payment's amount.

## Invoice PDFs

The plugin can render an invoice as a PDF. It is off until you set the `invoicePdf` option, and
it needs [pdfmake](https://www.npmjs.com/package/pdfmake) in your project, which is an optional
peer dependency:

```bash
pnpm add pdfmake
```

```typescript
import { defineInvoicePdf } from '@xtr-dev/payload-billing/pdf'

billingPlugin({
  invoicePdf: defineInvoicePdf({
    seller: {
      name: 'Example Studio B.V.',
      address: ['Examplestreet 1', '1000 AA Amsterdam', 'Netherlands'],
      taxId: 'NL000000000B01',
    },
  }),
})
```

- `GET /api/invoices/:id/pdf` answers with the PDF for whoever may read the invoice, and answers
  everyone else what `GET /api/invoices/:id` answers them.
- `renderInvoicePdf({ payload, id })`, from `@xtr-dev/payload-billing/pdf`, returns the PDF as a Buffer, for an email attachment or a
  job.
- The default template prints the seller, the customer, the lines, the totals with a row per tax
  rate, and page numbers. Its texts are English and can each be replaced through `labels`.
- A `beforeRender` hook changes the document, and `template` replaces it.
- One PDF is rendered at a time per process. The others wait in a queue in which one user holds
  at most two places, and a full queue answers 503 with `Retry-After`.
- The default font has Latin, Greek and Cyrillic letters. A character it lacks is printed as
  `�`; add a font of your own for other scripts.
- A server built with Next.js `output: 'standalone'` (most Docker images) needs
  `import '@xtr-dev/payload-billing/pdfmake'` in the Payload config and two settings in the
  Next.js config, or it answers 501 with pdfmake installed. See
  [Standalone output and Docker images](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md#standalone-output-and-docker-images).

[Invoice PDFs](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md) has the
options, the hook with examples, fonts for other scripts and what was not tested.

## Limits and known caveats

- The plugin sends the provider a payment's amount, currency and description. Mollie also gets
  the redirect and webhook URLs, and Stripe gets the payment's `metadata`. You cannot choose a
  Mollie payment method or locale, or a Stripe customer, per payment.
- A webhook whose processing fails on your side (a database error, a hook of yours that throws,
  Mollie not answering) is answered with 500 and logged, and the provider delivers it again
  later. The provider's dashboard shows those deliveries as failed. On a database without
  transactions a payments hook that threw is not run again for that payment, see
  [Recover a missed webhook](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#recover-a-missed-webhook).
- Payments that stay `pending` are not expired unless you turn on the `pendingPaymentExpiry`
  option, which asks the provider before it cancels one. It cannot ask the test provider, so
  test payments stay `pending`. See
  [Expire pending payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#expire-pending-payments).
- Two payments for one open invoice can both be paid. A new payment for an invoice that is
  `paid`, `void` or `uncollectible` is refused with 400, but nothing stops a double submit of
  your checkout from creating two while the invoice is open. See
  [Two payments for one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#two-payments-for-one-invoice).
- A create that fails after the provider call leaves a payment at the provider that has no
  document. The plugin cannot cancel it there. It logs an error with the provider's payment id,
  see [What happens on create](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#what-happens-on-create).
- A create that the plugin refuses (unknown provider, refund amount too high) throws Payload's
  `APIError` with status 400 and the reason as its message. REST answers with that status and
  message, and the admin panel shows it. An error from the provider itself, or from a hook of
  yours, is still an HTTP 500 with Payload's generic message and the reason in the server log.
- At most 1000 refunds per payment are counted when a refund is checked against the payment's
  amount.
- An issued or paid invoice can be edited by everyone who may update invoices, lines and
  totals included, unless you set `invoices: { lockTotals: 'issued' }` (or `'paid'`). See
  [Locking issued invoices](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#locking-issued-invoices).
- Invoice numbers are unique and consecutive, but a create that fails after its number was
  drawn uses the number up on MongoDB and on SQLite without transactions. On Postgres the
  number is given back. See
  [What a series without gaps needs](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#what-a-series-without-gaps-needs).
- On SQLite, one server process has to be the only program that writes to the database
  file. After another program has written to it while the server runs, Payload's SQLite
  adapter can answer writes that are not stored, and after a restart invoice numbers are
  handed out a second time. Use Postgres, or `invoiceNumbers: 'timestamp'`, when you cannot
  rule that out. See
  [What each database guarantees](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#what-each-database-guarantees).
- On MongoDB without a replica set, a `void` that an admin saves in the same milliseconds in
  which the provider reports the payment can be answered with success and still end up
  `paid` (5 of 400 measured rounds). A replica set of one node prevents it. See
  [What each database guarantees](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#what-each-database-guarantees).
- The test provider's `checkoutUrl` and Mollie's default webhook URL assume Payload's API is
  served under `/api`. With another `routes.api`, pass Mollie's `webhookUrl` option yourself. The
  test provider's checkout page has no such option.

## Troubleshooting

- **A payment stays `pending`.** Look at the webhook deliveries in the provider's dashboard. For
  Stripe, check that `webhookSecret` is set. For Mollie, check that the webhook URL is your public
  HTTPS address. Then call `syncPaymentFromProvider`, which asks the provider for the status.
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
- **`The Stripe provider needs the "stripe" package, which is not installed`**, or the same for
  Mollie and `@mollie/api-client`. Payload fails to start with this error when a provider is in
  `providers` and its SDK is not in your project. Run `pnpm add stripe@23` or
  `pnpm add @mollie/api-client`.
- **Payload fails to start with an error about `testProvider`.** The test provider is enabled
  while `NODE_ENV` is `production`.
- **`Billing plugin not initialized`.** `getPayload` was called with a config other than the one
  the plugin is in, or the plugin's `disabled` option is set.
- **Problems after upgrading.** See the
  [upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md), which also
  list errors specific to older versions.

Set `PAYLOAD_BILLING_LOG_LEVEL=debug` for more detail in the log.

## Live demo

[Kiln](https://kiln.xtr.dev/) is a demo site for a made-up ceramics studio, built on Payload with this plugin and five other xtr-dev plugins. Paying for a workshop seat on [/workshops](https://kiln.xtr.dev/workshops), a membership on [/membership](https://kiln.xtr.dev/membership) or a shop order on [/shop](https://kiln.xtr.dev/shop) goes through this plugin's test provider, so no money moves. A signed-in member sees their payments and invoices in My studio; [/login](https://kiln.xtr.dev/login) has a demo account picker. [/showcase#billing](https://kiln.xtr.dev/showcase#billing) shows how it is wired, and the plugin is configured in [`src/plugins/billing.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/plugins/billing.ts).

## Works with

- [`@xtr-dev/payload-ecommerce`](https://plugins.xtr.dev/ecommerce/): this plugin takes the payments for its orders. A hook on the payments collection moves the order to processing, cancelled or refunded as the payment changes; [Kiln](https://kiln.xtr.dev/shop)'s shop works this way. Its checkout, the order sync and its refund button write through the Local API, so they need no [`access`](#set-access-who-may-read-and-write) on the billing collections.
- [`@xtr-dev/payload-mailing`](https://plugins.xtr.dev/mailing/): attach an invoice PDF to an email in its `beforeSend` hook, see [Attach the PDF to an email](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md#attach-the-pdf-to-an-email).
- [`@xtr-dev/payload-tx`](https://plugins.xtr.dev/tx/) is installed with this plugin and handles its database transactions.

All xtr-dev plugins are listed on [plugins.xtr.dev](https://plugins.xtr.dev/).

## More documentation

The `docs` folder is not in the npm package. The links go to GitHub.

- [Payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md): statuses, the
  return token, running work when a payment is paid, missed webhooks, two payments for one
  invoice, expiring pending payments.
- [Providers](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md): options,
  endpoints and scenarios of each provider, the server URL, custom providers.
- [Invoices](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md): invoice
  numbers, the date of issue, drafts, what a series without gaps needs, and tax: categories,
  prices including or excluding tax, rounding and the breakdown per rate.
- [Invoice PDFs](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md): the
  endpoint and `renderInvoicePdf`, the default template, labels, fonts, the `beforeRender` hook,
  replacing the template, attaching the PDF to an email.
- [Refunds](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md): issuing,
  recording and following refunds, refund hooks and jobs.
- [Configuration](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md): all
  plugin options, customers, access control, environment variables, databases and transactions.
- [Reference](https://github.com/xtr-dev/payload-billing/blob/main/docs/reference.md): collection
  fields and exported functions, constants and types.
- [Upgrade steps](https://github.com/xtr-dev/payload-billing/blob/main/docs/upgrade-steps.md):
  the one-off data changes a new version asks for, how to see which are pending, and how to run
  them from a migration file, a script, the admin panel or at start.
- [Upgrade notes](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md) and
  [contributing](https://github.com/xtr-dev/payload-billing/blob/main/CONTRIBUTING.md), with the
  demo app and how to run the tests on each database.

License: MIT.
