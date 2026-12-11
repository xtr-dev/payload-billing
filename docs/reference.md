# Reference

The fields of the three collections and everything the package exports. The
[README](https://github.com/xtr-dev/payload-billing#readme) covers setup.

## Collections

All three collections are in the **Billing** group of the admin panel, with Payload's standard list
and edit views. Amounts are integers in the currency's smallest unit: cents for EUR and USD, whole
units for currencies without decimals such as JPY.

### Payments

| Field | Notes |
|---|---|
| `provider` | `'stripe'`, `'mollie'` or `'test'`. Required |
| `providerId` | The provider payment id: the id the provider gave this payment. Set by the plugin. Unique |
| `status` | See [Statuses](./payments.md#statuses). Defaults to `pending` |
| `amount`, `currency` | Required. `currency` is checked on create only |
| `description` | Text, sent to the provider |
| `checkoutUrl` | Where to send the customer (Mollie, test provider). Read-only in the admin panel |
| `redirectUrl` | Where the customer goes afterwards, `{returnToken}` filled in |
| `returnToken` | Random token set on create, see [The return token](./payments.md#the-return-token). Read-only |
| `invoice` | The invoice this payment pays |
| `metadata` | JSON, yours |
| `providerData` | The provider's last response. For Stripe it contains the PaymentIntent's `client_secret`. Read-only in the admin panel |
| `refunds` | The payment's refunds, read from the refunds collection. See [Read a payment's refunds](./payments.md#read-a-payments-refunds) |
| `version` | A counter the plugin raises on every update and uses to detect two provider updates arriving at once. Not related to Payload's document versions. Leave it out of your own updates |

### Invoices

| Field | Notes |
|---|---|
| `number` | Unique. Generated as `INV-<unix time in ms>` when left blank |
| `customer` | Relationship to your customers collection. Only with `customerRelationSlug` |
| `customerInfo` | `{ name, email, phone?, company?, taxId? }`. What is required depends on the [customer options](./configuration.md#customers) |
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
| `payment` | The payment that paid the invoice. Set when a provider reports the payment as paid (the Mollie and Stripe webhooks, `syncPaymentFromProvider`, a paid scenario of the test provider) and the payment covers the invoice. Not set when you update a payment to `succeeded` yourself. Shown in the admin panel once the invoice is paid |
| `notes`, `metadata` | Text and JSON, yours |

Only `paid` has behaviour: the plugin sets it when a payment covers the invoice, and sets `paidAt`
with it. `draft`, `open`, `void` and `uncollectible` are labels for your own use, as is `dueDate`.
The plugin does not look at an invoice's status before marking it paid, so a covering payment that
succeeds marks a `void` invoice `paid` too.

Marking an invoice `paid` yourself, on create or by an update, leaves its linked payment alone. Use
it for an invoice paid outside the provider, such as by bank transfer.

### Refunds

| Field | Notes |
|---|---|
| `payment` | Required |
| `amount`, `currency` | Required when recording. For a refund the plugin sends, they default to the refundable remainder and the payment's currency |
| `status` | `pending` (default), `processing`, `succeeded`, `failed`, `canceled` |
| `reason` | `duplicate`, `fraudulent`, `requested_by_customer`, `other` |
| `providerId` | The provider refund id. Unique. Set when the provider accepts the refund, or by you to record one |
| `idempotencyKey` | Unique. Generated for a refund the plugin sends, unless given. Sent to the provider |
| `failureReason` | Why the refund failed or was canceled. Anyone who can read refunds can read it |
| `manual` | A recorded refund: never sent, and the provider is never asked about it |
| `description` | Text. Sent to Mollie as the refund's description |
| `metadata` | JSON, yours. An object is sent to Mollie as the refund's metadata. The test provider reads `testScenario` from it |
| `providerData` | The provider's last response |

## Exports

From `@xtr-dev/payload-billing`:

| Function | Arguments | Returns | Throws when |
|---|---|---|---|
| `billingPlugin` | `config?: BillingPluginConfig` | A Payload plugin | |
| `testProvider` | `config: TestProviderConfig` | A provider, or `undefined` when `enabled` is `false` | |
| `refundPayment` | `payload`, `{ paymentId, amount?, description?, reason?, metadata?, idempotencyKey? }`. `paymentId` is the payment id | `Promise<Refund>`, see [Issue a refund](./refunds.md#issue-a-refund) | The payment does not exist or is not refundable, the amount is too high, the provider cannot issue refunds, or the key was used for a different refund |
| `processRefund` | `payload`, `refundId`: the refund id | `Promise<Refund>`. Sends one `pending` refund. A refund that has a `providerId`, is not `pending` or is `manual` is returned unchanged | The refund is not found. That includes a refund created in a transaction that is still open: commit first |
| `processPendingRefunds` | `payload` | `Promise<Refund[]>`: the refunds it processed, oldest first, whatever their outcome. One that throws is logged, stays `pending` and is left out | |
| `syncPaymentRefunds` | `payload`, `payment: Payment` | `Promise<Refund[]>`: the payment's refunds as the provider reports them, created or updated. `[]` for a provider without `fetchRefunds` | The provider call fails |
| `syncOpenRefunds` | `payload` | `Promise<SyncOpenRefundsResult>`: `{ synced: Refund[], failed: { paymentId, error }[] }`. A payment whose sync throws is logged, listed in `failed` and polled again by the next run | |
| `syncPaymentFromProvider` | `payload`, `paymentId`: the payment id | `Promise<Payment>`: the payment as stored afterwards, see [Recover a missed webhook](./payments.md#recover-a-missed-webhook) | The payment does not exist, has no `providerId`, or its provider has no `syncPayment` (only Mollie has); the provider cannot be reached; storing the update fails |
| `removeStoredPaymentRefunds` | `payload` | `Promise<number>`. A one-time MongoDB cleanup after upgrading from 0.7.0 or older, see the [upgrade notes](../UPGRADING.md) | |
| `getPluginLogger` | `payload` | The plugin's logger: a child of `payload.logger` at the level in `PAYLOAD_BILLING_LOG_LEVEL`. For a custom provider that should log like the built-in ones | |
| `createContextLogger` | `payload`, `context: string` | `{ debug, info, warn, error }` that prefix messages with `[context]` | |

What is thrown is a plain `Error` with a message, or Payload's `NotFound` for a missing document.
There are no error classes of the plugin's own.

The refund and sync functions also throw when `billingPlugin` is not in that Payload instance's
config, or is `disabled`.

`processRefund` and `processPendingRefunds` store a `pending` refund as `failed` when its provider
cannot issue refunds, and `onRefundFailed` is called for it.

Constants: `REFUND_TASK_SLUG`, `REFUND_SWEEP_TASK_SLUG`, `TEST_REFUND_SCENARIOS`.

From `@xtr-dev/payload-billing/stripe`: `stripeProvider(config)`.

From `@xtr-dev/payload-billing/mollie`: `mollieProvider(config)` and
`mapMollieStatusToPaymentStatus(status: string)`, which returns the `Payment.status` for a Mollie
payment status, as in the [status table](./payments.md#statuses). Use it to show a Mollie status
the way the plugin reads it. To apply one, call `syncPaymentFromProvider`.

Types, from the main entry: `Payment`, `Invoice`, `Refund`, `PaymentStatus`, `InvoiceStatus`,
`RefundStatus`, `RefundReason`, `Address`, `InvoiceItem`, `CustomerInfo`, `BillingPluginConfig`,
`CustomerInfoExtractor`, `BillingCollectionAccess`, `RefundJobsConfig`, `RefundHook`,
`RefundHookArgs`, `PaymentProvider`, `ProviderData`, `InitPayment`, `ProviderRefund`,
`ProviderRefundRequest`, `StripeProviderConfig`, `MollieProviderConfig`, `TestProviderConfig`,
`TestProviderConfigResponse`, `PaymentScenario`, `PaymentOutcome`, `PaymentMethod`,
`RefundScenarioId`. `AdvancedTestProviderConfig` is another name for `TestProviderConfig`.

There are no `/client` or `/rsc` entry points.
