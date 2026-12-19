# Upgrading

What to do when moving between versions of `@xtr-dev/payload-billing`, newest first. The
[changelog](https://github.com/xtr-dev/payload-billing/blob/main/CHANGELOG.md) lists every change.
Until 1.0, a minor version can contain breaking changes.

## To the version after 0.19.0

### New: `recurring` on payments, and three new columns

Payments have a new group of fields, `recurring`, for
[saved payment methods](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#saved-payment-methods).
Nothing changes for payments that do not use it.

**What to do: one schema migration on Postgres and SQLite.** With migrations, create and run one:

```bash
pnpm payload migrate:create billing_recurring
pnpm payload migrate
```

It adds the columns `recurring_mode`, `recurring_customer_id` and `recurring_mandate_id` to the
payments table, and on Postgres an enum type for `recurring_mode`. In development, where Payload
pushes the schema, and on MongoDB there is nothing to run.

## To 0.18.0

### New: upgrade steps are tracked, and the schema has a new table

An upgrade step is a one-off change to stored data that a version asks for:
`repairUnreadableInvoiceFigures`, `trimInvoiceNumbers` and `linkRecordedPayments` of
[To 0.17.0](#to-0170), and `removeStoredPaymentRefunds` for MongoDB. The plugin now keeps them
in one list, records when each ran, and has one call that runs them all.
[Upgrade steps](https://github.com/xtr-dev/payload-billing/blob/main/docs/upgrade-steps.md)
describes all of it.

Nothing you already did has to be done again, and nothing in your code has to change. The
migration file and the script of [To 0.17.0](#to-0170) keep working as written, and the four
functions return what they returned.

**What to do: one schema migration on Postgres and SQLite.** The record of the steps is a new
hidden collection, `billing-upgrade-steps`. With migrations, create and run one as for any new
collection:

```bash
pnpm payload migrate:create billing_upgrade_steps
pnpm payload migrate
```

On Payload 3.96 the migration creates one table, `billing_upgrade_steps`, and changes no
other table. On Payload 3.37 it also adds a column for the collection to
`payload_locked_documents_rels`, as for any new collection; which version in between stopped
doing that was not checked. In development, where Payload pushes the schema, and on MongoDB
there is nothing to run.
`collections.upgradeSteps` gives the collection another slug.

**What you see if you change nothing:**

- Until the table exists (Postgres and SQLite with migrations), Payload starts and serves
  requests as before, and the plugin logs one warning at every start that names the
  collection and the two commands. The steps can still be run from a migration file or a
  script, without a record. Nothing else of the plugin reads the table.
- The warning at start for a step that has work is worded differently: one line per step, with
  its id, the version it came with, the number of documents and the call that runs it. As
  before, there is none when no step has work, and no step runs by itself.
- The first start of a new installation, one without payments, invoices and refunds, writes
  nothing. A start on a database with billing documents writes nothing either.
- Each run of a step writes one document to the new collection, also a run through the
  functions of 0.17.
- Two endpoints are added, `GET /api/payload-billing/upgrade-steps` and
  `POST /api/payload-billing/upgrade-steps/run`. They answer 401 without a signed-in user and
  403 to every user until you set `upgradeSteps.access`.
- Nothing is added to the admin panel, and your import map does not change, until you set
  `upgradeSteps.access` or `upgradeSteps.adminView`.
- The package has two more optional peer dependencies, `react` and `@payloadcms/next`, for
  the admin page. They are imported only by the new `@xtr-dev/payload-billing/rsc` entry, and
  a project with an admin panel has both.

**One call for every step.** From this version on, the migration file of an upgrade can call
`runUpgradeSteps` and no longer has to name the steps. Create an empty migration with
`pnpm payload migrate:create run_billing_upgrade_steps --force-accept-warning` and replace its
content with:

```typescript
import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-postgres' // or '@payloadcms/db-sqlite'

import { runUpgradeSteps } from '@xtr-dev/payload-billing'

export async function up({ payload }: MigrateUpArgs): Promise<void> {
  for (const { id, count } of await runUpgradeSteps(payload, { trigger: 'migration' })) {
    payload.logger.info(`Upgrade step ${id} changed ${count} document(s)`)
  }
}

export async function down(_args: MigrateDownArgs): Promise<void> {
  // The steps replace values that carried no information, so there is nothing to put back.
}
```

Then run `pnpm payload migrate`. Keep the file apart from the migration that changes the
schema, and after it: Payload commits one migration before it starts the next, and the steps
write outside the migration's transaction. For a project that comes from 0.16.0 this file
takes the place of the `repair_invoice_figures` migration of [To 0.17.0](#to-0170). A project
that already ran that one does not need this one: all its steps find nothing to do.

Without migrations, and on MongoDB, the same call from a script:

```typescript
import config from '@payload-config'
import { runUpgradeSteps } from '@xtr-dev/payload-billing'
import { getPayload } from 'payload'

const payload = await getPayload({ config })
for (const { id, count } of await runUpgradeSteps(payload, { trigger: 'script' })) {
  payload.logger.info(`Upgrade step ${id} changed ${count} document(s)`)
}
await payload.db.destroy?.()
process.exit(0)
```

`getUpgradeStatus(payload)` returns which steps are pending, read from the data, with the
record of their last run. It reports nothing pending once the steps have run.

`pnpm test:upgrade` in the plugin's repository runs both forms on a database that 0.16.0
filled, on SQLite and on Postgres: the `repair_invoice_figures` migration as written in
[To 0.17.0](#to-0170), and the one-call file of this section on a second copy. After each,
`getUpgradeStatus` reports no pending step.

**Optional: the admin panel and automatic running.** `upgradeSteps.access` says who may see and
run the steps in the admin panel, and `upgradeSteps.autoRun` lets the plugin run pending steps
when the application starts. Both are off by default. See
[Upgrade steps](https://github.com/xtr-dev/payload-billing/blob/main/docs/upgrade-steps.md).

## To 0.17.0

### Breaking: the API refuses writes to payments, invoices and refunds until you set `access`

Up to 0.16.0 every user of the admin collection (`admin.user`, normally `users`) could create,
update and delete payments, invoices and refunds over REST, GraphQL and in the admin panel. Now
nobody can, until your config says who may. `read` is unchanged: every user of the admin
collection reads all three.

What you see without a change to your config:

- In the admin panel the three collections are read-only. There is no **Create New** button, and a
  document opens without **Save**, **Delete** and **Duplicate**.
- REST and GraphQL answer a create, update or delete with HTTP 403, "You are not allowed to
  perform this action." So does the Local API when you call it with `overrideAccess: false`.
- At start the plugin logs one `info` line that says the three collections refuse writes
  through the API. It stops once you set `access` for a write.

What keeps working without a change:

- Your own code through the Local API (`payload.create`, `payload.update`, `payload.delete`),
  which overrides access by default. A checkout route that creates the payment on your server,
  as in the README's quick start, is not affected.
- The provider webhooks, the test provider's checkout page and endpoints, `refundPayment`,
  `processRefund`, the sweeps, the refund jobs, the expiry of pending payments,
  `syncPaymentFromProvider`, `renderInvoicePdf` and the PDF endpoint, and the upgrade steps.
- Reading, for whoever could read before.

Why: `status` is an ordinary writable field. Whoever may update a payment can set it to
`succeeded`, which marks its invoice paid, and whoever may create a refund starts a payout. On a
site where customers sign up in the admin collection, the old default gave every one of them that
power, and the plugin cannot tell such a site from one where only staff sign in.

What to do depends on who writes through the API on your site.

**Nobody does: only your server code and the webhooks write.** Change nothing.

**Staff work in the admin panel.** Say who your staff are, with a role of your own, for the
operations they need. This is the recommended form:

```typescript
import type { Access } from 'payload'
import { billingPlugin } from '@xtr-dev/payload-billing'

// `role` is a field of your own users collection. Give it field access, so that a user
// cannot change their own role.
const isStaff: Access = ({ req }) => req.user?.role === 'staff'
const staffWrites = { create: isStaff, update: isStaff, delete: isStaff }

billingPlugin({
  providers: [/* ... */],
  collections: {
    payments: { access: staffWrites },
    invoices: { access: staffWrites },
    refunds: { access: staffWrites },
  },
})
```

Leave out an operation that staff do not need, for example `delete` on payments and refunds: it
then stays refused.

**You want exactly what 0.16.0 did.** The old rule is exported as `isAdminCollectionUser`. It
allows every user of the admin collection and looks at no role:

```typescript
import { billingPlugin, isAdminCollectionUser } from '@xtr-dev/payload-billing'

const writes = { create: isAdminCollectionUser, update: isAdminCollectionUser, delete: isAdminCollectionUser }

billingPlugin({
  providers: [/* ... */],
  collections: {
    payments: { access: writes },
    invoices: { access: writes },
    refunds: { access: writes },
  },
})
```

This is only safe when customers cannot sign up in the admin collection. If anybody but your staff
can get an account there (a public registration form, `POST /api/users` open to visitors), each of
those accounts can mark payments as succeeded and create refunds with this config. Use the role
check above instead.

**Customers create payments over REST or GraphQL from the browser.** Up to 0.16.0 this worked
only for customers in the admin collection, or with an `access` of your own. If you set
`collections.payments.access.create` yourself, it still applies. If you relied on the default,
open `create` on payments, for pending payments only:

```typescript
import type { Access } from 'payload'
import { billingPlugin } from '@xtr-dev/payload-billing'

const isStaff: Access = ({ req }) => req.user?.collection === 'users' && req.user.role === 'staff'

// A customer may create a payment that is still to be paid, and nothing else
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

With this config the plugin and your access still refuse, for a customer:

- a payment for an invoice the customer cannot read, or that does not exist (400 at `invoice`);
- a payment created with a status other than `pending` (403, from `staffOrPendingOnly`);
- every update and delete of a payment, the customer's own included (403);
- every write to invoices and refunds (403).

A user of another auth collection, if your project has one, is refused everything (403): the
three functions ask for the `users` collection, not only for a signed-in user.

They do not check the `amount` the customer sends: a payment for less than its invoice is
collected and leaves the invoice unpaid. And without the check on `status` in `create`, a
customer could create a payment as `succeeded` and so mark their own invoice paid; no rule of
the plugin refuses that for a caller who has `create` access. A route on your server that creates
the payment with the Local API avoids both, and needs no `access` at all.
[Access control](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#access-control)
has the details.

Also check:

- **Scripts and integrations that call REST or GraphQL with an API key** of an admin user get a
  403 on writes until that user is allowed by your `access`.
- **`collections.<name>.access` that sets `read` only**, as the examples for customers who read
  their own invoices did: the writes were open to admin users next to it and are closed now. Add
  the writes for your staff.
- **`collections.<name>.extend` that replaces `access`** is not affected: `extend` runs last and
  what it returns is used as it is.
- **Tests of your own** that write as an admin user with `overrideAccess: false` need the same
  `access`.
- **If you turned on `versions` for a billing collection** (through `extend`): reading versions
  now follows `read`. Up to 0.16.0 every signed-in user of every auth collection could read
  every version, because the plugin set no `readVersions` and that is what Payload then does.
  Now the versions are for whoever your `read` allows, or for users of the admin collection when
  you set none. To decide it apart from `read`, set `collections.<name>.access.readVersions`,
  see [Versions](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#versions).
- **With `@xtr-dev/payload-ecommerce` 0.11.0** and its `ecommerceBilling()`: the checkout, the
  order that follows its payment, and the refund button and endpoint keep working without
  `access`, because they write with the Local API. `ecommerceBilling()` only narrows the access the
  billing collections already have, so it opens nothing: shop admins who create or change payments
  and refunds in the admin panel or over REST need the `access` above.

### Breaking: Node.js 18 and 20 are no longer supported

`engines.node` was `^18.20.2 || >=20.9.0` and is now `^22.23.5 || ^24.22.3 || >=26.13.1`: Node.js 22
from 22.23.5, Node.js 24 from 24.22.3, or 26.13.1 and newer. It is the range Payload 3.96.0
declares, the version the plugin's tests run on. This affects you if your project runs on Node.js 18
or 20, or on an older release of 22 or 24 (`node --version` shows it).

What you see: on a Node.js outside the range, npm prints `npm warn EBADENGINE Unsupported engine`
for the package and installs it anyway, and pnpm installs it without a message. With `engine-strict`
set, both refuse to install: npm with `EBADENGINE`, pnpm with `ERR_PNPM_UNSUPPORTED_ENGINE`. No code
was changed for this, so nothing new fails at run time.

What to do: move the project to a Node.js release in the range. If you cannot yet, stay on 0.16.0,
the last version that declares the old range.

Why: the plugin is developed and tested against Payload 3.96.0, which needs this range itself, and
no CI job runs the plugin on Node.js 18 or 20. The old range promised versions that nothing checked.

For an older Payload this is stricter than Payload's own requirement. The plugin still accepts
`payload` `^3.37.0`, and Payload up to 3.90 declares `^18.20.2 || >=20.9.0` (3.91: `>=20.18.1`; 3.92
and 3.93: `^22.23.4 || >=24.22.1`). A project on such a Payload and on Node.js 20 satisfies Payload
but not this package, and gets the engines message above from the plugin alone.

### Breaking: new invoices get consecutive numbers, and the schema has a new table

An invoice created without a `number` used to get `INV-<unix time in ms>-<three random digits>`
(`INV-1797001548698-790`). It now gets the next number of a series that starts at 1 each calendar
year: `INV-2026-0001`, `INV-2026-0002`.

Invoices that exist keep their number. A `number` that
your own code passes through the Local API is still stored, now without the white space around
it: `' PAD-1 '` is stored as `PAD-1`. REST, GraphQL and the admin panel can no longer set a
number, see "Other things that changed with it" below.

What you have to do:

1. **On Postgres and SQLite, create and run a migration.** The plugin adds a collection for the
   counters (`billing-sequences`, table `billing_sequences`), a date field `issuedAt` on
   invoices (column `issued_at`) and a hidden field `linkCounter` on payments (column
   `link_counter`, see
   [a payment is the payment of one invoice](#breaking-a-payment-is-the-payment-of-one-invoice)).
   Payload also adds a `billing_sequences_id` column to its
   `payload_locked_documents_rels` table, as for every collection.

   ```bash
   pnpm payload migrate:create invoice_numbers
   pnpm payload migrate
   ```

   In development, where Payload pushes the schema itself, there is nothing to run. On MongoDB
   there is no migration; Payload creates the collection and its unique index on `key` when it
   starts.

   **If your project has no migrations directory**, because Payload pushes the schema of
   your database and you never ran `migrate:create`, do not run these two commands, here or in
   the tax entry below. `migrate:create` would write your whole schema into a first migration,
   every table of your project and not only this upgrade. `pnpm payload migrate` then asks
   whether to go on although data will be lost, and without a terminal to answer on it ends
   with exit code 13 (Payload 3.96). Let Payload push the schema as it did for your earlier upgrades, and run
   the three data steps from a script: see
   [Without migrations](#without-migrations-the-three-steps-from-a-script).

   Then create and run the second migration, which trims invoice numbers that 0.16.0 stored
   with white space around them, before the new version serves requests: see "Repairing both
   kinds at once" under [tax rates on invoice lines](#breaking-tax-rates-on-invoice-lines-and-new-columns-in-the-schema).
   The same migration repairs invoice figures that 0.16.0 stored empty or unreadable, and
   links payments to the invoice that records them, see
   [a payment is the payment of one invoice](#breaking-a-payment-is-the-payment-of-one-invoice).
   On MongoDB, run the same three steps from a script (`pnpm payload run`) at the same point:
   `repairUnreadableInvoiceFigures.run(payload)`, `trimInvoiceNumbers.run(payload)` and
   `linkRecordedPayments.run(payload)`. The script is under
   [Without migrations](#without-migrations-the-three-steps-from-a-script).

   Of the three, only the trimmed numbers have to be in place before the new version serves
   requests. The other two steps are part of the upgrade as well, but nothing depends on
   when they run. They are in the same migration so that there is one thing to run.

   Without the migration the plugin's collections do not work on Postgres and SQLite. Creating
   an invoice fails with the database's error about the missing `billing_sequences` table, and
   every read of invoices fails on the missing columns, the list in the admin panel included.
   Reads of payments fail as well, on the missing `link_counter` column of the same
   migration, and reads of refunds fail on the missing `refunds_tax_breakdown` table of the
   tax migration below.

   On SQLite in development, the second start after the upgrade can fail once with
   `index payload_locked_documents_rels_order_idx already exists`. Payload 3.96.0 does this on
   SQLite after any collection is added, with or without this plugin. Start again; no data is
   lost.

2. **Decide whether the new numbers suit you.** To keep the old ones, set

   ```typescript
   billingPlugin({ invoiceNumbers: 'timestamp' })
   ```

   The migration of step 1 is needed either way: the collection is part of the schema whatever
   the option says.

3. **If you already issued invoices this year**, the series still starts at `INV-<year>-0001`.
   That cannot collide with the old generated numbers, which have a 13-digit timestamp where the
   year is. To continue your own count, set the first number:

   ```typescript
   invoiceNumbers: {
     // 357 invoices exist for 2026. Later years start at 1.
     startAt: ({ year }) => (year === 2026 ? 358 : 1),
   }
   ```

   If you passed numbers of the form `INV-2026-0042` yourself, the counter steps over those that
   exist: with `INV-2026-0001` to `INV-2026-1200` stored, the first invoice the plugin numbers is
   `INV-2026-1201`. Only with more than 10,000 of them in a row is a create refused, with a 409
   that says to send the request again; the series has moved past the numbers that request
   looked at by then, 10,001 or a few hundred more. Set `startAt` to the first free number to
   avoid that.

4. **Set the time zone of your bookkeeping**, `invoiceNumbers: { timeZone: 'Europe/Amsterdam' }`.
   The year of an invoice is read in UTC by default, so an invoice created in the first hour of
   1 January, Amsterdam time, would still join the old year's series.

Other things that changed with it:

- `issuedAt` is set on new invoices when they get their number. Existing invoices have none; use
  `createdAt` for those.

  An existing draft is dated when it leaves `draft`. An issued invoice
  that has a date cannot lose it while it stays issued (`issuedAt: null` is a 400). An update
  that sets it back to `draft` can empty the date in the same request; the invoice keeps its
  number and is dated again when it leaves `draft`.
- Code that parsed the timestamp out of a generated number no longer finds one. Read `issuedAt`
  or `createdAt`.
- On Postgres (and SQLite with `transactionOptions`) a create that fails gives its number back.
  On MongoDB, with or without a replica set, and on SQLite without `transactionOptions` it uses
  the number up: the series has a gap there. Numbers are unique on every database.
- On Postgres, invoices created at the same moment are stored one after another: each waits for
  the one before it to commit, hooks included. On MongoDB no create waits for another.
- `number` can no longer be set or changed through REST, GraphQL or the admin panel (400 on
  `number`), on a new invoice, a draft or an issued one. Your own code can still write any
  number with the Local API. With `invoiceNumbers: 'timestamp'` the field stays editable. In
  the admin panel the **Number** field is read-only when numbers come from a series.
- Through REST, GraphQL and the admin panel, `issuedAt` has to lie in the current calendar year
  (or in the last 24 hours) and at most 24 hours ahead. The Local API takes any date. With `invoiceNumbers: 'timestamp'`
  there is no such limit.
- An update of an invoice writes `number`, `issuedAt`, `status`, `paidAt` and `payment` only
  when it changes them, and an update of a payment does the same for `status`, `providerId`,
  `providerData`, `invoice` and `version`. A save that overlaps a payment can therefore no
  longer put back what it read before the payment. A `beforeChange` field hook of yours on one
  of these fields, placed after the plugin's, sees no value for an update that leaves the field
  as it is.
- An update that changes an invoice's status while another request has just changed it is
  refused with a 409 when it would take the invoice back (to `open` after a payment marked it
  `paid`). Read the invoice again and decide then
  ([Changes at the same moment](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#changes-at-the-same-moment)).
  On SQLite without `transactionOptions` and on MongoDB without a replica set, a new status is
  written by a statement of its own after the other fields of the update, together with a new
  `paidAt` and `payment`: an `afterChange` hook on a field of the invoice still gets the old
  status, `paidAt` and `payment` there, and when the status change is refused the other fields
  of that update have been stored. When a hook of yours throws before that statement, the
  invoice keeps its old status and gets no paid date; a payment that had succeeded settles it
  the next time the provider reports it (a webhook delivered again, `syncPaymentFromProvider`).
- A number is never replaced by a `DRAFT-` placeholder, and never removed: such an update is
  refused (409, or 400 for an empty number), also through the Local API. Code of yours that
  resets an invoice to a placeholder passes `context: { billingReleaseInvoiceNumber: true }`
  and sets `status: 'draft'` in the same update. Do that with `assign: 'finalize'` only: the
  number that was given up is a gap in the series, and with the default `assign: 'create'`
  the invoice keeps the placeholder as its number when it is opened again
  ([A number that was assigned stays](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#a-number-that-was-assigned-stays)).
- `versions: { drafts: true }` on the invoices collection is not supported; the plugin warns at
  start when it is on.
- On Postgres a create that has waited 30 seconds for its number is refused with a 503. So is
  a status change of an invoice that has waited 30 seconds for another transaction that holds
  that invoice's row.
- On SQLite the plugin warns at start when the adapter has no `busyTimeout`. A create that
  meets a backup or another reader of the file is then refused with a 503 and can be sent
  again.

  SQLite is supported with one server process that is the only program writing to the
  file. After any other program has written to it while the server runs (a second server
  process, `payload migrate` next to the running server, a tool that writes), Payload's SQLite
  adapter can answer writes that it never stores, with or without `busyTimeout`, and after a
  restart the series hands out the numbers of the lost invoices again. If you cannot rule
  such writers out, use Postgres or `invoiceNumbers: 'timestamp'`
  ([What each database guarantees](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#what-each-database-guarantees)).
- A copy made with Payload's duplicate used to get the original's number with ` - Copy` added,
  and its status, `paidAt` and `payment`. It is now a draft with a number of its own, also
  when the duplicate request sends a `status` in its body.

[Invoice numbers](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#invoice-numbers)
describes every option, numbering drafts on finalizing (`assign: 'finalize'`), and what each
database guarantees.

### Breaking: a paid invoice or a collected payment is not set back by an old form

In 0.16.0 and before, an admin who had an invoice open while its payment arrived, and saved the
form afterwards, set the invoice back to `open` and emptied `paidAt`: the form sent back the
status it had been opened with. The same happened to a payment's form, which set a `succeeded`
payment back to `pending`. The provider had been answered and did not report the payment again.

Two rules now hold for REST, GraphQL, the admin panel and the Local API with
`overrideAccess: false`:

- An update that sends another `updatedAt` than the stored one, older or later, is refused
  with a 409 ("changed after you opened it. Reload it and make your change again"), on
  invoices and payments. The admin panel sends `updatedAt` with every save, and holds the one
  the last save answered with.

  An admin who gets this message reloads the page and makes the
  change again. The comparison is for the same moment, to the millisecond, and does not depend
  on the servers' clocks.
- An invoice leaves `paid`, and a payment leaves `succeeded`, `partially_refunded` or
  `refunded`, only by an update that sends the document's current `updatedAt`. Without it the
  update is refused with a 400. The same holds for emptying `paidAt` or `payment` of an
  invoice, and `invoice` of such a payment.

Two more rules hold for a payment that is `succeeded`, `partially_refunded` or `refunded`,
for the same callers, and the current `updatedAt` does not lift them:

- Its `invoice` and its `amount` cannot be changed (400). 0.16.0 accepted both. Sending back
  the values the payment has is no change, so a form that sends every field saves as before.
- A `refunded` or `partially_refunded` payment cannot be set back to `succeeded` when one of
  its refunds went through (a refund with status `succeeded`), for all of its amount or a part
  (400). That change of status would mark its invoice paid again with money that went back.

A payment marks its invoice paid when it is created as `succeeded`, when its status changes
to `succeeded`, and when the plugin stores a provider's report of it, as before. Saving a payment that already is `succeeded`
never does, also when the save sends `status: 'succeeded'`, which the admin panel's form
always does: an invoice you reopened stays open while you edit its payment. It is paid again
when the provider reports the payment again
([When a payment marks its invoice paid](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#when-a-payment-marks-its-invoice-paid)).

What to change:

- **Reopening a paid invoice in the admin panel** works as before on a page that is up to date:
  change the status and save.
- **A client of your own that sets a paid invoice back** (`PATCH { status: 'open' }`) has to
  read the invoice first and send its `updatedAt` along:
  `PATCH { status: 'open', updatedAt: '<as read>' }`. The same for a payment.
- **A bulk update** (`PATCH /api/invoices?where=...`) that sets a status no longer takes paid
  invoices out of `paid`: it sends no `updatedAt`, or one that matches at most the invoice it
  was read from. Do it per invoice, or in your own code.
- **Your own code through the Local API** is not affected: `payload.update` overrides access by
  default. If you call it with `overrideAccess: false`, pass
  `context: { billingAllowStatusBack: true }` for the update that may set the status back, or
  that changes the `invoice` or `amount` of a collected payment.
- **A client or an admin that moves a collected payment to another invoice, or corrects its
  amount,** gets a 400 now. Do it from your own code. To move a payment, see
  [a payment is the payment of one invoice](#breaking-a-payment-is-the-payment-of-one-invoice)
  below: moving the payment marks no invoice paid.
- **Code that sends `status: 'succeeded'` a second time to have the invoice marked paid**
  (after a hook of yours failed the first time, on SQLite or MongoDB without a replica set)
  no longer has that effect. Call `syncPaymentFromProvider`, or set the invoice to `paid`
  with its `payment` yourself.
- **A client that sends `updatedAt` it did not read** (a fixed value, the present time, one
  from a cache, one cut down to whole seconds) gets the 409 unless that value happens to be the
  stored one. Leave the field out or send the one you read. A client that saves twice sends
  the `updatedAt` of the first save's answer with the second.
- **A hook of yours that updates the invoice or payment it was called for** needs no change:
  the save answers with the document as it is stored after your hook's write.
- **A document without a readable `updatedAt`** (a MongoDB document whose field was removed by
  hand) is never refused with the 409 and can be saved; it gets an `updatedAt` with that save.
  It cannot leave `paid` through the API before that.

To find invoices this has happened to under 0.16.0 on SQLite and Postgres, look for invoices
that are not `paid` and have no paid date while a `succeeded` payment of the same amount
points at them:

```sql
SELECT i.id, i.number, i.status, i.updated_at, p.id AS payment
FROM invoices i JOIN payments p ON p.invoice_id = i.id
WHERE p.status = 'succeeded' AND i.status <> 'paid' AND i.paid_at IS NULL AND p.amount = i.amount;
```

`paid_at IS NULL` tells a lost invoice from one that an admin reopened on purpose: the old
form emptied the date, a reopening from an up-to-date page keeps it. The statement does not
find an invoice whose payment's form was saved as well (that payment says `pending`), nor one
whose payment was refunded since (`refunded` or `partially_refunded`).

On MongoDB the old form
left `paidAt` on the invoice, so there a lost invoice and a reopened one look the same: look
for invoices that are not `paid` with a `succeeded` payment of the same amount. Look also for
payments that your provider's dashboard shows as paid while the site says `pending`.
[A form saved after the payment](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#a-form-saved-after-the-payment)
has the details.

### Breaking: an API caller links only payments and invoices they can read

Creating an invoice with a `payment` writes the invoice into that payment. In 0.16.0 that
worked for any payment id, so a user who was allowed to create invoices, and not to read or
update a payment, could still point that payment at their own invoice; the invoice the
payment was collected for was then never marked paid.

For a caller of the API (REST, GraphQL, the admin panel, the Local API with
`overrideAccess: false`), `invoice.payment` and `payment.invoice` now refuse, with HTTP 400 at
the field, on create and on update, a document the caller cannot read by your `read` access
for its collection, or that does not exist.

What to change:

- **A client that creates a payment for an invoice** needs `read` access to that invoice, and
  one that creates an invoice with a `payment` needs `read` access to that payment.
- Your own code (the Local API with default access) is not asked what it can read.
  `context: { billingAllowStatusBack: true }` lifts the rule for one call with
  `overrideAccess: false`.

The rule cannot tell whose payment it is when the payment has no invoice yet, because a
payment has no customer field. If customers sign in to the admin collection, the default
access lets each of them read every payment; set `access` as the
[README](https://github.com/xtr-dev/payload-billing#set-access-who-may-read-and-write)
shows.

### Breaking: a payment is the payment of one invoice

`invoice.payment` is the payment an invoice records as the one that paid it, and
`payment.invoice` is the invoice a payment was made for. In 0.16.0 nothing kept the two in
step on an update. Marking an invoice paid by hand with a payment (`PATCH { status: 'paid',
payment }`) left the payment pointing where it did, so a second invoice could be marked paid
with the same payment, and one collected payment stood on two paid invoices.

Now an invoice records only a payment that points at that invoice, for every caller: REST,
GraphQL, the admin panel and your own code through the Local API.
[One payment, one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#one-payment-one-invoice)
has the details. What you see of it:

- **Giving an invoice a `payment` writes the invoice into that payment**, on an update as
  well as on a create, through the payment's own update (your hooks on payments run, and its
  `updatedAt` moves). A payment that already points at the invoice is not updated: no hook
  runs and its `updatedAt` stays. A payment that another invoice records is refused with a
  400.
- **For a caller of the API, a payment that points at another invoice** is refused as
  `invoice.payment` also when that invoice does not record it: empty `invoice` on the payment
  first. Your own code, and a call with `context: { billingAllowStatusBack: true }`, takes
  such a payment over without that step.
- **A payment's `invoice` cannot be emptied or changed while an invoice records the payment**
  (400), also not with the current `updatedAt` and also not from your own code. 0.16.0
  accepted it and left the invoice paid by a payment that pointed elsewhere. Empty `payment`
  on the invoice first. That keeps the invoice's status: it stays `paid`, without a recorded
  payment, as an invoice marked paid by hand is.
- **Two requests that link one payment at the same moment**: one succeeds, the other gets a
  409 (or a 503 on a MongoDB replica set). That includes your own code taking a payment over
  from an invoice at the moment that invoice starts to record it: your code is refused (400
  or 409), or the invoice's update is refused (400, or 409 with its payment taken off it
  again). The table under
  [One payment, one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#one-payment-one-invoice)
  lists which answer belongs to which case.
- **Payments have a new hidden field, `linkCounter`**, which is what the database decides
  those cases by. The plugin's own statements add to it; a value for it in a document that is
  created or saved is ignored.

  It is a new column on Postgres and SQLite (`link_counter` of
  `payments`). The first migration you create for this version adds it: `invoice_numbers` when
  you follow the steps above, since `migrate:create` writes every pending change of the schema
  into one migration. It shows in your generated types as `linkCounter?: number | null`. Payments from
  before the upgrade have no value there, which counts as 0; nothing has to be filled in.
- **A new invoice whose payment cannot be linked is not stored**, whatever the reason: the
  payment went to another invoice at the same moment, or the payment's update failed (a hook
  of yours on payments that throws). 0.16.0 logged the failed update and stored the invoice.
  On a database without transactions the plugin removes the stored invoice again; the number
  it drew stays used.
- **An update of many invoices with one `payment`** (the admin panel's "edit many", a `where`
  update) gives the payment to one of the invoices and answers the others with an error.
- **An update that stored an invoice with a new payment can be undone and answered 503.**
  That happens when the request lost its database transaction between the payment's write
  and the invoice's: a hook of yours whose Local API call with `req` failed, or MongoDB
  ending the transaction of an update of many invoices. The plugin takes the payment off the
  invoice again, sets back a status the same update changed, and answers 503. 0.16.0 stored
  the invoice. See "A request that stops halfway" under
  [One payment, one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#one-payment-one-invoice).

What to change:

- **Code or an admin that moves a payment from one invoice to another** does it in this
  order: empty `payment` on the first invoice, then set the second invoice's `payment` (with
  `status: 'paid'` when it paid it). From your own code the second step also points the
  payment at the second invoice. Over the API, empty `invoice` on the payment in between.
- **Code that empties `payment.invoice` to stop a provider's report from marking a reopened
  invoice paid again** empties `payment` on the invoice first.
- **Code that reads a payment after linking an invoice to it** finds a later `updatedAt` on
  the payment when the link pointed the payment at another invoice than before. A client
  that saves the payment afterwards sends the `updatedAt` it reads then.

**Documents from before the upgrade.** An invoice that 0.16.0 marked paid by an update with
a payment records a payment that does not point back at it, and two invoices may record the
same payment. Nothing fails because of them.

The plugin adds no unique index for this rule,
so there is no schema change and no start that such data could stop. Both documents can be
read and saved, and a further invoice that names such a payment is refused, because the
plugin also asks the invoices whether one of them records it. To find them on SQLite or
Postgres:

```sql
SELECT i.id AS invoice, i.number, p.id AS payment, p.invoice_id AS payment_points_at
FROM invoices i JOIN payments p ON p.id = i.payment_id
WHERE p.invoice_id IS NULL OR p.invoice_id <> i.id
ORDER BY p.id;
```

The upgrade step `linkRecordedPayments` writes the missing link where it is beyond doubt: one
invoice records the payment and the payment points nowhere. It writes only `payment.invoice`,
straight to the database: no hook runs and `updatedAt` stays. A payment that two invoices
record, or that points at another invoice than the one that records it, is logged as a
warning that names the documents and left as it is, because which invoice the money belongs
to is yours to say: empty `payment` on the invoice it did not pay and run the step again.

`check` counts such invoices until then, and the plugin warns at every start while it finds
any. The repair migration under "Repairing both kinds at once" in
[tax rates on invoice lines](#breaking-tax-rates-on-invoice-lines-and-new-columns-in-the-schema)
runs it on Postgres and SQLite. On MongoDB, call `linkRecordedPayments.run(payload)` from a
script (`pnpm payload run`). The step may run while 0.16.0 instances are still up; run it
again when they are gone.

The step is part of the upgrade, but it does not have to run before the new version serves
requests. Until it has run, the payments it would link are kept with their invoice by the
plugin's look at the invoices, which two requests at the very same moment can both pass; with
the link written, the database decides between them.

### Breaking: an API caller cannot mark a refund as paid out

A refund with status `succeeded` marks its payment `refunded` or `partially_refunded`. In
0.16.0 anyone with `create` or `update` access to refunds could store that status over REST,
GraphQL or the admin panel, without any refund at the provider.

For a caller of the API (also the Local API with `overrideAccess: false`):

- a refund cannot be created as `succeeded` or set to `succeeded` (HTTP 400), also not a
  `manual` refund or one with a `providerId`. A save that sends back the `succeeded` status a
  refund already has is no change and is stored;
- a refund that is `succeeded` cannot get another status (400);
- the `payment` of a refund cannot be changed after it is created (400).

What to change:

- **Staff who record a refund made by hand (bank transfer, cash) in the admin panel** can
  still create it with **Manual** ticked, as `pending`, once your `access` lets them create
  refunds (see the first entry of this version). Setting it to `succeeded` is for your
  own code: `payload.update({ collection: 'refunds', id, data: { status: 'succeeded' } })`
  from an endpoint or a job of yours, or with `context: { billingAllowStatusBack: true }`
  when that code calls with `overrideAccess: false`. To keep it in the admin panel for some
  staff, see [Refund from the admin panel or REST](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md#refund-from-the-admin-panel-or-rest).
- **A client that records a refund made in the provider's dashboard** sends the `providerId`
  without a status. The refund becomes `succeeded` when the provider reports it.
- `refundPayment`, `processRefund`, the sweeps, the refund jobs and the webhooks are not
  affected.

### Breaking: tax rates on invoice lines, and new columns in the schema

Invoice lines can carry a tax rate, and the plugin calculates the tax of an invoice whose lines
have one. See [Tax](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#tax).
An invoice without rates behaves as before: you pass `taxAmount`, and
`amount = subtotal − discountAmount + taxAmount`.

What you have to do:

1. **On Postgres and SQLite, create and run a migration.** A project without a migrations
   directory skips this step and lets Payload push the schema, see the invoice numbers above.
   One migration covers this entry and the invoice numbers above: `migrate:create` writes every schema change of the installed
   version into the file it creates. If you created `invoice_numbers` above with this version,
   skip this step.

   A second `migrate:create` finds nothing to add, asks whether to create a
   blank migration, and without a terminal to answer on creates no file; the
   `pnpm payload migrate` after it has nothing to run.

   ```bash
   pnpm payload migrate:create invoice_tax
   pnpm payload migrate
   ```

   What it adds:

   | Table | New |
   |---|---|
   | `invoices_items` | columns `tax_category`, `tax_rate`, `tax_label`, `tax_reason` |
   | `invoices` | columns `prices_include_tax`, `tax_overridden`, `customer_notes` |
   | `invoices_tax_breakdown` | new table, the rows of `taxBreakdown` |
   | `refunds` | column `tax_amount` |
   | `payments` | column `link_counter`, see [a payment is the payment of one invoice](#breaking-a-payment-is-the-payment-of-one-invoice) |
   | `refunds_tax_breakdown` | new table |

   No existing column changes: the migration only adds tables and columns, and `tax_amount` of
   `invoices` keeps its default of 0. The new `link_counter` of `payments` is empty for the
   payments that exist, which the plugin reads as 0. On MongoDB there is nothing to run.

   These steps, together with the ones for the invoice numbers above, were run on a database
   that 0.16.0 had created and filled: SQLite and Postgres with `payload migrate:create` and
   `payload migrate`, SQLite once more with the schema push of development mode, and MongoDB
   without any step.

2. **Check that the figures you send are whole numbers.** If you keep passing `taxAmount` and
   set no rates, your invoices are stored with the same `subtotal`, `taxAmount` and `amount` as
   before, with the exceptions listed under "Stricter figures" below: fractions, text and
   negative tax amounts were stored by 0.16.0 and are refused now.

What existing invoices look like afterwards: their lines have no rate, `taxBreakdown` is empty,
`pricesIncludeTax` and `taxOverridden` are `false`, and `taxAmount` is the figure you stored.
The migration recalculates nothing, and saving such an invoice again keeps its `taxAmount` and
`amount`. `customerNotes`, a new text field for the customer that the invoice PDF prints, is
empty. Existing refunds have no `taxAmount`. (On MongoDB the two flags are missing from
existing documents until the invoice is saved again, which reads the same as `false`.)

What changed in behaviour, for an invoice without rates. Each line was measured by sending the
same requests to 0.16.0 and to this version on SQLite, Postgres and MongoDB, with Payload 3.96.0:

| Request | 0.16.0 | Now |
|---|---|---|
| Create with `taxAmount: null` | Stored `taxAmount: null` | Stored `taxAmount: 0`. `amount` is the same |
| Update with `taxAmount: null` | Stored `taxAmount: null`, `amount` without tax | Stored `taxAmount: 0`, `amount` without tax |
| Any update of an invoice stored with `taxAmount: null` | Stays `null` | Becomes `0`. `amount` is the same |
| `taxAmount` or `discountAmount` that is text which is no number (`'abc'`), or `NaN` through the Local API | On SQLite and Postgres: 201 or 200, and "not a number" (`NaN`) was stored in the column. REST showed the field as `null`, and the figure counted as 0 in `amount`. 500 on MongoDB | 400 on the field. For invoices that were stored this way, see "Invoices with a figure that is not a number" below |
| Text that starts with a number in a figure, a `quantity` or a `taxRate`: `'1,000'`, `'12,5'`, `'12abc'`, `' 12 '`, `'1e3'`, `'0x10'`. Also in the `amount` of a payment or refund | Stored as the number the text starts with: 1, 12, 12, 12, 1000, 0. In a calculated field (`subtotal`, `amount`, `totalAmount`, `taxBreakdown`) any text was ignored | 400 on the field. Text is taken for a number only when all of it is one: digits, with an optional minus sign in front and an optional decimal part (`'12'`, `'9.975'`) |
| `items` that is a number (`items: 5`) | Stored an invoice without lines and without `subtotal` and `amount`; on an update the lines were deleted and the totals kept (SQLite, Postgres). 500 on MongoDB | 400 on `items` |
| A line whose row `id` another invoice's line has, or two lines with one `id` | SQLite: 500, and an updated invoice was left without lines. Postgres: 400. MongoDB: stored | 400 on `items.<n>.id` on SQLite and Postgres, nothing changed. MongoDB: one `id` on two lines of a request is refused with 400; an `id` of another invoice's line is stored as before, which is harmless there |
| A line with a `taxRate` or `taxCategory` key | The key was dropped: the field did not exist | The line is taxed at that rate, see "Other changes" |
| `amount: 'abc'` on a payment or a refund | 400, Payload's `ValidationError` | 400, an `APIError` from the plugin (`amount must be a number. The text "abc" is not taken for one: ...`). The field is in `data.errors[].path` as before |
| A fraction in `quantity`, `unitAmount`, `discountAmount` or `taxAmount` | Stored, with fractional totals | 400 on the field |
| A negative `taxAmount` | Stored, subtracted from `amount` | 400 on `taxAmount` |
| A `quantity` below 1, a negative `unitAmount` or `discountAmount` | 400, Payload's `ValidationError` ("The following field is invalid: Discount Amount") | 400, an `APIError` from the plugin ("discountAmount must be a whole number from 0 to 9007199254740991"). The field is in `data.errors[].path` as before |
| An amount of 2^53 or more | Stored. SQLite then answered every list of invoices with 500 | 400 on the field |
| An update that changes `currency` | Stored as sent, also `'XXQ'` or a number | 400 unless it is an ISO 4217 code in any capitalisation. A valid code is stored as sent, as before |

**Stricter figures.** Every figure of an invoice, a payment's `amount` and a refund's `amount`
must be a whole number of at most 9,007,199,254,740,991; `taxAmount` and the tax fields of a
refund may not be negative. See
[Amounts](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#amounts). What to
do:

- Round amounts in your own code before you send them (`Math.round(price * 100)`), and send
  numbers, not text. A calculation that can yield `NaN` now fails the request with status 400
  where it used to store the invoice with "not a number" as that figure.
- If a form or an import sends amounts as text, check its format. `'1,000'` and `'12,50'` were
  stored as 1 and 12 and are refused now; convert them to numbers yourself.
- If you used a negative `taxAmount` to lower a total, use `discountAmount`.
- If you catch Payload's `ValidationError` for `quantity`, `unitAmount` or `discountAmount`, or
  for the `amount` of a payment or refund, or match on its text, use the status and
  `data.errors[].path` instead: the error is the plugin's `APIError` now, raised before
  Payload's own validation runs.
- Invoices that 0.16.0 stored with a fraction or a negative tax amount are not touched. They can
  be read and have their status changed, and a payment that succeeds marks them paid.

  The first
  update that changes a figure of a line, the discount or the tax is refused until the old
  figure is corrected in the same request. Two things do not work for them, in 0.16.0 and now:
  a payment needs a whole `amount`, so no payment can be created for an invoice whose `amount`
  has a fraction, and Payload's duplicate of such an invoice is refused with 400, because the
  copy is a new invoice. To find them on Postgres or SQLite:

  ```sql
  SELECT id, number FROM invoices
  WHERE tax_amount < 0 OR tax_amount <> round(tax_amount)
     OR discount_amount <> round(discount_amount) OR amount <> round(amount)
     OR id IN (SELECT _parent_id FROM invoices_items
               WHERE quantity <> round(quantity) OR unit_amount <> round(unit_amount));
  ```

  This statement does not list the invoices of the next section on Postgres, where a comparison
  with "not a number" is never true.

**Invoices with a figure that is not a number.** On SQLite and Postgres, 0.16.0 answered a
`taxAmount` or `discountAmount` of `'abc'` (or `NaN` through the Local API) with success and
stored "not a number" in the column: the numeric value `NaN` on Postgres, the text `NaN` on
SQLite. It left that figure out of `amount`, so the stored `amount` is the one of an invoice
with 0 there. REST shows the field as `null`; the Local API returns `NaN`. MongoDB refused
these requests.

What this version does with such an invoice:

- The figure counts as 0, as it did in 0.16.0's `amount`. The invoice can be read, edited, have
  its status changed, and a payment that succeeds marks it paid.
- The first update of the invoice, whatever it changes, stores 0 in place of the unreadable
  figure. `amount` stays the same unless that update changes a figure.
- In the database the value stays `NaN` until the invoice is updated. A `SUM` over the column
  gives `NaN` on Postgres.

To find them:

```sql
SELECT id, number FROM invoices WHERE tax_amount = 'NaN' OR discount_amount = 'NaN';
```

**Invoices with an empty `taxAmount`.** 0.16.0 stored `null` when a create or update sent
`taxAmount: null`, on SQLite, Postgres and MongoDB, and counted it as 0 in `amount`. This
version stores a number there on every create and update, so only invoices from before the
upgrade have it. Such an invoice works as before, and its first update stores 0. With
[`invoices.lockTotals`](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#locking-issued-invoices)
an empty figure and 0 are the same figure: an update of an issued invoice that leaves its
figures alone (a note, `status: 'paid'`) is accepted whether its `taxAmount` is still empty or
not, and so is a save that sends an unreadable `discountAmount` back as REST shows it, as
`null`. To find them:

```sql
SELECT id, number FROM invoices WHERE tax_amount IS NULL;
```

An empty `discountAmount` is not a leftover. It is stored today as well when a request sends
`discountAmount: null`, and means no discount.

**Invoices whose number has white space around it.** 0.16.0 stored a number exactly as it
was sent, so a number that was typed or pasted with a space, or imported from a file with its
line ending, is stored that way (`"INV-2026-0007 "`). This version trims a number when it is
written. Such an invoice works as before: it can be read, saved, paid and voided, and a save
that sends the number without the white space stores it trimmed.

The new series does not hand
its number out again: it compares numbers without the white space around them, with or
without the step below (see
[Invoice numbers](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#invoice-numbers)
for how soon it sees a padded number that a 0.16.0 instance stores during the deploy). White
space is what JavaScript's `trim()` removes: the space, the tab and the line endings, and
also the no-break space, the byte order mark and the other Unicode spaces that a paste or an
import leaves on a number. The counter, the step below and the start-up warning all use that
one list. To find them on SQLite or
Postgres (plain spaces only; the step below finds all of them):

```sql
SELECT id, number FROM invoices WHERE number <> trim(number);
```

The upgrade step `trimInvoiceNumbers` stores these numbers without the white space (all that
`trim()` removes), on SQLite, Postgres and MongoDB. It writes only
`number`, one invoice at a time, straight to the database: no hook runs, `updatedAt` stays,
and stored versions of invoices are not touched. A number that another invoice already has in
its trimmed form is not written, because two invoices would share a number then: the step
logs a warning that names both invoices, leaves the number as it is, and `check` keeps
counting it until you have given one of the two another number (from your own code:
`payload.update({ collection: 'invoices', id, data: { number } })`).

`run` returns how many
numbers it changed. Run the step as part of the upgrade, before the new version serves
requests: the migration below does, after the figures. Until it has run, the invoice shows and
prints the number with its white space, a search for the number does not find it, and the
unique index does not see that `"INV-2026-0007 "` and `INV-2026-0007` are one number, so your
own code could store the second next to the first. The plugin warns at every start while such
numbers exist.

**Repairing both kinds at once.** The upgrade step `repairUnreadableInvoiceFigures` writes 0
into every `taxAmount` and `discountAmount` that is not a number and into every empty
`taxAmount`, and changes nothing else: no total moves, no hook runs, `updatedAt` stays. The
plugin counts these figures as 0 anyway; what the step changes is what
your own SQL and reports read from the columns, and the PDF of an invoice with an unreadable
figure, which is refused until the figure is 0. When Payload starts and such invoices exist,
the plugin logs one warning that names the step and the number of invoices; it never runs the
step by itself.

To run the steps as a migration, which is part of the upgrade on Postgres and SQLite, create an empty migration file with
`pnpm payload migrate:create repair_invoice_figures --force-accept-warning` and replace its
content with the code below. Without `--force-accept-warning` Payload asks "No schema changes
detected. Would you like to create a blank migration file?", and without a terminal to answer
on, as in CI, the command creates no file. It ends with exit code 13 on Payload 3.96 and with
exit code 0 on Payload 3.37, where a CI step therefore passes without a file.

```typescript
import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-postgres' // or '@payloadcms/db-sqlite'

import { linkRecordedPayments, repairUnreadableInvoiceFigures, trimInvoiceNumbers } from '@xtr-dev/payload-billing'

export async function up({ payload }: MigrateUpArgs): Promise<void> {
  const repaired = await repairUnreadableInvoiceFigures.run(payload)
  payload.logger.info(`Repaired ${repaired} invoice(s) with an empty or unreadable figure`)
  const trimmed = await trimInvoiceNumbers.run(payload)
  payload.logger.info(`Trimmed the number of ${trimmed} invoice(s)`)
  const linked = await linkRecordedPayments.run(payload)
  payload.logger.info(`Linked ${linked} payment(s) to the invoice that records them`)
}

export async function down(_args: MigrateDownArgs): Promise<void> {
  // The replaced values carried no information, so there is nothing to put back.
}
```

The third step, `linkRecordedPayments`, writes an invoice into the payment it records where
0.16.0 left that link out, see
[a payment is the payment of one invoice](#breaking-a-payment-is-the-payment-of-one-invoice).

Then run `pnpm payload migrate`. It logs how many invoices were repaired, how many numbers
were trimmed and how many payments were linked, and records the migration as done, so the next `pnpm payload migrate` has
nothing to run. The steps write outside the migration's transaction: if the migration fails
for another reason after a step has run, what it repaired stays repaired, and the next run of
the migration repairs 0.
`pnpm test:upgrade` in the plugin's repository runs exactly this, the command and the file
above, on a database that 0.16.0 filled, on SQLite and on Postgres.

#### Without migrations: the three steps from a script

For a project on Postgres or SQLite that has no migrations directory, and for MongoDB. Do not
create a migration for this. Save the script below as `scripts/billing-upgrade.ts`:

```typescript
import config from '@payload-config'
import { linkRecordedPayments, repairUnreadableInvoiceFigures, trimInvoiceNumbers } from '@xtr-dev/payload-billing'
import { getPayload } from 'payload'

const payload = await getPayload({ config })
const repaired = await repairUnreadableInvoiceFigures.run(payload)
payload.logger.info(`Repaired ${repaired} invoice(s) with an empty or unreadable figure`)
const trimmed = await trimInvoiceNumbers.run(payload)
payload.logger.info(`Trimmed the number of ${trimmed} invoice(s)`)
const linked = await linkRecordedPayments.run(payload)
payload.logger.info(`Linked ${linked} payment(s) to the invoice that records them`)
await payload.db.destroy?.()
process.exit(0)
```

Run it once after you installed the new version, with the server stopped:

```bash
pnpm payload run scripts/billing-upgrade.ts
```

Outside production Payload pushes the schema when the script starts it, as it does when your
server starts, so the new tables and columns are there before the steps run. If your database
gets its schema another way, bring the schema up to date first.

The script logs the three counts and ends with exit code 0. A second run logs 0 three times.
Until it has run, the plugin warns at every start, once for each step that still has work.

On SQLite the start after the one that pushed the new tables can fail once with
`index payload_locked_documents_rels_order_idx already exists`, as described under the invoice
numbers above. That goes for the script too. Run it again; no data is lost.

If you cannot run a script against the database, call the same three `run` functions from the
`onInit` of your Payload config. They change nothing once the data is repaired, so they can
stay there for the release that upgrades.

We ran both on SQLite, on a database that 0.16.0 had created by schema push and filled, in a
project without a migrations directory: the script repaired 5 invoices, trimmed 3 numbers and
linked 1 payment, and the next run found nothing to do.

From a script you can also ask first: `await repairUnreadableInvoiceFigures.check(payload)`
returns how many invoices still need it, `await repairUnreadableInvoiceFigures.run(payload)` how
many it changed. Running it twice is harmless; the second run returns 0. It may run while
instances of 0.16.0 are still up, but those can store new such figures, so run it once more
when they are gone. If you know the figure that was meant, send it in an update of the invoice
instead (`taxAmount: 2100`); that is an ordinary update and recalculates `amount`.

An invoice that 0.16.0 stored without lines (`items: 5`) has no `subtotal` and `amount`. It can be
read; an update has to give it at least one line.

Other changes:

- **The totals are calculated again on every update**, whatever it sends. With Payload 3.96.0
  that is what 0.16.0 did too, because Payload completes an update from the stored invoice
  before the plugin's hook runs: an update that sent only `discountAmount` or `taxAmount`
  already moved `amount`. Whether an older Payload in the supported range left `amount` alone
  for such an update was not checked. If you correct `amount` yourself after an update, remove
  that code.
- **An invoice created without `taxAmount` and without rates is stored with `taxAmount: 0`**, as
  before, and the field keeps its default of 0 in the schema. The plugin sets the 0 itself, in
  its `beforeValidate` hook: a `beforeValidate` hook of your own that runs before the plugin's
  sees `null` where it saw `0`.
- **A `taxRate` or `taxCategory` that your code already sent on a line is used now.** 0.16.0 had
  no such fields and dropped the keys. If a line carries `taxRate: 21` from your own data model,
  the invoice now gets 21% tax on that line on top of what you calculated yourself. Remove the
  key, or stop passing your own `taxAmount`.
- **If you add rates to the lines of an invoice and also pass `taxAmount`**, your figure wins and
  the invoice has no breakdown. Leave `taxAmount` out to let the plugin calculate.

  One figure
  is not taken as yours on a new invoice: `taxAmount: 0`, which the admin panel's create form
  sends for every invoice. With rates on the lines the tax is then calculated. Send
  `taxOverridden: true` with it to store a tax of 0, see
  [Your own tax amount](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoices.md#your-own-tax-amount). When you add
  rates to an existing invoice without sending `taxAmount`, the plugin calculates the tax and
  your earlier figure is replaced.
- **New refunds get `taxAmount`**, and `taxBreakdown` when the refunded invoice has rates. The
  refunds of a payment together return exactly the tax the payment paid. A refund recorded
  before the upgrade has no `taxAmount`; later refunds of the same payment count it as if it
  had taken its proportional part. See
  [The tax in a refund](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md#the-tax-in-a-refund).
- **The `amount` of a refund cannot be changed after the refund is created.** An update with
  another amount is refused with status 400. Cancel the refund or record a second one.
- **Refunds of one payment that are created at the same moment are stored one after another**
  when the payment has an invoice, so that each split counts the refunds before it. On Postgres
  the second waits for the first to commit.

  On MongoDB as a replica set the second is ended by
  the database: `refundPayment` and the plugin's own recording of provider refunds try again by
  themselves, a `payload.create` or REST request of your own gets status 503 and can be sent
  again, and the payment's `updatedAt` moves when a refund of it is created. Postgres with
  `transactionOptions: { isolationLevel: 'repeatable read' }` or `'serializable'` behaves like
  the replica set, apart from `updatedAt`, which stays. See
  [The tax in a refund](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md#the-tax-in-a-refund).
- **`calculateInvoiceTotals` and `calculateRefundTax` are new exports**; nothing to change.

### Breaking: `MollieProviderConfig` is exported from `/mollie` only

The main entry no longer exports the type `MollieProviderConfig`. Change the import:

```typescript
// before
import type { MollieProviderConfig } from '@xtr-dev/payload-billing'
// after
import type { MollieProviderConfig } from '@xtr-dev/payload-billing/mollie'
```

To find it, search your project for `MollieProviderConfig`, or run `tsc`: an import that was
not changed fails with
`Module '"@xtr-dev/payload-billing"' has no exported member 'MollieProviderConfig'`.
`mollieProvider` was already imported from `/mollie` and does not change.

The type is defined by `@mollie/api-client`, an optional peer dependency. With it gone, the main
entry's type declarations import no optional package, so a project without the Mollie client
that type-checks with `skipLibCheck: false` no longer gets `Cannot find module
'@mollie/api-client'` from the plugin.

### New: invoice PDFs, with `pdfmake` as an optional peer dependency

Nothing changes until you set the new `invoicePdf` option. The one schema change that belongs
to it, the `customer_notes` column of `invoices`, is in the migration of the tax entry above.

To use it, add `pdfmake` (0.3.14 or newer) to your project and set the option, written with
`defineInvoicePdf` from the new entry point `@xtr-dev/payload-billing/pdf`. That adds
`GET /api/invoices/:id/pdf`, which answers whoever may read the invoice under the collection's
`read` access, so check that access first. See
[Invoice PDFs](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md).

Invoices that 0.16.0 stored, and what their PDF does:

| Stored invoice | Its PDF |
|---|---|
| `taxAmount: null`, which 0.16.0 stored for a create or update with `taxAmount: null` | Rendered, as an invoice without tax: no tax row, and the total is the stored `amount`. The first update of the invoice stores `0`, see the table under "Stricter figures" above |
| A fraction in `subtotal`, `taxAmount`, `discountAmount`, `amount`, a line's `unitAmount` or `totalAmount` | 422, `"subtotal" is 100.2, which is not a whole number of the currency's smallest unit`. Rounded one by one such figures do not add up on paper (`€1.00 + €0.00 = €1.01`), and the plugin does not choose which one to change. Correct the invoice and its PDF is rendered; the query above finds these invoices |
| A fractional `quantity` with whole amounts | Rendered, with the quantity as stored, up to four decimals |
| `amount` or `subtotal` empty (`null`) | 422, `"amount" is empty (null) in the stored invoice` |
| `taxAmount` or `discountAmount` that is not a number (`NaN`), see "Invoices with a figure that is not a number" above | 422, `"taxAmount" is NaN (not a number), and the PDF needs a number there`, until the first update of the invoice or the upgrade step `repairUnreadableInvoiceFigures` has stored 0 there |
| A negative `taxAmount` | Rendered as stored |

A field that the requesting user may not read is reported differently from an empty one, as
`"taxAmount" is missing`, so that the two can be told apart in your logs.

Three things to know before customers use the endpoint:

- The default font has Latin, Greek and Cyrillic letters. A character it lacks, such as a
  Japanese tax label or an emoji in a description, is printed as `�`, and a currency sign it
  lacks as the currency code (`THB 1,234.56`). Add a font for such a script with the `font` and
  `fonts` options, see
  [Fonts](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md#fonts).
- One process renders one PDF at a time. One user's requests hold at most two of the queue's
  21 places, and are answered 503 with `Retry-After` beyond that. A server that fetches PDFs
  for many people with a single API key needs a higher `queue.perRequester`, see
  [Many requests at once](https://github.com/xtr-dev/payload-billing/blob/main/docs/invoice-pdf.md#many-requests-at-once).
- A `beforeRender` hook runs a second time for an invoice that does not fit the page at the
  first layout, with `options.compact` set. A hook that counts or sends something should not
  do that per run.

Everything for PDFs is exported from `@xtr-dev/payload-billing/pdf`, and only that entry point's
types use pdfmake's. Install `@types/pdfmake` as a dev dependency when you import it. A project
that does not use the PDFs needs neither package, also with `skipLibCheck: false`.

### Going back to 0.16.0

Installing 0.16.0 again on a database that has the migrations of this version works on SQLite
and Postgres without undoing them: 0.16.0 ignores the new tables and columns. Measured after
this version had created invoices: 0.16.0 listed and read the invoices, payments and refunds,
created an invoice (with a timestamp number again), updated notes, created a payment and
refunded it. Not measured: what 0.16.0 does when it saves an invoice that this version stored
with tax rates (it knows no rates and calculates `amount` from the stored `taxAmount`), and
going back on MongoDB.

`pnpm payload migrate:down` is not needed for that. On SQLite it ran and left the data equal
to the dump from before the upgrade. On Postgres the `down` that Payload generates for the
`invoice_numbers` migration fails (`constraint
payload_locked_documents_rels_billing_sequences_fk does not exist`: it drops the table with
`CASCADE` and then the constraint that went with it); the transaction is rolled back and
schema and data stay as they were. Payload generates the same `down` for any added
collection, without this plugin too.

## To 0.16.0

### Breaking: `@mollie/api-client` 3 is no longer supported

The peer range for `@mollie/api-client` was `^3.7.0 || ^4.0.0` and is now `^4.0.0`. This affects
you only if you use `mollieProvider` and your project has `@mollie/api-client` 3.x installed
(`pnpm why @mollie/api-client` or `npm ls @mollie/api-client` shows the version).

With 3.x still installed, npm refuses to install the plugin (`ERESOLVE could not resolve`,
unless you pass `--legacy-peer-deps`) and pnpm installs it with the warning
`unmet peer @mollie/api-client@^4.0.0: found 3.7.0`. Upgrade the client:

```bash
pnpm add @mollie/api-client@^4
```

Nothing changes in how you configure `mollieProvider`. If your own code calls the Mollie client
directly, read Mollie's
[migration guide for 4.0.0](https://github.com/mollie/mollie-api-node/blob/master/MIGRATION.md)
for what changed there.

Why: 3.7.0 is the last 3.x release and it depends on axios `^0.27.2`, which can only resolve to
axios 0.27.2. That version has open security advisories whose fixes exist only in axios 0.28 and
later, so a project on client 3.x cannot get them. Client 4.x does not use axios. The plugin is
developed and tested against 4.x.

## To 0.15.0

### Breaking: `stripe` and `@mollie/api-client` are optional peer dependencies

Both SDKs used to be required peer dependencies. npm (7 and later) and pnpm (8 and later, unless
`auto-install-peers` is off) installed both next to the plugin, also for a host that uses one
provider or only the test provider. They are optional now: your package manager no longer installs
them for you, and no longer warns about the one you do not use.

Check that your own `package.json` lists the SDK of each provider in your `providers`:

```bash
pnpm add stripe              # if you use stripeProvider
pnpm add @mollie/api-client  # if you use mollieProvider
```

If you followed the README's "Go live" steps, the SDK is already there and nothing changes. If the
SDK was only in your project because it was installed along with the plugin, it is gone after the
next install, and Payload fails to start with
`The Stripe provider needs the "stripe" package, which is not installed` (or the same for Mollie
and `@mollie/api-client`). The supported versions are unchanged: `stripe` 18.5 to 22 and
`@mollie/api-client` 3.7 or 4.

The plugin's type declarations refer to `@mollie/api-client` for `MollieProviderConfig`. A project
without that package that type-checks with `skipLibCheck: false` gets
`Cannot find module '@mollie/api-client'` from the plugin's `.d.ts` files. With `skipLibCheck: true`,
which Payload's templates set, there is no error.

### Breaking: `mapMollieStatusToPaymentStatus` is no longer exported

`@xtr-dev/payload-billing/mollie` now exports only `mollieProvider`. An import of
`mapMollieStatusToPaymentStatus` fails to compile, and fails at startup in JavaScript. The plugin
still maps Mollie's statuses the same way; only the export is gone.

- To store what Mollie reports for a payment, call `syncPaymentFromProvider(payload, paymentId)`
  from the main entry. It fetches the payment from Mollie and updates the payment and its invoice.
- To show a Mollie status as the plugin reads it, copy the mapping into your own code:

  ```typescript
  import type { PaymentStatus } from '@xtr-dev/payload-billing'

  const paymentStatusByMollieStatus: Record<string, PaymentStatus> = {
    paid: 'succeeded',
    failed: 'failed',
    canceled: 'canceled',
    expired: 'canceled',
    pending: 'pending',
    open: 'pending',
    authorized: 'pending',
  }

  // A Mollie status that is not in the list is stored as `processing`.
  const status = paymentStatusByMollieStatus[mollieStatus] ?? 'processing'
  ```

## To 0.14.0

### Breaking: `providerData` no longer contains the Stripe client secret

A PaymentIntent's `client_secret` is a credential: with your publishable key, a browser that has
it can confirm that PaymentIntent and read its amount and status. The plugin stored it in
`providerData.raw.client_secret` at creation, on every webhook and on every sync, where everyone
who can read the payment could read it. It is not stored any more.

A checkout that followed the README read the secret from the created payment. Change that line to
a call of the new `getStripeClientSecret`, which fetches the secret from Stripe (one API request):

```typescript
import { getStripeClientSecret } from '@xtr-dev/payload-billing/stripe'

// Before: const clientSecret = (payment.providerData as { raw: { client_secret: string } }).raw.client_secret
const clientSecret = await getStripeClientSecret(payload, payment.id)
```

Without that change the checkout sends `undefined` to the browser, and Stripe.js cannot confirm
the payment. There is no schema change. Call the function on the server, for the customer
the payment belongs to, see
[The client secret](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#the-client-secret).

### Breaking: `providerData` no longer contains the payment's return token

`providerData` is a JSON field, and field access and field rules cannot look inside JSON. A host
that hid `returnToken` still handed the token out with `providerData` wherever a provider's answer
repeated it.

The payments collection now replaces the token with the text `{returnToken}` in
everything that is stored as `providerData`: on create and on every update, for every provider,
a provider of your own included. There is no schema change. `payment.returnToken` and
`payment.redirectUrl` are unchanged and still hold the token.

What the two changes do per provider:

| Provider | Before | Now |
|---|---|---|
| Mollie | `providerData.redirectUrl` was the URL sent to Mollie, token filled in. Written at creation, by the webhook and by a sync | The same URL with `{returnToken}` in place of the token. Everything else of Mollie's payment object is stored as before |
| Stripe | `providerData.raw` was the whole PaymentIntent, with `client_secret`. A sync of a PaymentIntent in `requires_action` also stored all of `next_action`: the confirmation's `return_url` (with the token) and Stripe's redirect URL, which carries a client secret of its own | The PaymentIntent without `client_secret`, and with only `next_action.type` |
| Test provider | After a scenario ran, `providerData.raw` was a copy of the whole payment document (`returnToken`, `redirectUrl`, `metadata`, `invoice` and the rest) with the outcome laid over it | `raw` has `id`, `amount`, `currency`, `description`, `status`, `scenario`, `method`, `processedAt` and `testMode` |
| Your own provider | Stored as returned | The token is replaced wherever it occurs in a string, at any depth |

Besides the client secret, this breaks code of yours that read one of those values back:

- Read the return URL from `payment.redirectUrl`, not from `providerData.redirectUrl` (Mollie) or
  `providerData.raw.redirectUrl` (test provider).
- Read the payment's own fields from the payment, not from the test provider's
  `providerData.raw`.
- Read a PaymentIntent's `next_action` from Stripe (`stripe.paymentIntents.retrieve`), or let
  Stripe.js handle it with the client secret.

`providerData` still holds what the provider reports about the customer, such as the name and
bank account in Mollie's `details`, so keep hiding the field from customers as described under
[Access control](https://github.com/xtr-dev/payload-billing/blob/main/docs/configuration.md#access-control).

### Clean the payments stored by an earlier version

Payments stored by an earlier version keep what they have until their provider data is written
again by a webhook or a sync. To clean them all, run this once with the new version installed. It
finds the payments whose provider data contains their token or a Stripe client secret and saves
the data without them:

```typescript
import { redactProviderData } from '@xtr-dev/payload-billing'

for (let page = 1; ; page++) {
  const { docs, hasNextPage } = await payload.find({ collection: 'payments', depth: 0, limit: 100, page })
  for (const payment of docs) {
    const cleaned = redactProviderData(payment.providerData, payment)
    if (JSON.stringify(cleaned) !== JSON.stringify(payment.providerData)) {
      await payload.update({ collection: 'payments', id: payment.id, data: { providerData: cleaned } })
    }
  }
  if (!hasNextPage) break
}
```

The script works the same on SQLite, Postgres and MongoDB. Each update runs the collection's
hooks, yours included, and raises the payment's `version`. The status does not change, so no
invoice is touched. A test-provider payment keeps the rest of the copied document in `raw`, with
`raw.returnToken` reading `{returnToken}`.

To count the Stripe payments that still hold a client secret without running the script, on
Postgres (the table is `payments` unless you renamed the collection):

```sql
SELECT count(*) FROM payments WHERE provider_data -> 'raw' ? 'client_secret';
```

on SQLite:

```sql
SELECT count(*) FROM payments WHERE json_extract(provider_data, '$.raw.client_secret') IS NOT NULL;
```

and on MongoDB:

```javascript
db.payments.countDocuments({ 'providerData.raw.client_secret': { $exists: true } })
```

Copies of `providerData` outside the payments collection are yours to find: workflow runs of an
automation plugin, logs, exports. A client secret in them can confirm its PaymentIntent until that
is paid or canceled, and the token in them still finds the payment on your return page, since a
[return token](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#the-return-token)
does not expire.

`redactProviderData(providerData, payment)` is exported for provider data you keep somewhere
else. It returns a copy with the payment's token replaced and, for a Stripe payment, without the
client secret.

## To 0.13.0

### Breaking: an authorised Stripe payment that waits for capture is `pending`, not `failed`

A Stripe PaymentIntent in `requires_capture` is authorised: the amount is held on the customer's
payment method until you capture it. `syncPaymentFromProvider` and the expiry sweep used to store
such a payment as `failed`. They store it as `pending` now. There is no schema change.

This affects you only if you switch the plugin's PaymentIntents to manual capture, since the
plugin creates them with automatic capture.

- Code of yours that read `failed` as "authorised, capture it now" no longer finds these payments.
  Look for `pending` payments whose `providerData.raw.status` is `requires_capture`.
- A payments hook that reacts to `failed`, for example by mailing the customer that the payment
  did not go through, no longer runs for an authorisation.
- The webhook handles `payment_intent.amount_capturable_updated`, which Stripe sends when a
  PaymentIntent is authorised. It used to be logged and ignored. The payment stays `pending` and
  its `providerData` gets the authorised PaymentIntent. Add the event to your endpoint in the
  Stripe Dashboard if you want that without calling `syncPaymentFromProvider`.
- The invoice is marked paid when Stripe reports the capture (`payment_intent.succeeded`, or a
  sync that reads `succeeded`), as before, and not at the authorisation.
- `expirePendingPayments` does not cancel a payment that waits for capture, however old. It lists
  the payment under `skipped` and leaves it `pending` until you capture or cancel the
  PaymentIntent, or Stripe cancels it when the authorisation runs out.
- A payment that was already `failed` (a declined attempt) or `canceled` when the customer
  authorised it keeps that status until the capture makes it `succeeded`.

A custom provider can keep its own authorised payments out of the sweep with the new optional
`isAwaitingCapture(payment)`, see
[Custom providers](https://github.com/xtr-dev/payload-billing/blob/main/docs/providers.md#custom-providers).

### Stripe payments can be synced and expired

The Stripe provider has `syncPayment` now. Nothing changes unless you call
`syncPaymentFromProvider` for Stripe payments or use `pendingPaymentExpiry` or
`expirePendingPayments`. There is no schema change.

- `syncPaymentFromProvider` used to throw `Provider "stripe" does not support syncing a payment`
  for a Stripe payment. It retrieves the PaymentIntent now, stores its status as the webhook
  would, and marks the invoice paid when the payment succeeded. Code of yours that relied on the
  throw to tell Stripe payments apart should check `payment.provider`. Refunds are not read: a
  missed `charge.refunded` still needs a redelivery from Stripe.
- `expirePendingPayments`, and with it the `pendingPaymentExpiry` task, used to list Stripe
  payments under `skipped` and leave them `pending`. It asks Stripe now: a payment that was paid
  becomes `succeeded`, and one that is still unpaid after `afterHours` becomes `canceled`. If the
  option is on, the first run after the upgrade cancels every Stripe payment that has been
  `pending` and unpaid for longer than `afterHours`, however old, and your payments hooks see
  each of those changes.
- The PaymentIntent is not canceled at Stripe, and Stripe does not expire it, so a customer can
  still pay a payment the sweep canceled. The webhook then sets it to `succeeded` and marks the
  invoice paid.
- A Stripe payment that waits for the customer's bank transfer counts as `pending`. If you accept
  such payment methods, set `afterHours` above the time the customer has to pay.

See
[Expire pending payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#expire-pending-payments)
and
[Recover a missed webhook](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#recover-a-missed-webhook).

## To 0.12.0

### A payment for a paid, void or uncollectible invoice is refused

Creating a payment whose `invoice` is `paid`, `void` or `uncollectible` used to start a payment at
the provider like any other. It is refused now, before the provider is called, with Payload's
`APIError`, status 400, at the `invoice` field:

```text
Invoice 42 is already paid; another payment for it would charge the customer twice
```

- A checkout of yours that creates a payment for such an invoice gets this error instead of a
  payment. Show the customer that the invoice is paid, or catch the error.
- To take money for a `void` or `uncollectible` invoice, set its status to `open` first.
- Payments without an invoice, and payments for a `draft` or `open` invoice, are created as before.
  Updates of existing payments are not checked.

### `onDuplicatePayment` hook

Two payments that were both created while their invoice was open can still both be paid. As
before, the invoice keeps the first, the second stays `succeeded`, and a warning is logged.

The new
`hooks.onDuplicatePayment` option is called for the second one, so that you can refund it or tell
someone. Nothing changes without the hook. See
[Two payments for one invoice](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#two-payments-for-one-invoice).

### Pending payments can be expired

The new `pendingPaymentExpiry` option and the exported `expirePendingPayments` function cancel
payments that have been `pending` for longer than a threshold (24 hours by default), after asking
the provider whether they were paid. Both are off unless you use them, and there is no schema
change, except that turning the option on adds Payload's jobs collection if your config had no
jobs yet. Stripe and test provider payments are skipped, because those providers cannot be asked.
See
[Expire pending payments](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#expire-pending-payments).

### For a custom provider with `syncPayment`

`syncPayment` should return `true` whenever it stored the provider's status, also when that status
equals the one the payment had. `expirePendingPayments` reads `false` as "could not store the
answer" and leaves the payment `pending`. Nothing changes for `syncPaymentFromProvider`.

## To 0.11.2

These apply when upgrading from 0.11.0 or older.

### From 0.11.1 only: `status` is required again

Version 0.11.1 was published by mistake with a change that made the `status` fields of payments,
invoices and refunds optional in the generated types and dropped `NOT NULL` from their columns.
0.11.2 takes that change out, so `status` is as it was in 0.11.0. Coming from 0.11.0 there is
nothing to do. If you installed 0.11.1:

- Run `payload generate:types` again; `status` is required in the generated types as before.
- If you created and ran a migration for 0.11.1 on Postgres or SQLite, create and run another
  one (`payload migrate:create`): it sets the three `status` columns back to `NOT NULL`. The
  plugin never stored a document without a status, so no row has to change first.

### `@xtr-dev/payload-tx` 0.2

The plugin depends on `@xtr-dev/payload-tx` `^0.2.0` instead of `^0.1.1`, the range the
automation, ecommerce and mailing plugins use. With the old range a project that installs several
of these plugins got two copies of the package. Nothing changes in the plugin's behaviour:
payload-tx 0.2.0 changed `claimUpdate` only, which this plugin does not call.

### A new payment is validated before the provider is called

A create with an invalid field (a `status` that is no option, a missing `currency`) used to start
a payment at the provider and fail validation afterwards. The fields are validated first now, and
such a create starts nothing at the provider. The error is the same `ValidationError`.

- Field-level `beforeChange` hooks on the payments collection run twice for a create, the first
  time on a copy of the data. A field hook of yours with a side effect (a counter, an email)
  needs moving to a collection hook.
- A create that fails after the provider call logs an error with the provider's payment id. See
  [What happens on create](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#what-happens-on-create).
- Nothing changes for a create that was valid.

### Custom provider keys are options of the `provider` field

The `provider` select listed `stripe`, `mollie` and `test`, so a payment for a provider of your
own failed validation unless you added the key yourself. The plugin adds the `key` of every
provider in `providers` to the options, with the provider's new optional `label` as its name in
the admin panel.

- With a custom provider on Postgres the field's enum type gets a new value, which is a schema
  change: create a migration. Without custom providers the schema is unchanged.
- If you added your key to the options through `collections.payments.extend`, you can remove
  that. Left in place it does no harm: a key that is listed twice is kept once, with your label.
- The exported `Payment` type's `provider` is `'stripe' | 'mollie' | 'test' | (string & {})`
  instead of the three literals, so a custom key is assignable. Code that relies on `provider`
  being exactly those three literals (an exhaustive `switch` with a `never` check) needs a
  default branch.

### Generated invoice numbers have three more digits

A generated number was `INV-<unix time in ms>`, and two invoices created in the same millisecond
got the same number, which failed the second create. It is `INV-<unix time in ms>-<three random
digits>` now, for example `INV-1755289904123-042`. One server never hands out the same number
twice, and a number is checked against the stored invoices before it is used.

- Existing invoices keep their numbers. Code that parses a generated number as `INV-` followed by
  digits only needs adjusting. A `number` you pass yourself is stored as before.
- Creating an invoice without a `number` does one extra read.

## To 0.11.0

These apply when upgrading from 0.10.0 or older.

### Webhooks answer 500 when an update cannot be stored

The Stripe and Mollie webhooks used to answer 200 whenever a request was accepted, also when
storing the update then failed: a database error, a hook of yours on payments, invoices or refunds
that threw, Mollie not answering. The provider took that as delivered and the status update was
lost. They answer 500 in those cases now, and the provider delivers the event again.

- The provider's dashboard shows such deliveries as failed, followed by retries. Stripe emails the
  account owner when an endpoint keeps failing, and disables it after several days of nothing but
  failures. A hook of yours that always throws for some payment keeps that payment's event
  failing until the provider gives up, so fix the hook or keep it to queueing a job.
- A request that is refused or concerns nothing known is answered as before: 400 for a missing or
  invalid Stripe signature, 200 for a payment the plugin does not have, and 200 for a status the
  payment's current status does not allow.
- When two updates of one payment arrive at the same moment, one is written. The other used to be
  dropped with a 200; it answers 500 and is delivered again.
- A redelivered event does not apply anything twice, see
  [Recover a missed webhook](https://github.com/xtr-dev/payload-billing/blob/main/docs/payments.md#recover-a-missed-webhook).
  On a database without transactions, a payments hook that threw after the status was stored is
  not run again by the redelivery.
- `syncPaymentFromProvider` shares this code. It used to log a failed update and resolve with the
  unchanged payment; it rejects with the error now. A status that is refused, or lost to a
  concurrent write, still resolves with the stored payment.
- The test provider's endpoints answer as before.

### Refusals are answered with status 400 and their reason

A create the plugin refuses threw a plain `Error`, which REST and the admin panel showed as HTTP
500 "Something went wrong.". These refusals now throw Payload's `APIError` with status 400, so REST
answers 400 with the reason and the admin panel shows it. The same cases are refused as before, and
`error.message` is unchanged apart from the two messages listed below.

- This covers payments (amount, currency, unknown provider, the checks of the built-in providers'
  `initPayment`, Mollie's redirect URL in production), refunds (every rule of the refund check,
  also through `refundPayment`) and invoices (discount above the subtotal, currency, missing
  customer name or email).
- `error instanceof Error` still holds. `error.name` is `'APIError'` instead of `'Error'`, and the
  error has `status` and, when one field is at fault, `data.errors` with that field's path. Code
  that tested `error.constructor === Error` or `error.name === 'Error'` needs changing.
- Creating a `provider: 'test'` payment on a production server without `allowInProduction` throws
  with status 403 instead of a plain error.
- An invoice whose `customer` matches no document was refused with
  `Failed to extract customer information` (500). It is refused with
  `The selected customer does not exist` (400). An extractor that throws still gives the old
  message and a 500.
- A refund created over REST without `payment` was answered 500; it gets Payload's validation
  error for the required field.
- Monitoring that counts 5xx answers sees fewer of them; an `afterError` hook receives these
  errors with status 400.
- Not changed: errors from the provider itself (wrong API key, network), errors thrown by your own
  hooks, a missing or invalid Mollie webhook URL in production, and the functions you call
  directly (`refundPayment` with a reused idempotency key, `syncPaymentFromProvider` for a provider
  that cannot sync, an uninitialized plugin). Those are plain errors as before.

### A void or uncollectible invoice is no longer marked paid

A payment that covers its invoice marked the invoice `paid` whatever the invoice's status was, so
a customer who completed a checkout that was still open reopened an invoice you had voided or
written off. Such an invoice now keeps its status. The payment is `succeeded` as before, the
invoice gets that payment in `payment` and the time in `paidAt`, and a warning is logged:

```text
Payment 12 (10000 EUR) succeeded for invoice 7, which is void; the invoice keeps that status, and its payment and paidAt record the money. Refund the payment or change the status of the invoice
```

- Code that treats "the payment succeeded" as "the invoice is paid" should read the invoice's
  status. Fulfilment queued from a payments hook still runs for such a payment.
- Find the invoices this happened to and decide per invoice: refund the payment, or set the
  status to `paid`.

  ```typescript
  const lateMoney = await payload.find({
    collection: 'invoices',
    where: {
      and: [{ status: { in: ['void', 'uncollectible'] } }, { payment: { exists: true } }],
    },
  })
  ```

  The query also returns an invoice that was paid first and voided afterwards. Invoices that an
  older version marked `paid` this way stay `paid`.
- The admin panel shows `payment` and `paidAt` on every invoice that has a value for them, not
  only on paid ones. No migration is needed.

### An invoice keeps the payment that paid it

`invoice.payment` is now set whenever a covering payment becomes `succeeded`, also when you update
the payment yourself; before, only the Mollie and Stripe webhooks set it. In return it is not
overwritten any more: when a second payment succeeds for an invoice that is already paid by
another payment, the webhooks used to point the invoice at the second one. The invoice now keeps
the first, and a warning names both payments so that the second can be refunded. An `open` or
`draft` invoice that points at a payment that never paid is still taken over by the payment that
succeeds.

### The test provider sets `invoice.payment`

A paid scenario of the test provider marked the invoice `paid` but left `invoice.payment` empty,
unlike the Mollie and Stripe webhooks. It sets the link now, under the same rule: only when the
payment covers the invoice. Nothing to change; code that worked around the empty field can go.

### `payloadPaymentId` is no longer sent to Stripe

The plugin added a `payloadPaymentId` key to the PaymentIntent's metadata. It was always an empty
string, because the PaymentIntent is created before the payment document has an id, and Stripe
drops keys with an empty value.

The key is gone. To get from a PaymentIntent to its payment, find
the payment by `providerId`. A `payloadPaymentId` you put in the payment's own `metadata` is sent
as before.

### `syncOpenRefunds` continues after a failure and returns a result

`syncOpenRefunds` stopped at the first payment whose provider call failed, so the payments after
it were not polled in that run, or ever, when the same payment kept failing. It now logs the
error, goes on, and resolves with `{ synced, failed }` instead of `undefined`. It no longer rejects
for a single payment, so a `catch` around it that reported provider errors should read `failed`
instead. The refund sweep job is not failed by such a payment either.

### `customerInfoExtractor` can be async

A promise returned by the extractor was not awaited, and the invoice was saved with empty customer
fields. It is awaited now, and the `CustomerInfoExtractor` type allows a promise. Nothing to
change for an extractor that returns its result directly.

### `POST /payload-billing/test/process` takes `providerId`

The body field for the provider payment id (`test_pay_...`) is called `providerId`. `paymentId`,
its old name, is still accepted, so a custom checkout page keeps working; when both are sent they
must be equal. Two error messages of this endpoint changed: a missing id is reported as
`providerId is required and must be a string: ...`, and `Invalid payment ID format` has an
explanation added after it.

### MongoDB: payments without a return token can be updated

On MongoDB, payments created before 0.4.0 have no `returnToken`. Updating a second one of them
with the field in the update, as the admin panel does, failed with
`The following field is invalid: returnToken`. Such an update now leaves the field absent. Payments
that this has already written `returnToken: null` to are not affected: there can only be one.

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

```text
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
from a [migration](https://payloadcms.com/docs/database/migrations) or a one-off script. Up to
0.16.0 the function fails inside a migration file with "Billing plugin not initialized", because
`payload migrate` does not run the plugin's `onInit`, and the failed migration stays pending;
with those versions call it from a script (`pnpm payload run`). Later versions work in both.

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

A later version has a `/rsc` entry again, with other content: the admin page of the
[upgrade steps](https://github.com/xtr-dev/payload-billing/blob/main/docs/upgrade-steps.md).
Payload loads it through the import map; your own code does not import it.

## Errors specific to older versions

- **MongoDB, version 0.8.0 or 0.8.1, after upgrading from 0.7.0 or older: updating or deleting a
  payment that has refunds fails with `Cannot set properties of undefined (setting '0')`.** The
  payment still holds the refund list the old versions stored, and these two versions cannot
  handle it. Upgrade, or remove the lists as described above.
- **Postgres, version 0.7.0 or older: creating a refund or an invoice with `payment` set hangs, or
  a refunded payment stays `succeeded`.** Upgrade. Those versions updated the payment on a second
  database connection, outside the request's transaction. That update waited for a row lock the
  request itself held: the request never returns and two pool connections stay busy.

  With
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
