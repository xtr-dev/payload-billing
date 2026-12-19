# Configuration

The options of `billingPlugin`, the three ways to bill a customer, access control, the environment
variables the plugin reads, and how it behaves with and without database transactions. The
[README](https://github.com/xtr-dev/payload-billing#readme) covers setup.

## Options

```typescript
billingPlugin({ providers: [/* ... */] })
```

| Option | Type | Default | |
|---|---|---|---|
| `providers` | `PaymentProvider[]` | `[]` | See [providers.md](./providers.md). `undefined` and `null` entries are skipped, so `testProvider({ enabled: false })` can stay in the list |
| `collections` | `{ payments?, invoices?, refunds?, sequences?, upgradeSteps? }` | slugs `payments`, `invoices`, `refunds`, `billing-sequences`, `billing-upgrade-steps` | Each a slug string or `{ slug?, access?, extend? }`, see [Collection slugs and extensions](#collection-slugs-and-extensions). `sequences` and `upgradeSteps` take a slug only: they hold the counters of the invoice numbers and the record of the [upgrade steps](./upgrade-steps.md), and are hidden |
| `invoiceNumbers` | `{ format?, reset?, timeZone?, assign?, startAt?, series? } \| 'timestamp'` | consecutive per calendar year: `INV-2026-0001` | See [Invoice numbers](./invoices.md#invoice-numbers). `'timestamp'` gives the numbers of 0.16 and older |
| `invoices` | `{ lockTotals?: 'issued' \| 'paid' \| false }` | `lockTotals` off | `lockTotals` refuses changes to the lines, totals, addressee and number of an invoice once it is issued or paid, for callers of the API. See [Locking issued invoices](./invoices.md#locking-issued-invoices) |
| `customerRelationSlug` | `string` | none | Slug of your customers collection. Adds a `customer` relationship to invoices |
| `customerInfoExtractor` | `(customer) => CustomerInfo \| Promise<CustomerInfo>` | none | Fills the invoice's customer fields from the customer document, see [Customers](#customers) |
| `invoicePdf` | `true \| { seller?, labels?, locale?, timeZone?, pageSize?, colors?, footer?, notes?, filename?, font?, fonts?, hooks?, template?, endpoint? }` | off | Invoices as PDF files: an endpoint and `renderInvoicePdf`. Needs the `pdfmake` package. Write the object with `defineInvoicePdf` from `@xtr-dev/payload-billing/pdf`, which types it. See [Invoice PDFs](./invoice-pdf.md) |
| `tax` | `{ categories?: Record<string, { rate, label?, reason? }> }` | none | Named tax rates for invoice lines, see [Tax](./invoices.md#tax) |
| `hooks` | `{ onRefundStatusChange?, onRefundSucceeded?, onRefundFailed?, onDuplicatePayment? }` | none | The refund hooks, see [refunds.md](./refunds.md#refund-hooks), and `onDuplicatePayment`, called when a second payment succeeds for an invoice that is already paid, see [payments.md](./payments.md#two-payments-for-one-invoice). For anything else on payments and invoices, add Payload collection hooks with `extend` |
| `refundJobs` | `boolean \| { queue?, sweepSchedule? }` | off | See [refunds.md](./refunds.md#refund-jobs) |
| `pendingPaymentExpiry` | `boolean \| { afterHours?, queue?, schedule? }` | off | Cancels payments that stay `pending` for longer than `afterHours` (default 24), after asking the provider. See [payments.md](./payments.md#expire-pending-payments) |
| `upgradeSteps` | `{ access?, adminView?, autoRun? }` | nobody may use the admin page and its endpoints, no page, no automatic running | The one-off data changes a new version asks for. `access: ({ req }) => boolean` says who may see and run them in the admin panel and through the two endpoints. `adminView` adds the page at `/admin/billing-upgrade-steps` and a dashboard notice; it defaults to on when `access` is set. `autoRun: true` runs pending steps when the application starts. See [Upgrade steps](./upgrade-steps.md) |
| `disabled` | `boolean` | `false` | Turns the plugin off without changing the database schema, for example in one environment. The collections stay in the schema, so stored data stays, but all access to them is denied, they are hidden in the admin panel, and their hooks, the endpoints and the providers are skipped |

## Customers

Every invoice stores the customer's details on the invoice itself, in `customerInfo`
(`{ name, email, phone?, company?, taxId? }`) and `billingAddress`
(`{ line1, line2?, city, state?, postalCode, country }`), so an invoice does not change when the
customer's own document does. Which of these fields you have to pass depends on two options.

**Neither option (the default).** There is no `customer` field. `customerInfo.name`,
`customerInfo.email` and the address fields `line1`, `city`, `postalCode` and `country` are
required.

**`customerRelationSlug` only.** The invoice gets a `customer` relationship to that collection.
Give a `customer`, or a name and an email in `customerInfo`. The address is optional. Nothing is
copied: an invoice created with only a `customer` has empty customer fields, and you read the
details through the relationship.

**`customerRelationSlug` and `customerInfoExtractor`.** When an invoice is created with a
`customer`, or its `customer` changes, the plugin loads that customer document and calls the
extractor with it. The result replaces any `customerInfo` passed alongside, and the
`billingAddress` when the extractor returns one.

```typescript
import type { CustomerInfoExtractor } from '@xtr-dev/payload-billing'

// `customer` is a document of your customers collection. Its type is `any`.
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

- The extractor can be `async`, for example to read an address from another collection. The
  invoice waits for it.
- When it throws or rejects, the invoice is not saved: `payload.create` throws
  `Failed to extract customer information`, REST answers 500, and the cause is in the server log.
- A `customer` id that matches no document is refused with status 400 and
  `The selected customer does not exist`.
- An invoice for a guest leaves `customer` empty and passes a name and an email in `customerInfo`.
  The extractor is not called. An invoice with neither is refused.
- The customer fields are read-only in the admin panel with this option, so guest invoices are
  created through the Local API, or through REST by a user with `create`
  [access](#access-control).

## Collection slugs and extensions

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
  },
})
```

`extend` receives the finished collection config and runs last, so it can change fields, hooks,
admin options and access. Spread the existing hooks when adding your own: dropping them removes
the plugin's behaviour.

Code that works with the billing collections without knowing their slugs, such as another
plugin, reads them with `getBillingCollections`. In a plugin it takes the config, and only
works when that plugin comes after `billingPlugin` in `plugins`. On a running instance it takes
`payload`.

```typescript
import type { Config } from 'payload'
import { getBillingCollections } from '@xtr-dev/payload-billing'

export const myPlugin = (config: Config): Config => {
  const billing = getBillingCollections(config)
  if (!billing) {
    throw new Error('Add myPlugin after billingPlugin')
  }
  // billing.payments is 'billing-payments' with the options above
  return config
}
```

The plugin records the slugs in `config.custom`, under the key `@xtr-dev/payload-billing`.

## Access control

Access control is asked for a caller of the API: REST, GraphQL, the admin panel, and the Local API
with `overrideAccess: false`. The defaults on all three collections:

| Operation | Default |
|---|---|
| `read` | The request's user signed in through the collection Payload uses for the admin panel (`admin.user`, normally `users`). There is no role check. Anonymous requests and users of other auth collections are denied. API-key users of the admin collection count as its users |
| `create`, `update`, `delete` | Refused for everyone, with a 403 |

So until you set `access`, the three collections are read-only in the admin panel: staff see the
documents, without a **Create New** button and without **Save**, **Delete** or **Duplicate**. At
start the plugin logs one `info` line that says so, and that says where `read` still has its
default. The line stops once any write on any of the three has an `access` function. It also stops
when another plugin wraps the access functions of these collections (`ecommerceBilling()` of
`@xtr-dev/payload-ecommerce` does), whether or not the writes are still refused.

The plugin's own work (webhooks, providers, `refundPayment`, the refund jobs, the upgrade steps)
and your own code use the Local API, which overrides access by default. None of it needs `access`.

`access` takes one function per operation and replaces the operations it names. The others keep
their default:

```typescript
import type { Access } from 'payload'

// `role` is a field of your own users collection
const isStaff: Access = ({ req }) => req.user?.role === 'staff'

billingPlugin({
  collections: {
    // No `delete` on payments and refunds: it keeps the default and stays refused
    payments: { access: { read: isStaff, create: isStaff, update: isStaff } },
    invoices: { access: { read: isStaff, create: isStaff, update: isStaff, delete: isStaff } },
    refunds: { access: { read: isStaff, create: isStaff, update: isStaff } },
  },
})
```

- Set `read` if customers sign up in the admin collection itself. The default lets each of them
  read every billing document. The README has a config for that case, in which staff manage
  billing and a customer reads their own invoices and payments:
  [Set `access`: who may read and write](https://github.com/xtr-dev/payload-billing#set-access-who-may-read-and-write).
- `status` is an ordinary writable field on payments and invoices. Whoever may create or update
  payments can store `succeeded`, and access control is the only guard. On refunds an API
  caller cannot store `succeeded`, see [Refunds](./refunds.md#refund-from-the-admin-panel-or-rest).
- Access to one collection does not reach into another through the link between an invoice
  and a payment: an API caller can only link documents they can read, see
  [Who may link a payment and an invoice](./payments.md#who-may-link-a-payment-and-an-invoice).
- Creating a refund reserves a payout, and with [refund jobs](./refunds.md#refund-jobs) sends it,
  so give `refunds.create` to the people who may pay money back and to nobody else.
- Access functions decide per document. To hide single fields, such as `providerData`, add field
  access with `extend`, as in the example below.
- An explicit `undefined` for an operation keeps the default. `extend` runs after `access` and can
  replace the whole `access` object of the collection.
- A check on `role` alone trusts every auth collection that has such a field. If your project
  has more than one auth collection, ask for the collection as well:
  `req.user?.collection === 'users' && req.user.role === 'staff'`.

### Versions

The plugin does not turn on versions. If you do, through `extend`, Payload asks a function of its
own before it shows them, `readVersions`, and without one it lets every signed-in user of every
auth collection read every version. So the plugin sets a default for it on the three collections:
versions are read by whoever may read the documents.

| What you set | Who reads versions |
|---|---|
| Nothing | Users of the admin collection, as for `read` |
| `read` | Whoever your `read` allows. When it returns a query, a caller gets the versions that match it: `{ customer: { equals: id } }` is applied to the versions as `{ 'version.customer': { equals: id } }`, and a condition on `id` as one on `parent` |
| `readVersions` | Whoever that function allows. It replaces the default, and Payload applies a query it returns to the versions as it is, so write the paths with `version.` in front |

A query is matched against the version as it was stored, not against the document as it is now:
an invoice that moved to another customer leaves its older versions readable by the first one.
Restoring a version writes the document, so it follows `update` access and is refused by default.
Payload's other access functions do not apply to these collections: `unlock` and `admin` are for
auth collections only.

### Allow writes to every user of the admin collection

The default check for `read` allows every user of the admin collection. The plugin exports it as
`isAdminCollectionUser`, and you can use it for the writes as well:

```typescript
import { billingPlugin, isAdminCollectionUser } from '@xtr-dev/payload-billing'

const writes = { create: isAdminCollectionUser, update: isAdminCollectionUser, delete: isAdminCollectionUser }

billingPlugin({
  collections: { payments: { access: writes }, invoices: { access: writes }, refunds: { access: writes } },
})
```

Use it only when nobody but your staff can sign in to the admin collection. It cannot tell a
customer who registered there from staff, and such a customer could then mark a payment as
succeeded or create a refund. With customers in that collection, use a role check as above.

### Let customers create payments

The safest way to let a customer pay is a route of your own that creates the payment with the
Local API, as in the README's quick start. Your server then decides the amount and the invoice, and
no `access` is needed.

If the browser has to create the payment itself, over REST or GraphQL, open `create` on payments
for customers, and for pending payments only:

```typescript
import type { Access } from 'payload'

const isStaff: Access = ({ req }) => req.user?.collection === 'users' && req.user.role === 'staff'

// A customer may create a payment that is still to be paid. Without the check on `status`, a
// customer could send `status: 'succeeded'` and mark their own invoice paid.
const staffOrPendingOnly: Access = ({ req, data }) => {
  // Users of your `users` collection only: a user of another auth collection is no customer
  if (req.user?.collection !== 'users') return false
  if (req.user.role === 'staff') return true
  // Payload also asks without data, to tell the admin panel what the user may do
  return !data || data.status === undefined || data.status === 'pending'
}

// Staff read every document, a customer the documents whose `customerPath` is their own id
const staffOrOwner = (customerPath: string): Access => ({ req }) => {
  if (req.user?.collection !== 'users') return false
  if (req.user.role === 'staff') return true
  return { [customerPath]: { equals: req.user.id } }
}

billingPlugin({
  providers: [/* ... */],
  customerRelationSlug: 'users',
  collections: {
    invoices: { access: { read: staffOrOwner('customer'), create: isStaff, update: isStaff } },
    payments: { access: { read: staffOrOwner('invoice.customer'), create: staffOrPendingOnly, update: isStaff } },
    refunds: { access: { read: isStaff, create: isStaff, update: isStaff } },
  },
})
```

What a customer can and cannot do with this config:

| Request of a customer | Answer |
|---|---|
| Create a pending payment for an invoice of their own | 201, with the `checkoutUrl` |
| Create a payment with `status: 'succeeded'`, or any status but `pending` | 403, from `staffOrPendingOnly` |
| Create a payment for an invoice they cannot read, or one that does not exist | 400 at `invoice`, see [Who may link a payment and an invoice](./payments.md#who-may-link-a-payment-and-an-invoice) |
| Update or delete a payment, their own included | 403: `update` is for staff and `delete` keeps the default |
| Any request of a user of another auth collection, or of nobody | 403: all three functions ask for the `users` collection |
| Create, update or delete an invoice or a refund | 403 |

Two things the plugin does not check for you:

- **The amount.** The customer sends it. A payment for less than its invoice is collected like any
  other and does not mark the invoice paid. Compare `payment.amount` with `invoice.amount` in your
  own hook if a short payment must be refused.
- **A payment without an invoice.** With this `read` access a customer cannot read such a payment
  back, so send the invoice with the payment, or decide `read` in another way.

### Let customers read their own payments

To let customers from an auth collection of their own (here `customers`) read their invoices and
payments over REST or GraphQL, return a query from `read`. A payment has no customer field, so it
is reached through its invoice. Hide the fields a customer must not see with field access:

```typescript
import type { Access, CollectionConfig, FieldAccess } from 'payload'

// 'users' is the admin collection, so these are your staff
const staffOnly: FieldAccess = ({ req }) => req.user?.collection === 'users'

// Staff read everything, a customer reads the documents whose `customerPath` is their own id
const staffOrOwner = (customerPath: string): Access => ({ req }) => {
  if (!req.user) return false
  if (req.user.collection === 'users') return true
  return { [customerPath]: { equals: req.user.id } }
}

// providerData is the provider's raw response, which can hold the customer's name and bank
// account. returnToken identifies the payment on your return page.
const hideProviderFields = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  fields: collection.fields.map((field) =>
    'name' in field && ['providerData', 'returnToken'].includes(field.name)
      ? { ...field, access: { read: staffOnly } }
      : field,
  ),
})

billingPlugin({
  providers: [/* ... */],
  customerRelationSlug: 'customers', // adds invoice.customer
  collections: {
    invoices: { access: { read: staffOrOwner('customer') } },
    payments: { access: { read: staffOrOwner('invoice.customer') }, extend: hideProviderFields },
  },
})
```

A customer then gets only their own payments, without `providerData` and `returnToken`, and cannot
filter by those fields. `create`, `update` and `delete` keep the default, so nobody can write
through the API: add them for your staff as shown above.

A customer can still read the other
fields, `metadata` and `checkoutUrl` included. Add `metadata` to the list if you keep internal
notes there. The Local API skips access control, so the return route from the README's quick start
keeps working.

## Environment variables

The plugin reads these itself:

| Variable | Used for |
|---|---|
| `PAYLOAD_SERVER_URL`, `PAYLOAD_PUBLIC_SERVER_URL`, `SERVER_URL`, `NEXT_PUBLIC_SERVER_URL` | The site's public origin, in that order, for the Mollie webhook URL and the test checkout. See [Server URL](./providers.md#server-url) |
| `NODE_ENV` | With `production`, Mollie refuses missing, non-HTTPS and localhost URLs instead of falling back to localhost, and an enabled test provider makes Payload's initialization fail unless it has `allowInProduction` |
| `PAYLOAD_BILLING_LOG_LEVEL` | Level of the plugin's log lines alone, for example `debug` or `error`. Without it the plugin logs at the level of Payload's logger (the `logger` option of your Payload config); with it, this level wins in both directions |
| `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` | `true` or `1` silences the startup warning on a database without transactions |

`MOLLIE_API_KEY`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in the examples are names of
your own choosing: you pass their values in the provider config.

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

```text
Writes spanning several documents are not atomic on this database (SQLite). Reported for: @xtr-dev/payload-billing. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
```

The check opens a transaction and rolls it back, so it writes nothing, and the plugin starts even
when the check itself fails. It comes from
[`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), and other plugins that use it share
the one warning.

**Two provider updates of one payment at the same moment.** When two webhooks, or a webhook and
`syncPaymentFromProvider`, read the same payment at once, one of them is written and the other is
refused and logged as a version conflict. A webhook that lost this way answers 500, so the
provider delivers it again and it is then applied or refused against the status that was written.

This holds on Postgres, SQLite and MongoDB, with or
without transactions. The plugin detects this with the payment's `version` field, a counter it
raises on every update. It is not related to Payload's document versions.

**A related document that no longer exists** is not a failure. When a payment succeeds and its
invoice is gone, when an invoice is created and its payment is gone, or when a refund changes
and its payment is gone, the plugin logs a warning, skips that update and saves your document.

Refund hooks then get `payment: null`. This happens on MongoDB, which keeps the id of a deleted
document in the documents that point at it. On Postgres and SQLite, deleting an invoice clears
`payment.invoice`, and a payment that has refunds cannot be deleted.

**Write conflicts on MongoDB.** Two requests that change the same payment at the same moment can
collide, and MongoDB aborts one of them. `refundPayment`, `processRefund` and the refund sweeps
wait and try again themselves, and so does the write of a status a provider reports (a webhook),
up to ten times within about three seconds, also when it collides with a save of the payment's invoice;
after that the webhook is answered with an error and the provider delivers the event again.
Your own `payload.update` of a payment or refund is not retried: repeat the request. Over REST
such a request on a payment is answered with a 503 that says so.

Through the Local API the error depends on which write lost. A write of the plugin's own (the
link between a payment and its invoice) fails with a 503.

A save that Payload itself writes,
such as your `payload.update` of a payment's `description` while another request links that
payment, fails with MongoDB's own error: it has no `status`, its message starts with "Write
conflict", and `error.hasErrorLabel('TransientTransactionError')` is true. The plugin cannot
replace that error, because it is thrown by Payload's write after the plugin's hooks have run.
Nothing of the request is stored in either case.
