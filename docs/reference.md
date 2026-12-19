# Reference

The fields of the three collections and everything the package exports. The
[README](https://github.com/xtr-dev/payload-billing#readme) covers setup.

## Collections

All three collections are in the **Billing** group of the admin panel, with Payload's standard list
and edit views. They are read-only there, and for REST and GraphQL, until you set `access`, see
[Access control](./configuration.md#access-control). Amounts are integers in the currency's smallest unit: cents for EUR and USD, whole
units for currencies without decimals such as JPY.

### Payments

| Field | Notes |
|---|---|
| `provider` | `'stripe'`, `'mollie'`, `'test'` or the `key` of a provider of your own. Required |
| `providerId` | The provider payment id: the id the provider gave this payment. Set by the plugin. Unique |
| `status` | See [Statuses](./payments.md#statuses). Defaults to `pending` |
| `amount`, `currency` | Required. `currency` is checked on create only |
| `description` | Text, sent to the provider |
| `checkoutUrl` | Where to send the customer (Mollie, test provider). Read-only in the admin panel |
| `redirectUrl` | Where the customer goes afterwards, `{returnToken}` filled in |
| `returnToken` | Random token set on create, see [The return token](./payments.md#the-return-token). Read-only |
| `invoice` | The invoice this payment pays. A create is refused when that invoice is `paid`, `void` or `uncollectible`, see [Two payments for one invoice](./payments.md#two-payments-for-one-invoice). It cannot be emptied or changed while an invoice records this payment, see [One payment, one invoice](./payments.md#one-payment-one-invoice) |
| `metadata` | JSON, yours |
| `recurring` | `{ mode, customerId, mandateId }`: a payment that saves the payment method (`first`) or charges a saved one (`renewal`). Set by your own code only, see [Saved payment methods](./providers.md#saved-payment-methods) |
| `providerData` | The provider's last response, with the payment's return token replaced by the text `{returnToken}` wherever the response repeats it. For Stripe it is the PaymentIntent without its `client_secret`, and with only the `type` of its `next_action`. Read-only in the admin panel |
| `refunds` | The payment's refunds, read from the refunds collection. See [Read a payment's refunds](./payments.md#read-a-payments-refunds) |
| `version` | A counter the plugin raises on every update and uses to detect two provider updates arriving at once. Not related to Payload's document versions. Leave it out of your own updates |
| `linkCounter` | Hidden. A counter the plugin's own statements raise when they write the link between the payment and its invoice, see [One payment, one invoice](./payments.md#one-payment-one-invoice). Not shown by the API or the admin panel, and a value sent for it is ignored |

### Invoices

| Field | Notes |
|---|---|
| `number` | Unique. The next number of the series: `INV-2026-0001`, `INV-2026-0002`. Only your own code (Local API) can set another one; a number sent through REST, GraphQL or the admin panel is refused. See [Invoice numbers](./invoices.md#invoice-numbers) |
| `issuedAt` | Date of issue. Set when the number is assigned, unless you pass one. Its year decides the series of the number. An issued invoice keeps it: clearing it is refused |
| `customer` | Relationship to your customers collection. Only with `customerRelationSlug` |
| `customerInfo` | `{ name, email, phone?, company?, taxId? }`. What is required depends on the [customer options](./configuration.md#customers) |
| `billingAddress` | `{ line1, line2?, city, state?, postalCode, country }`. `country` is two letters |
| `status` | `draft` (default), `open`, `paid`, `void`, `uncollectible` |
| `currency` | ISO 4217 code. Defaults to `USD` |
| `items` | At least one `{ description, quantity, unitAmount }`. `quantity` is a whole number of at least 1, `unitAmount` a whole number, negative for a [credit line](./invoices.md#credit-lines), see [Amounts](./invoices.md#amounts). `totalAmount` is calculated. Optional per line: `taxCategory` (a key of the `tax.categories` option) or `taxRate` (percent), with `taxLabel` and `taxReason`. See [Tax](./invoices.md#tax) |
| `pricesIncludeTax` | Whether `unitAmount` and `discountAmount` include tax. Defaults to `false` |
| `subtotal` | Sum of the items' `totalAmount`. Calculated |
| `discountAmount` | A whole number from 0 up to `subtotal`. Defaults to 0 |
| `taxAmount` | Calculated when lines have a tax rate. Otherwise the figure you pass (a whole number from 0), or 0 |
| `taxOverridden` | `true` when lines have a rate and you supplied `taxAmount` yourself. Send `true` with `taxAmount: 0` on a create to store a tax of 0 on lines with a rate. See [Your own tax amount](./invoices.md#your-own-tax-amount) |
| `taxBreakdown` | Rows of `{ taxCategory, rate, label, reason, netAmount, taxAmount }`, one per tax rate, after discount. Calculated. Empty without rates and with your own `taxAmount` |
| `amount` | `subtotal` - `discountAmount` + `taxAmount`, or `subtotal` - `discountAmount` with `pricesIncludeTax`. Calculated |
| `dueDate` | Defaults to 30 days after creation |
| `paidAt` | Set when the status becomes `paid`, or when a payment arrives for a `void` or `uncollectible` invoice. Shown in the admin panel when the invoice is paid or has a value here |
| `payment` | The payment that paid the invoice. Set when a payment that covers the invoice becomes `succeeded`, by whatever route: a provider webhook, `syncPaymentFromProvider`, the test provider, or your own update of the payment. A payment can be the payment of one invoice: giving an invoice a payment writes the invoice into that payment, and a payment that another invoice records is refused, see [One payment, one invoice](./payments.md#one-payment-one-invoice). Shown in the admin panel when the invoice is paid or has a payment |
| `notes`, `metadata` | Text and JSON, yours. `notes` is internal and is not printed on the PDF |
| `customerNotes` | Text for the customer, printed on the [invoice PDF](./invoice-pdf.md#text-for-the-customer) under the totals |

`paid` is the only status the plugin sets: when a payment that covers the invoice succeeds, the
invoice becomes `paid` and gets `paidAt` and `payment`. `draft` and `open` are labels for your own
use, as is `dueDate`.

`void` and `uncollectible` are yours to set, and the plugin respects them. When a covering payment
succeeds for such an invoice, for example because the customer still had the checkout open:

- The payment becomes `succeeded` as usual. The money was collected.
- The invoice keeps its status. Its `payment` is set to that payment and its `paidAt` to the time
  it arrived.
- A warning is logged that names the payment and the invoice.

Find these invoices with one query, and for each either refund the payment or change the status:

```typescript
const lateMoney = await payload.find({
  collection: 'invoices',
  where: {
    and: [{ status: { in: ['void', 'uncollectible'] } }, { payment: { exists: true } }],
  },
})
```

- Setting the status to `paid` keeps `payment` and `paidAt` as recorded.
- Setting it to `open` keeps them too. If you then charge the invoice again, the new payment that
  succeeds replaces the recorded one and sets a new `paidAt`, with a warning. The first payment
  stays `succeeded` until you refund it.

An invoice records one payment. When the invoice is `paid` by a payment, or is closed and records
one, another payment that succeeds for it changes nothing on the invoice. The warning names both
payments so that you can refund the second. An `open` or `draft` invoice may point at a payment
that never paid; the payment that does succeed takes its place.

Marking an invoice `paid` yourself, on create or by an update, leaves its linked payment alone. Use
it for an invoice paid outside the provider, such as by bank transfer.

### Sequences

`billing-sequences` holds one counter per invoice number series: `key` (`invoice:2026`) and
`value`, the last number handed out. It is hidden in the admin panel and closed to
REST and GraphQL. See [What each database guarantees](./invoices.md#what-each-database-guarantees).

### Upgrade steps

`billing-upgrade-steps` holds one document per [upgrade step](./upgrade-steps.md): `step` (its
id), `runs`, the last run (`lastRunAt`, `lastRunVersion`, `lastRunCount`, `lastRunBy`,
`lastRunUser`), the last failure (`lastErrorAt`, `lastError`) and the lock of a run in progress
(`lockedAt`, `lockedBy`). It is hidden in the admin panel and closed to REST and GraphQL. Read
it through `getUpgradeStatus`.

### Refunds

| Field | Notes |
|---|---|
| `payment` | Required |
| `amount`, `currency` | Required when recording. For a refund the plugin sends, they default to the refundable remainder and the payment's currency |
| `status` | `pending` (default), `processing`, `succeeded`, `failed`, `canceled` |
| `taxAmount`, `taxBreakdown` | How much of `amount` is tax, in total and per tax rate. Filled on create from the invoice of the refunded payment unless you pass them, see [The tax in a refund](./refunds.md#the-tax-in-a-refund) |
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
| `getBillingCollections` | `config` (in a plugin listed after `billingPlugin`) or `payload` | `{ payments, invoices, refunds, disabled }`: the slugs the collections were registered under, and whether the plugin is disabled. `null` when `billingPlugin` is not in the config, or comes later in `plugins`. See [Collection slugs and extensions](./configuration.md#collection-slugs-and-extensions) | |
| `calculateInvoiceTotals` | `{ lines, discountAmount?, pricesIncludeTax?, taxAmountOverride? }`. A line is `{ amount, taxRate?, taxCategory?, taxLabel?, taxReason? }` | `{ subtotal, taxAmount, amount, taxBreakdown }`: what the invoices collection would store, see [The stored breakdown](./invoices.md#the-stored-breakdown). Reads no database | `RangeError` for an amount that is not a whole number, a rate it cannot read, a discount below 0 or above the subtotal, or a total above the [maximum](./invoices.md#amounts) |
| `calculateRefundTax` | `refundAmount`, `invoice: { amount, taxAmount, taxBreakdown }`, optional `{ paymentAmount?, earlierRefunds? }` | `{ taxAmount, taxBreakdown }`, or `null` for an invoice without an amount. See [The tax in a refund](./refunds.md#the-tax-in-a-refund) | `RangeError` for an amount that is not a whole number from 0 |
| `settleTestPayment` | `payload`, `{ paymentId, outcome }`. `outcome` is `'paid'`, `'failed'` or `'canceled'` | `Promise<Payment>`: the payment as stored afterwards. Settles a pending payment of the test provider as its checkout page would, see [Saved payment methods](./providers.md#saved-payment-methods) | The payment does not exist or is not a payment of the test provider |
| `testProvider` | `config: TestProviderConfig` | A provider, or `undefined` when `enabled` is `false` | |
| `refundPayment` | `payload`, `{ paymentId, amount?, description?, reason?, metadata?, idempotencyKey? }`. `paymentId` is the payment id | `Promise<Refund>`, see [Issue a refund](./refunds.md#issue-a-refund) | The payment does not exist or is not refundable, the amount is too high, the provider cannot issue refunds, or the key was used for a different refund |
| `processRefund` | `payload`, `refundId`: the refund id | `Promise<Refund>`. Sends one `pending` refund. A refund that has a `providerId`, is not `pending` or is `manual` is returned unchanged | The refund is not found. That includes a refund created in a transaction that is still open: commit first |
| `processPendingRefunds` | `payload` | `Promise<Refund[]>`: the refunds it processed, oldest first, whatever their outcome. One that throws is logged, stays `pending` and is left out | |
| `syncPaymentRefunds` | `payload`, `payment: Payment` | `Promise<Refund[]>`: the payment's refunds as the provider reports them, created or updated. `[]` for a provider without `fetchRefunds` | The provider call fails |
| `syncOpenRefunds` | `payload` | `Promise<SyncOpenRefundsResult>`: `{ synced: Refund[], failed: { paymentId, error }[] }`. A payment whose sync throws is logged, listed in `failed` and polled again by the next run | |
| `syncPaymentFromProvider` | `payload`, `paymentId`: the payment id | `Promise<Payment>`: the payment as stored afterwards, see [Recover a missed webhook](./payments.md#recover-a-missed-webhook) | The payment does not exist, has no `providerId`, or its provider has no `syncPayment` (the test provider); the provider cannot be reached; storing the update fails |
| `expirePendingPayments` | `payload`, `{ afterHours? }`. Defaults to the `pendingPaymentExpiry` option's `afterHours`, and to 24 without that option | `Promise<ExpirePendingPaymentsResult>`: `{ canceled: Payment[], updated: Payment[], skipped: { paymentId, reason }[], failed: { paymentId, error }[] }`, see [Expire pending payments](./payments.md#expire-pending-payments). A payment whose check throws is logged, listed in `failed` and tried again by the next run | `afterHours` is not a positive number |
| `isAdminCollectionUser` | Payload's access arguments: `{ req }` | `boolean`: whether the request's user signed in through the admin collection (`admin.user`). The default `read` access of the three collections, and the default of every operation up to 0.16.0. Pass it as `access` to allow the writes again, see [Allow writes to every user of the admin collection](./configuration.md#allow-writes-to-every-user-of-the-admin-collection) | |
| `redactProviderData` | `providerData`, `payment: { provider?, returnToken? }` | A copy of `providerData` with the payment's return token replaced by `{returnToken}` and, for a `stripe` payment, without any `client_secret` and with every `next_action` reduced to its `type`. The payments collection applies it to every write. For provider data you keep elsewhere, and to clean rows from before it existed, see the [upgrade notes](../UPGRADING.md) | |
| `getUpgradeStatus` | `payload` | `Promise<UpgradeStatus>`: `{ pendingSteps, steps, recordStore, version }`. Every upgrade step with what the data says about it (`state`, `pending`, `unchangeable`) and the record of its last run. Reads only. See [See what is pending](./upgrade-steps.md#see-what-is-pending) | |
| `runUpgradeSteps` | `payload`, `{ ids?, trigger? }`. `ids` names the steps, default all; `trigger` is `'migration'` or `'script'`, for the record | `Promise<UpgradeStepResult[]>`: `{ id, count, outcome, recorded }` per step, in the order they ran. `outcome` is `ran`, or `skipped` when another run finished the work while this call waited. Can be called from a migration file or a script, see [Run the steps](./upgrade-steps.md#run-the-steps) | An id is not a step of the plugin (before anything runs); a step throws (the steps before it stay done) |
| `removeStoredPaymentRefunds` | `payload` | `Promise<number>`. A one-time MongoDB cleanup after upgrading from 0.7.0 or older, see the [upgrade notes](../UPGRADING.md). Can be called from a migration file or a script | |
| `repairUnreadableInvoiceFigures` | An upgrade step, not a function: `{ id, sinceVersion, safeWhileOldInstancesRun, check(payload), run(payload) }` | `check` resolves to the number of invoices whose `taxAmount` or `discountAmount` 0.16.0 stored as "not a number" (Postgres and SQLite) or whose `taxAmount` it stored empty (every database); `run` writes 0 there and resolves to the number of invoices it changed. Running it again changes nothing. Both can be called from a migration file or a script. See the [upgrade notes](../UPGRADING.md). Its type is exported as `UpgradeStep`. `runUpgradeSteps` runs this step and the next two with one call, and a run through `run` is recorded like any other | |
| `trimInvoiceNumbers` | An upgrade step, like `repairUnreadableInvoiceFigures` | `check` resolves to the number of invoices whose stored number has white space around it, by what JavaScript's `trim()` removes (0.16.0 stored a number as it was sent); `run` stores those numbers trimmed and resolves to the number it changed. A number that another invoice has in its trimmed form is logged and left as it is, see the [upgrade notes](../UPGRADING.md) | |
| `linkRecordedPayments` | An upgrade step, like `repairUnreadableInvoiceFigures` | `check` resolves to the number of invoices that record a payment which does not point back at them (0.16.0 did not write that link when an update gave an invoice its payment); `run` writes the invoice into the payment where one invoice records it and the payment points nowhere, and resolves to the number of payments it changed. A payment that two invoices record, or that points at another invoice, is logged and left as it is, see the [upgrade notes](../UPGRADING.md) | |
| `getPluginLogger` | `payload` | The plugin's logger: a child of `payload.logger`, at that logger's level unless `PAYLOAD_BILLING_LOG_LEVEL` names another. For a custom provider that should log like the built-in ones | |
| `createContextLogger` | `payload`, `context: string` | `{ debug, info, warn, error }` that prefix messages with `[context]` | |

What is thrown is a plain `Error` with a message, or Payload's `NotFound` for a missing document.
There are no error classes of the plugin's own.

The refund and sync functions also throw when `billingPlugin` is not in that Payload instance's
config, or is `disabled`.

`processRefund` and `processPendingRefunds` store a `pending` refund as `failed` when its provider
cannot issue refunds, and `onRefundFailed` is called for it.

Constants: `REFUND_TASK_SLUG`, `REFUND_SWEEP_TASK_SLUG`, `PAYMENT_EXPIRY_TASK_SLUG`,
`TEST_REFUND_SCENARIOS`.

From `@xtr-dev/payload-billing/stripe`: `stripeProvider(config)` and
`getStripeClientSecret(payload, paymentId, { overrideAccess?, req?, user? })` (the options type is `GetStripeClientSecretOptions`), which returns a
`Promise<string>`: the client secret of the payment's PaymentIntent, fetched from Stripe. It throws
when the payment does not exist or may not be read, is not a Stripe payment, has no `providerId`,
or Stripe does not answer with the PaymentIntent. See
[The client secret](./providers.md#the-client-secret).

From `@xtr-dev/payload-billing/mollie`: `mollieProvider(config)` and the type
`MollieProviderConfig`. The type is not in the main entry, because it is built on a type of
`@mollie/api-client` and the main entry's types need no optional package.

From `@xtr-dev/payload-billing/pdf`, see [Invoice PDFs](./invoice-pdf.md):

| Function | Arguments | Returns | Throws when |
|---|---|---|---|
| `defineInvoicePdf` | `config: InvoicePdfConfig` | The same object, typed as the `invoicePdf` option of `billingPlugin` | |
| `renderInvoicePdf` | `{ payload` or `req`, `id` or `invoice`, `overrideAccess?`, `user?`, `overrides? }` | `Promise<Buffer>`: the invoice as a PDF, see [The function](./invoice-pdf.md#the-function) | The `invoicePdf` option is not set, `pdfmake` is not installed, or the read of the invoice throws |
| `defaultInvoicePdfTemplate` | The arguments of a template: `{ view, format, labels, options, payload, req }` | `{ definition, sections }`: the default template's pdfmake document definition and its named parts, see [Replace the template](./invoice-pdf.md#replace-the-template) | |

It also exports the constant `DEFAULT_INVOICE_PDF_LABELS` and the types `InvoicePdfConfig`,
`InvoiceSeller`, `InvoicePdfLabels`, `InvoicePdfView`, `InvoicePdfLine`, `InvoicePdfTaxRow`,
`InvoicePdfFormat`, `InvoicePdfSections`, `InvoicePdfTemplate`, `InvoicePdfTemplateArgs`,
`InvoicePdfBeforeRenderHook`, `InvoicePdfBeforeRenderArgs`, `InvoicePdfContext` and
`RenderInvoicePdfArgs`. These types use pdfmake's, so a project that imports this entry needs
`@types/pdfmake`. The main entry's types do not: there the option is `InvoicePdfOption`, any
object.

`@xtr-dev/payload-billing/pdfmake` exports nothing. It is imported for its effect, in a project
that is built with Next.js `output: 'standalone'`: it gives the plugin imports of pdfmake that
the build can trace, see
[Standalone output and Docker images](./invoice-pdf.md#standalone-output-and-docker-images).
Import it only in a project that has pdfmake installed.

Types, from the main entry: `Payment`, `Invoice`, `Refund`, `PaymentStatus`, `InvoiceStatus`,
`RefundStatus`, `RefundReason`, `Address`, `InvoiceItem`, `CustomerInfo`, `BillingPluginConfig`,
`CustomerInfoExtractor`, `ExtractedCustomerInfo`, `BillingCollectionAccess`, `InvoiceNumberConfig`,
`InvoiceNumberFormatArgs`, `InvoiceNumberSeriesArgs`, `TaxConfig`, `TaxCategoryConfig`,
`InvoiceTaxBreakdownRow`, `TaxableLine`, `TaxBreakdownRow`, `InvoiceTotals`, `InvoiceTotalsInput`,
`RefundTax`, `RefundTaxOptions`, `RefundTaxSource`, `EarlierRefund`, `InvoicePdfOption`, `RefundJobsConfig`, `RefundPaymentArgs`,
`RefundHook`, `RefundHookArgs`, `DuplicatePaymentHook`, `DuplicatePaymentHookArgs`,
`PendingPaymentExpiryConfig`, `ExpirePendingPaymentsResult`, `PaymentProvider`, `ProviderData`,
`InitPayment`, `ProviderRefund`, `ProviderRefundRequest`, `StripeProviderConfig`,
`TestProviderConfig`, `TestProviderConfigResponse`, `PaymentScenario`,
`PaymentOutcome`, `PaymentMethod`, `RefundScenarioId`, `UpgradeStep`, `UpgradeStepsConfig`,
`UpgradeStepsAccess`, `UpgradeStatus`, `UpgradeStepStatus`, `UpgradeStepState`, `UpgradeStepRun`,
`UpgradeStepTrigger`, `UpgradeStepResult`, `RunUpgradeStepsOptions`, `UpgradeStepsRunResponse`,
`UpgradeStepDefinition`, `UpgradeStepCheck`. `AdvancedTestProviderConfig` is another name
for `TestProviderConfig`. `RefundPaymentArgs` is the second argument of `refundPayment`.

`@xtr-dev/payload-billing/rsc` exports `UpgradeStepsView` and `UpgradeStepsBanner`, the server
components of the admin page of the [upgrade steps](./upgrade-steps.md#from-the-admin-panel).
Payload loads them through the import map when `upgradeSteps.access` or `upgradeSteps.adminView`
is set; your own code does not import them. It is the only entry that imports `react` and
`@payloadcms/next`, which are optional peer dependencies for that reason.

There is no `/client` entry point.

## Endpoints of the upgrade steps

`GET /api/payload-billing/upgrade-steps` and `POST /api/payload-billing/upgrade-steps/run`, for
the users `upgradeSteps.access` allows. See [The endpoints](./upgrade-steps.md#the-endpoints).
