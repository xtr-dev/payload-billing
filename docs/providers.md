# Providers

A provider is the object that talks to one payment service. The plugin ships three: the test
provider, Mollie and Stripe. This page lists their options, endpoints and limits, how the plugin
finds your site's URL, and what a provider of your own has to implement. The
[README](https://github.com/xtr-dev/payload-billing#readme) covers the first setup of each.

On this page the **provider payment id** is `payment.providerId`, the id the provider gave the
payment. The **payment id** is the id of the Payload document.

## Test provider

A provider that runs inside your app and needs no account. Its checkout page lets you choose a
payment method and a scenario, which decides how the payment ends.

```typescript
import { testProvider } from '@xtr-dev/payload-billing'

testProvider({ enabled: process.env.NODE_ENV !== 'production' })
```

| Option | Type | Default | |
|---|---|---|---|
| `enabled` | `boolean` | required | With `false`, `testProvider()` returns `undefined` and nothing is registered. Creating a `provider: 'test'` payment then throws `Provider test not found.` |
| `allowInProduction` | `boolean` | `false` | Lets the provider run when `NODE_ENV` is `production`, see below |
| `scenarios` | `PaymentScenario[]` | the six below | Replaces the default list |
| `defaultDelay` | `number` (ms) | `1000` | Used by scenarios without their own `delay` |
| `baseUrl` | `string` | the [server URL](#server-url), then `http://localhost:3000` | Origin used in `checkoutUrl` and the default return URL |
| `returnUrl` | `string` | `/payment/success` | A path on `baseUrl`, used when the payment has no `redirectUrl`. `{returnToken}` is filled in. Your app has to serve this path: the plugin does not |
| `customUiRoute` | `string` | none | Makes `checkoutUrl` point at a page of your own: `<baseUrl><customUiRoute>/<provider payment id>` |
| `testModeIndicators` | `{ showWarningBanners?, showTestBadges?, consoleWarnings? }` | all `true` | Banners and badges on the checkout page, and warnings in the server log and the browser console |

### In production

The provider's endpoints take no authentication: whoever has a test payment's `checkoutUrl` can
mark that payment paid, which marks its invoice paid. So with the provider enabled and `NODE_ENV`
set to `production`:

- Payload's initialization fails with an error that names the `allowInProduction` option.
- Each endpoint answers 403, and creating a `provider: 'test'` payment throws. This check does not
  depend on the failed initialization. A Next.js server keeps running after Payload's first
  initialization has failed, and answers later requests without running the plugin's
  initialization again.
- `next build` and `payload generate:types` still work.

Pass `allowInProduction: true` only on a production build that takes no real payments, such as a
staging or demo server.

### Scenarios

| Name | `id` | Outcome | `Payment.status` | Delay |
|---|---|---|---|---|
| Instant Success | `instant-success` | `paid` | `succeeded` | 0 ms |
| Delayed Success | `delayed-success` | `paid` | `succeeded` | 3000 ms |
| Cancelled Payment | `cancelled-payment` | `cancelled` | `canceled` | 1000 ms |
| Declined Payment | `declined-payment` | `failed` | `failed` | 2000 ms |
| Expired Payment | `expired-payment` | `expired` | `canceled` | 5000 ms |
| Pending Payment | `pending-payment` | `pending` | `pending` | 1500 ms |

A scenario is `{ id, name, description, outcome, delay?, method? }`. `outcome` is one of `paid`,
`failed`, `cancelled`, `expired` and `pending`. `name` and `description` are shown on the checkout
page. `method` is part of the type and not used.

The payment is updated `delay` ms after the scenario is chosen. Two seconds after a `paid`,
`failed`, `cancelled` or `expired` outcome, the checkout page sends the customer to the payment's
redirect URL.

A scenario is applied like a provider webhook, so a payment does not move back from a final
status: a `succeeded` or refunded payment keeps its status whatever scenario is processed
afterwards, while a `failed` or `canceled` payment can still become `succeeded`. See
[Statuses](./payments.md#statuses).

### Endpoints

All are under `/api` and take no authentication. They act only on payments whose `provider` is
`test`, and on refunds of those payments. For a Mollie or Stripe payment they answer as for an
unknown id.

| Endpoint | Request | Response |
|---|---|---|
| `GET /payload-billing/test/payment/:id` | `:id` is the provider payment id (`test_pay_...`) | The checkout page (HTML) |
| `GET /payload-billing/test/config` | | `{ enabled, scenarios, methods, testModeIndicators, defaultDelay, customUiRoute }` (type `TestProviderConfigResponse`) |
| `POST /payload-billing/test/process` | `{ providerId, scenarioId, method }`. `providerId` is the provider payment id (`test_pay_...`, the payment's `providerId`), not the payment id. `paymentId` is accepted as an older name for the same field; when both are sent they must be equal. `method` is `ideal`, `creditcard`, `paypal`, `applepay` or `banktransfer` | `{ success, status: 'processing', scenario, delay }`. The payment is updated after `delay` ms |
| `GET /payload-billing/test/status/:id` | `:id` is the provider payment id | `{ status, scenario?, method? }`. `status` is the scenario outcome, not `Payment.status`. `scenario` and `method` are the names of the scenario and the payment method that gave the payment that outcome |
| `POST /payload-billing/test/refund` | `{ refundId, outcome }`. `refundId` takes the provider refund id (`test_re_...`, the refund's `providerId`). `outcome` is `succeeded` or `failed` | `{ status }` of the refund |

From `process` until the delay has passed, `status` answers `pending` with the scenario and method
that were just sent. When that scenario is not applied because the payment had already settled,
`status` answers with the outcome the payment has, and with the scenario and method that were
applied last. Both are left out before any scenario was applied.

The server keeps these sessions in memory. After a restart, or an hour after the payment was
created, `status` reads the stored payment instead. It then answers the outcome of the payment's
status, and the scenario and method from its provider data.

On the built-in checkout page the methods and scenarios are two groups of radio buttons in a
form, so the page works with the keyboard: Tab moves between the groups and the button, the arrow
keys or Space choose, and Enter submits once both are chosen. A browser test can click
`.method[data-method="ideal"]` and `.scenario[data-scenario="instant-success"]`, the labels of the
radio buttons, or check `input[name="method"][value="ideal"]` and
`input[name="scenario"][value="instant-success"]`.

A page of your own behind `customUiRoute` receives the provider payment id as the last path
segment and uses the `config`, `process` and `status` endpoints. The demo app has one in
[dev/app/test-payment](https://github.com/xtr-dev/payload-billing/tree/main/dev/app/test-payment).

### Refunds

Pick the outcome per refund with `metadata: { testScenario }`:

| `testScenario` | What happens |
|---|---|
| `refund-success` (default) | `succeeded` at once |
| `refund-processing` | Stays `processing` until you call `POST /api/payload-billing/test/refund` with `{ "refundId": "test_re_...", "outcome": "succeeded" }` (or `"failed"`) |
| `refund-failed` | The provider accepts the refund and reports it `failed` |
| `refund-rejected` | The provider refuses the request. The refund is `failed` |

The ids and descriptions are exported as `TEST_REFUND_SCENARIOS`. Any other value of `testScenario`
is refused like a request the provider rejects: the refund is `failed`, and its `failureReason`
names the value and lists the four ids.

## Mollie

```typescript
import { mollieProvider } from '@xtr-dev/payload-billing/mollie'

mollieProvider({
  apiKey: process.env.MOLLIE_API_KEY!, // test_... or live_...
  redirectUrl: 'https://example.com/checkout/return?token={returnToken}',
})
```

| Option | Type | Default | |
|---|---|---|---|
| `apiKey` | `string` | required | `mollieProvider()` throws without it |
| `webhookUrl` | `string` | `<server URL>/api/payload-billing/mollie/webhook` | See [Server URL](#server-url) |
| `redirectUrl` | `string` | none | Used when the payment has no `redirectUrl`. `{returnToken}` is filled in |
| other | | | Passed to `createMollieClient` from `@mollie/api-client` |

- The plugin sends Mollie the webhook URL with every payment. There is nothing to set up in the
  Mollie dashboard.
- Outside production (`NODE_ENV` is not `production`), a missing webhook URL falls back to
  `https://localhost:3000/api/payload-billing/mollie/webhook` and a missing redirect URL to
  `https://localhost:3000/payment/success`. Mollie cannot call localhost and your app has no such
  page, so set the server URL and a `redirectUrl`.
- In production, creating a payment throws when the webhook URL or the redirect URL is missing,
  is not `https://`, or contains `localhost` or `127.0.0.1`. For the redirect URL, which a caller
  can send as `redirectUrl`, that is a refusal with status 400 and the reason. The webhook URL
  comes from the server's configuration, so a bad one is an HTTP 500 with the reason in the log.
- Amounts are sent as decimal strings in the currency's own precision: `5000` EUR is `"50.00"`,
  `5000` JPY is `"5000"`, `5000` KWD is `"5.000"`.
- The webhook is `POST /api/payload-billing/mollie/webhook` with the body `id=tr_...`. Mollie does
  not sign it.

  The plugin trusts nothing in the request: for a provider payment id it knows, it
  fetches that payment from Mollie and applies what Mollie answers. Any other request is answered
  with 200 and ignored. When Mollie does not answer the fetch, or storing its answer fails, the
  webhook answers 500 and Mollie calls again later, see
  [Recover a missed webhook](./payments.md#recover-a-missed-webhook).
- Mollie's refund statuses `queued`, `pending` and `processing` become `processing`, `refunded`
  becomes `succeeded`, and `failed` and `canceled` keep their names.

## Stripe

```typescript
import { stripeProvider } from '@xtr-dev/payload-billing/stripe'

stripeProvider({
  secretKey: process.env.STRIPE_SECRET_KEY!, // sk_test_... or sk_live_...
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!, // whsec_...
})
```

| Option | Type | Default | |
|---|---|---|---|
| `secretKey` | `string` | required | `stripeProvider()` throws without it |
| `webhookSecret` | `string` | none | Without it the plugin registers no webhook endpoint, logs a warning at startup, and no payment ever leaves `pending` |
| `apiVersion` | `string` | `'2025-08-27.basil'` | The Stripe API version the SDK is created with, whichever SDK version is installed. The test suite runs with `stripe` 23 |
| `returnUrl` | `string` | none | Stored as the payment's `redirectUrl` when it has none. `{returnToken}` is filled in |

- The plugin creates a PaymentIntent with `automatic_payment_methods` enabled. It does not create
  Checkout sessions.
- `payment.providerId` is the PaymentIntent id. The PaymentIntent is in
  `payment.providerData.raw`, without its `client_secret`: see
  [The client secret](#the-client-secret). Of its `next_action` only `type` is stored, because
  the rest is URLs with credentials for the browser's next step.
- Stripe accepts a return URL only when the payment is confirmed, so the plugin does not send it
  to Stripe. It stores the URL on `payment.redirectUrl`, with the token filled in, for you to pass
  to `confirmPayment`.
- The webhook is `POST /api/payload-billing/stripe/webhook`. It handles
  `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`,
  `payment_intent.amount_capturable_updated` and `charge.refunded`. A request without a valid `stripe-signature` gets a 400. A verified event
  that cannot be stored gets a 500, and Stripe delivers it again, see
  [Recover a missed webhook](./payments.md#recover-a-missed-webhook).
- `syncPaymentFromProvider` and the [expiry sweep](./payments.md#expire-pending-payments)
  retrieve the PaymentIntent and store its status, see the
  [status table](./payments.md#statuses). They need `secretKey` only, not `webhookSecret`.
- The plugin cannot issue Stripe refunds. `charge.refunded` sets the payment to `refunded` or
  `partially_refunded` and creates no refund document. No other call reads a Stripe refund.
- The PaymentIntent's metadata is the payment's `metadata` and nothing else. The plugin does not
  add the payment id: the PaymentIntent is created before the payment document has one. To get
  from a PaymentIntent to its payment, find the payment by `providerId`, or put a reference of
  your own, such as an order id, in the payment's `metadata`.

### The client secret

Stripe.js confirms a payment in the browser with the PaymentIntent's client secret. The plugin
does not store it. `getStripeClientSecret` fetches it from Stripe when your checkout route needs
it:

```typescript
import { getStripeClientSecret } from '@xtr-dev/payload-billing/stripe'

const payment = await payload.create({
  collection: 'payments',
  data: { provider: 'stripe', amount: 5000, currency: 'EUR', redirectUrl: 'https://shop.example/return?token={returnToken}' },
})
const clientSecret = await getStripeClientSecret(payload, payment.id)
return Response.json({ clientSecret, returnUrl: payment.redirectUrl })
```

- Each call is one request to Stripe (`paymentIntents.retrieve`). `payload.create` does not hand
  the secret back, so a checkout makes that request once per payment.
- Call it on the server only, and only for the customer the payment belongs to. With the secret
  and your publishable key, a browser can confirm the PaymentIntent and read its amount and
  status. A route that takes a payment id from the request must first check that the payment is
  the caller's.
- By default the payment is read without access control, like the plugin's other functions. Pass
  `{ overrideAccess: false, req }` (or `user` in place of `req`) to read it with that user's
  access to the payments collection. A user who may not read the payment then gets Payload's
  `Forbidden` or `NotFound` error and Stripe is not asked.
- It throws for a payment of another provider and for a Stripe payment without a `providerId`.
  An error from Stripe, such as an unknown PaymentIntent, is passed on.
- Stripe returns the secret for a PaymentIntent in any status. For one that is `succeeded` or
  `canceled` it can still read the PaymentIntent, and no longer confirm it.

## Saved payment methods

A payment can save the customer's payment method for later charges, and a later payment can
charge it without the customer. This is what a renewal of a subscription needs, for example
from [`@xtr-dev/payload-subscriptions`](https://github.com/xtr-dev/payload-subscriptions).
The plugin itself charges nothing on its own: your code creates every payment.

Set `recurring` on the payment:

```typescript
// The customer pays and agrees to later charges
const first = await payload.create({
  collection: 'payments',
  data: { provider: 'test', status: 'pending', amount: 1500, currency: 'EUR', recurring: { mode: 'first' } },
})
// When it succeeds, the provider stores first.recurring.customerId and first.recurring.mandateId

// Later, without the customer
const renewal = await payload.create({
  collection: 'payments',
  data: {
    provider: 'test',
    status: 'pending',
    amount: 1500,
    currency: 'EUR',
    recurring: { mode: 'renewal', customerId: first.recurring.customerId, mandateId: first.recurring.mandateId },
  },
})
```

- `recurring` is set by your own code only. A caller of the API (REST, GraphQL, the admin panel,
  the Local API with `overrideAccess: false`) that sends a `recurring` other than the stored one
  is refused with a 400 on `recurring`, also when it may create payments. Otherwise anyone who
  may create payments could charge someone else's saved payment method by naming it.
- A provider without `supportsRecurring` refuses a payment with `recurring.mode`, with a 400 on
  `recurring.mode`.
- The test provider, Mollie and Stripe support it.

### With Mollie

- A first payment goes through Mollie's checkout page with `sequenceType: 'first'`. It needs a
  Mollie customer: the provider creates one when you pass no `customerId`, and stores its id
  on the payment at once.
- When the first payment is paid, the provider stores Mollie's mandate in
  `recurring.mandateId`. This happens in the webhook, before the payment's status changes.
- A renewal is a Mollie payment with `sequenceType: 'recurring'`, the customer and the
  mandate. It has no checkout page. Without `customerId` and `mandateId` it is refused with a
  400 on `recurring.mandateId`.
- A renewal by direct debit can stay `pending` for days. Its outcome comes through the
  webhook, like any Mollie payment.
- Your Mollie account needs a payment method that can be used for later charges, such as
  cards or SEPA Direct Debit. Mollie's documentation on recurring payments lists them.

### With Stripe

- A first payment is a PaymentIntent with `setup_future_usage: 'off_session'` and a Stripe
  customer. The provider creates the customer when you pass no `customerId`, and stores its id
  on the payment at once. Your page confirms it with Stripe.js, as any Stripe payment.
- When the first payment succeeds, the provider stores its payment method (`pm_…`) in
  `recurring.mandateId`. This happens in the webhook, or in `syncPaymentFromProvider`, before
  the payment's status changes.
- A renewal is a PaymentIntent for the customer and the payment method, with
  `off_session: true` and `confirm: true`. Without `customerId` and `mandateId` it is refused
  with a 400 on `recurring.mandateId`.
- A renewal that Stripe declines is `failed` at once. When the bank wants the customer to
  confirm it (`authentication_required`), it is `pending`: bring the customer to your payment
  page, where Stripe.js confirms it with the client secret from `getStripeClientSecret`.

### With the test provider

- A first payment goes through the checkout page as usual. When it succeeds, the provider
  stores a customer (`test_cst_…`, or the `customerId` you passed) and a mandate (`test_mdt_…`).
- A renewal needs a mandate that starts with `test_mdt_`, and is refused with a 400 on
  `recurring.mandateId` otherwise. It is `succeeded` at once, without a checkout page.
- `metadata.testRenewalOutcome: 'failed'` makes a renewal `failed` at once.
  `'pending'` keeps it pending with a checkout page, as when the bank asks the customer to
  confirm.

`settleTestPayment(payload, { paymentId, outcome })` settles a pending test payment without its
checkout page, for your own tests: `outcome` is `'paid'`, `'failed'` or `'canceled'`. It does
what the checkout page does: a first payment saves its mandate, and the payment marks its
invoice paid.

## Server URL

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

The plugin does not read `serverURL` from your Payload config:

| Set | Result |
|---|---|
| Only `serverURL` | The test provider's `checkoutUrl` points at `http://localhost:3000`. In production, creating a Mollie payment throws for lack of a webhook URL |
| Only `PAYLOAD_SERVER_URL` | The plugin works. Payload's `serverURL` stays empty |
| Both, from one value | Write `serverURL: process.env.PAYLOAD_SERVER_URL` in your Payload config |

The test provider's `checkoutUrl` and Mollie's default webhook URL assume Payload's API is served
under `/api`.

## Custom providers

You can pass a provider of your own in `providers`. The plugin calls it like the built-in ones,
with the two notes listed below the table. A provider is an object of type `PaymentProvider`:

| Member | Signature | |
|---|---|---|
| `key` | `string` | The value stored in `payment.provider`. Not `stripe`, `mollie` or `test` |
| `label` | `string` | Optional. The name shown in the admin panel's provider select. Defaults to `key` |
| `initPayment` | `(payload, payment) => Partial<Payment>`, sync or async | Called while the payment is created. Start the payment at the provider and return the payment data with `providerId` set, plus `checkoutUrl` and `providerData` where they apply. Throw to refuse the payment |
| `onConfig` | `(config, pluginConfig) => void` | Optional. Runs while the Payload config is built, for example to register a webhook endpoint |
| `onInit` | `(payload) => void`, sync or async | Optional. Runs when Payload starts |
| `refundPayment` | `(payload, request: ProviderRefundRequest) => Promise<ProviderRefund>` | Optional. Without it, refunds of this provider's payments can only be recorded. A second call with the same `request.idempotencyKey` must return the same refund |
| `fetchRefunds` | `(payload, payment) => Promise<ProviderRefund[]>` | Optional. Lists the provider's refunds of a payment, for `syncPaymentRefunds` and `syncOpenRefunds` |
| `syncPayment` | `(payload, pluginConfig, payment) => Promise<boolean>` | Optional. Used by `syncPaymentFromProvider` and `expirePendingPayments`. Returns whether the payment document was updated. Return `true` also when the status you stored equals the one the payment had: `expirePendingPayments` cancels a payment only after a `true` |
| `supportsRecurring` | `boolean` | Optional. Whether the provider handles [saved payment methods](#saved-payment-methods). Without it a payment with `recurring.mode` is refused |
| `isAwaitingCapture` | `(payment) => boolean` | Optional. Whether the payment is authorised at the provider and waits for you to capture it. Called by `expirePendingPayments` with the payment as stored after `syncPayment`. A payment it answers `true` for is listed in `skipped` and stays `pending`. Without it, every payment that is still `pending` after the sync is canceled |

- The plugin adds your `key` to the options of the `provider` field. On Postgres the options are
  an enum type, so adding a provider changes the schema: create a migration as for any other
  schema change.
- Whatever you store as `providerData`, in `initPayment` or with a later `payload.update`, is
  saved with the payment's return token replaced by the text `{returnToken}`. That covers a
  response that repeats the return URL you sent. Other secrets in a response are yours to remove:
  anyone who can read the payment can read `providerData`. The `client_secret` and `next_action`
  rules of the Stripe provider apply only to payments whose `provider` is `stripe`.
- The function the built-in webhooks update a payment with is not exported. A webhook of your own
  updates the payment with `payload.update`, which does not refuse a move back from a final status
  and does not detect two updates arriving at once.
