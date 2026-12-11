# Upgrading

What to do when moving between versions of `@xtr-dev/payload-billing`, newest first. The
[changelog](https://github.com/xtr-dev/payload-billing/blob/main/CHANGELOG.md) lists every change.
Until 1.0, a minor version can contain breaking changes.

## From 0.9.1 or older

### The test provider does not run in production

The test provider's endpoints settle payments and refunds without authentication. With
`testProvider({ enabled: true })` and `NODE_ENV` set to `production`, which is what `next start`
sets, Payload's initialization now fails with an error that names `allowInProduction`. The
provider's endpoints answer 403 there and creating a `provider: 'test'` payment throws.

- If the provider is already off in production, for example with
  `enabled: process.env.NODE_ENV !== 'production'`, there is nothing to do. `next build` and
  `payload generate:types` are not affected either way.
- If you run it on a production build on purpose, such as a staging or demo server that takes no
  real payments, pass `testProvider({ enabled: true, allowInProduction: true })`.
- Do not set the option on a server that takes real payments: whoever has a test payment's
  `checkoutUrl` can mark it paid.

### The test provider's endpoints act on test payments only

`POST /api/payload-billing/test/process` accepted the `providerId` of any payment, so with the test
provider enabled an anonymous request could mark a Mollie or Stripe payment `succeeded` and its
invoice `paid`. This was the case from 0.1.21 up to 0.9.1. The endpoints now answer for another
provider's payment, and for a refund of one, as they do for an unknown id. If the test provider
was enabled on a server that also took Mollie or Stripe payments, compare the payments marked
`succeeded` there with what the provider reports.

A scenario processed for a payment that has already settled no longer moves it back: a
`succeeded` or refunded payment keeps its status, as it does when a provider webhook reports an
older state. A `failed` or `canceled` test payment can still become `succeeded`.

### Marking an invoice paid no longer changes its payment

Updating an invoice to `paid` used to move a linked `pending` or `processing` payment to
`succeeded`. It leaves the payment alone now: a payment's status changes only through its provider
(webhook or sync), the test provider, or an update of the payment itself.

- If you mark invoices paid in your own code and relied on the payment following, update the
  payment there too: `payload.update({ collection: 'payments', id, data: { status: 'succeeded' } })`.
  Do that only for money you know the provider collected.
- For an invoice settled outside the provider, such as a bank transfer, there is nothing to do. The
  payment keeps the status it really has.
- An `afterChange` hook on payments no longer runs when an invoice is marked paid by hand.

### A payment marks its invoice paid only when it covers it

A payment that becomes `succeeded` used to mark its linked invoice `paid` whatever its amount or
currency. Now it does so when it is in the invoice's currency (letter case is ignored) and its
`amount` is at least the invoice's `amount`, the total after discount and tax. Otherwise the
payment is still `succeeded`, the invoice keeps its status, and a warning is logged:

```
Payment 12 (1 USD) succeeded, but does not cover its invoice 7 (10000 EUR); the invoice was not marked paid
```

- An invoice created without `currency` is in `USD`. A payment in another currency no longer
  closes it, so set `currency` on the invoice.
- A payment for less than `invoice.amount`, such as a deposit or the subtotal without tax, no
  longer closes the invoice. There are no partial payments: an invoice links one payment. Charge
  `invoice.amount`, or mark the invoice paid yourself.
- Invoices that are already `paid` stay `paid`.

## From 0.9.0 or older

These changes are in 0.9.1.

### Refunds for a provider that cannot issue them are refused

Applies to payments whose provider has no refund support, which among the built-in providers is
Stripe.

- `refundPayment` for such a payment throws, as it did, but leaves no `pending` refund document
  behind.
- Creating a refund without `providerId` and without `manual` for such a payment was accepted, as a
  `pending` refund that nothing could send. It is refused.
- `pending` refunds without a `providerId` that an older version left behind are stored as
  `failed` by the next `processPendingRefunds` or refund sweep, and `onRefundFailed` is called for
  each. To keep one as a record instead, set `manual: true` on it before upgrading.
- `processPendingRefunds` does not stop at the first refund that throws. It logs the error, leaves
  that refund `pending` and goes on. The refund is not in the returned list.

### A warning at startup on a database without transactions

On SQLite without `transactionOptions`, and on MongoDB without a replica set, the plugin logs one
warning when Payload starts. Set `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true` if you run that
way on purpose. See
[Databases and transactions](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#databases-and-transactions).

### One of two simultaneous provider updates is refused on Postgres and SQLite

When two webhooks read the same payment at the same moment, one is written and the other is logged
as a version conflict. Older versions wrote both on Postgres and SQLite, so a `failed` or
`processing` report arriving together with `succeeded` could overwrite it. Nothing to change.

### A dependency

The plugin depends on `@xtr-dev/payload-tx`, which is installed with it.

## From 0.7.0 or older: `payment.refunds` is a join

Up to 0.7.0 the payment stored a list of refund ids in `refunds`, which a hook rewrote for every
new refund. Since 0.8.0 it is a join field, see
[Read a payment's refunds](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#read-a-payments-refunds). No refund is lost: the refunds
collection always had each refund's `payment`, and the join reads that.

**Your code.** `payment.refunds` was an array of ids (or refund documents) and is
`{ docs, hasNextPage }`. Replace `payment.refunds` with `payment.refunds?.docs ?? []`, and mind the
limit of 10 and the cases where the field is absent. Code that wrote the list can drop that write.

**Postgres and SQLite.** The stored list lived in the `payments_rels` table (column `refunds_id`),
which the schema no longer has. With migrations (production), create and run one after upgrading:

```bash
pnpm payload migrate:create payment_refunds_join
pnpm payload migrate
```

The generated migration drops `payments_rels` (or only its `refunds_id` column, when you extended
the payments collection with another relationship that uses the table) and with it the stored
lists. Without the migration the table stays behind unused, which does no harm. In development,
where the adapter pushes the schema, Payload asks you to confirm dropping the table.

**MongoDB.** There is no schema to migrate, so payment documents written by 0.7.0 or older keep
the stored array. What that means depends on the version you upgrade to:

- **0.8.0 and 0.8.1: the arrays must be removed.** Reads through the Local API and REST are fine
  (the join replaces the stored value), but a payment with a non-empty stored list cannot be
  updated or deleted, cannot be read over GraphQL or with `joins: false`, and a refund or webhook
  that changes its status fails. All of these end in `Cannot set properties of undefined (setting
  '0')`. Run the cleanup below together with the deploy, or upgrade past 0.8.1.
- **0.9.0 and later: the arrays are ignored.** The plugin takes a stored list out of every payment
  it reads, so nothing fails and the join is all you see. The cleanup is optional: it only frees
  the space the arrays take and keeps them out of database dumps and queries you run against
  MongoDB yourself.

`removeStoredPaymentRefunds` (0.9.0 and later) removes the arrays. Call it once after the upgrade,
from a [migration](https://payloadcms.com/docs/database/migrations) or a one-off script:

```typescript
import { removeStoredPaymentRefunds } from '@xtr-dev/payload-billing'

const removed = await removeStoredPaymentRefunds(payload)
payload.logger.info(`Removed the stored refund list from ${removed} documents`)
```

- It unsets `refunds` on the documents of your payments collection (and `version.refunds` on their
  stored versions, if you extended the collection with `versions`) and nothing else. No hook runs,
  and `updatedAt` and `version` keep their values. No refund is touched.
- It returns the number of documents it changed. A second run finds nothing and returns `0`, so
  running it twice, or in a migration that is retried, is safe.
- On Postgres and SQLite it does nothing and returns `0`.
- The write goes to MongoDB directly, outside of a transaction of the caller.
- Instances still running 0.7.0 keep writing the list, so run it once they are gone.

On 0.8.0 or 0.8.1, which do not have the function, run the same statement yourself:
`db.payments.updateMany({ refunds: { $exists: true } }, { $unset: { refunds: '' } })` in `mongosh`
(`payments` is your payments collection).

## From 0.5.x or older: no `/client` and `/rsc` entry points

`@xtr-dev/payload-billing/client` and `@xtr-dev/payload-billing/rsc` were removed in 0.6.0. They
held demo components that nothing used. Remove imports from them.

## Errors specific to older versions

- **MongoDB, version 0.8.0 or 0.8.1, after upgrading from 0.7.0 or older: updating or deleting a
  payment that has refunds fails with `Cannot set properties of undefined (setting '0')`.** The
  payment still holds the refund list the old versions stored, and these two versions cannot
  handle it. Upgrade, or remove the lists as described above.
- **Postgres, version 0.7.0 or older: creating a refund or an invoice with `payment` set hangs, or
  a refunded payment stays `succeeded`.** Upgrade. Those versions updated the payment on a second
  database connection, outside the request's transaction. That update waited for a row lock the
  request itself held: the request never returns and two pool connections stay busy. With
  `lock_timeout` set you get `canceling statement due to lock timeout` in the log and a payment
  without the refund or invoice link. The payment's status was also derived without seeing the
  refund being saved, so it never became `refunded` or `partially_refunded`, on MongoDB replica
  sets too. `refundPayment` calls with the same idempotency key in parallel timed out for the same
  reason. A payment left `succeeded` by an older version is corrected the next time one of its
  refunds changes status.
- **Version 0.9.0 or older, Stripe: `refundPayment` fails and a later refund says `exceeds the 0
  still refundable`.** The failed call left a `pending` refund that reserves the whole amount.
  Upgrade: the next refund sweep or `processPendingRefunds` run stores it as `failed`, which frees
  the amount.
