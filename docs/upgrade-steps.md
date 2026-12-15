# Upgrade steps

An upgrade step is a one-off change to stored data that a new version of the plugin asks for:
trimming invoice numbers that an older version stored with a space, for example. This page says
how to see which steps are pending on your database and the four ways to run them. What each step
changes and why is in the [upgrade notes](../UPGRADING.md).

The plugin never runs a step by itself unless you turn that on. Without any option it reports
pending steps in the log at start, and you run them.

## The steps

| Id | Since | What it changes | Its own function |
|---|---|---|---|
| `remove-stored-payment-refunds` | 0.8.0 | MongoDB only. Removes the list of refund ids that 0.7.0 and older stored on every payment | `removeStoredPaymentRefunds(payload)` |
| `repair-unreadable-invoice-figures` | 0.17.0 | Writes 0 into an invoice tax or discount that 0.16.0 stored as "not a number", and into an empty tax | `repairUnreadableInvoiceFigures.run(payload)` |
| `trim-invoice-numbers` | 0.17.0 | Stores invoice numbers without the white space 0.16.0 and older kept around them | `trimInvoiceNumbers.run(payload)` |
| `link-recorded-payments` | 0.17.0 | Writes the invoice into a payment that an invoice records and that does not point back at it | `linkRecordedPayments.run(payload)` |

Every step follows the same rules:

- It is safe to run twice. A second run finds nothing and changes nothing.
- It returns how many documents it changed.
- It can tell from the data whether it is needed, so its status is also right for a database you
  restored from an old backup, and for a step you ran by hand.
- It writes straight to the database, outside of any transaction of the caller. No hook runs and
  `updatedAt` stays as it is.

Of these four, only `trim-invoice-numbers` should run before the new version serves requests.
All four may run while instances of the previous version are still up. Those can store new
documents that need a step, so run the steps once more when the old instances are gone.

## See what is pending

**In the log.** At start the plugin logs one warning for every step that has work:

```text
[Upgrade] Upgrade step "trim-invoice-numbers" (since 0.17.0) is pending for 3 document(s). Run trimInvoiceNumbers.run(payload) from @xtr-dev/payload-billing once, or runUpgradeSteps(payload) for every step, before this version serves requests; see UPGRADING.md.
```

A step can count documents that it cannot change, because a person has to decide something
first: two invoices that would get the same number, say. The line then says what to do about
them. When only such documents are left, it says that running the step again does not help.

**From your code.** `getUpgradeStatus(payload)` returns the same information:

```typescript
import { getUpgradeStatus } from '@xtr-dev/payload-billing'

const status = await getUpgradeStatus(payload)
status.pendingSteps // ['trim-invoice-numbers']
```

| Field | |
|---|---|
| `pendingSteps` | The ids of the steps that running would change something for |
| `steps` | One entry per step, see below |
| `recordStore` | `{ available, collection, message }`. `available` is `false` while the table of the record collection is missing, see [The record of a run](#the-record-of-a-run) |
| `version` | The version of the plugin that answered |

Each entry of `steps` has `id`, `sinceVersion`, `description`, `beforeServing`,
`safeWhileOldInstancesRun` and:

| Field | |
|---|---|
| `state` | `pending`, `needs-attention`, `done`, `not-needed` or `unknown` |
| `pending` | How many documents still need the step |
| `unchangeable` | How many of those the step cannot change. `decide` says what to do about them |
| `running` | Whether a run of the step is in progress, on this or another instance |
| `lastRun` | `{ at, version, count, by, user }` of the last run, or `null`. `by` is `migration`, `script`, `function`, `admin` or `auto-run` |
| `lastError` | `{ at, message }` of a run that failed and was not followed by one that succeeded |
| `runs` | How many runs were recorded |

`needs-attention` means that documents still need the step and it cannot change any of them.
`done` means that nothing needs the step and a run is recorded. `not-needed` means that nothing
needs it and no run is recorded: a new installation, or a step you ran by hand. `unknown` means
that the data could not be asked, with the reason in `reason`.

The function reads and never writes. It works in a migration file, a script and a request
handler.

**In the admin panel**, once you have said who may see it. See
[From the admin panel](#from-the-admin-panel).

## Run the steps

`runUpgradeSteps(payload)` runs every step, oldest first, and returns what each came to:

```typescript
import { runUpgradeSteps } from '@xtr-dev/payload-billing'

const results = await runUpgradeSteps(payload, { trigger: 'script' })
// [{ id: 'trim-invoice-numbers', count: 3, outcome: 'ran', recorded: true }, ...]
```

| Option | |
|---|---|
| `ids` | The steps to run. Without it every step runs. An id that is not a step of the plugin is an error, before anything runs |
| `trigger` | `'migration'` or `'script'`: where the call comes from, for the record of the run. Without it the record says `function` |

A step that has nothing to do runs as well, changes nothing and returns 0. A step that throws
stops the call with its error. The steps before it stay done.

`outcome` is `ran`, or `skipped` when another run of the step finished the work while this call
waited for it, see [Two runs at the same moment](#two-runs-at-the-same-moment).

The functions of the single steps (`trimInvoiceNumbers.run(payload)` and the others in the
table above) still work as they did in 0.17 and return a number. Their runs are recorded too.

### From a migration file

For a project on Postgres or SQLite that uses migrations. Create an empty migration:

```bash
pnpm payload migrate:create run_billing_upgrade_steps --force-accept-warning
```

Replace the content of the file it creates with:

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

Then run `pnpm payload migrate`.

Keep this in a migration file of its own, after the migration that changes the schema. Payload
commits one migration before it starts the next, and the steps write outside the migration's
transaction: in one file with schema changes they would wait for tables that the same migration
has locked.

A migration runs once. When a later version of the plugin adds a step, create a new migration
with the same content.

### From a script

For MongoDB, and for a project on Postgres or SQLite without a migrations directory. Save this
as `scripts/billing-upgrade.ts`:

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

Run it once after you installed the new version:

```bash
pnpm payload run scripts/billing-upgrade.ts
```

A second run logs 0 for every step.

### From the admin panel

Off until you say who may. Set `upgradeSteps.access`:

```typescript
billingPlugin({
  // `role` is a field of your own users collection
  upgradeSteps: { access: ({ req }) => req.user?.role === 'staff' },
})
```

Then run `pnpm payload generate:importmap`, as after any change that adds a component to the
admin panel. `next dev` does this by itself.

The page is at `/admin/billing-upgrade-steps`. It lists every step with its status and its last
run, and has a **Run** button for each pending step. The button asks for confirmation, runs the
step and shows how many documents it changed. While a step is pending, the dashboard shows a
notice with a link to the page to the users who may run steps.

`upgradeSteps.adminView: false` leaves the page and the notice out and keeps the endpoints.

If the import map was not generated again, the rest of the admin panel works as before. The
page stays empty, the notice is missing, and the server log says
`getFromImportMap: PayloadComponent not found in importMap` with the command to run.

The components need `react` and `@payloadcms/next` in your project. A project with an admin
panel has both.

### Automatically at start

Off unless you set it:

```typescript
billingPlugin({ upgradeSteps: { autoRun: true } })
```

When the application starts, the plugin then runs the pending steps itself:

- A step that should run before requests are served (`beforeServing`) is waited for, for at
  most 30 seconds. After that the start goes on, the step continues in the background, and a
  warning says so.
- Every other step runs in the background after the start. A long step does not hold the start
  back.
- A step that must not run while instances of the previous version still serve requests is not
  run automatically. A warning names the call to make once they are gone. None of the four
  steps above is of that kind.
- A step that fails is logged as an error and stays pending. The start does not fail.

Each run is logged with the number of documents it changed and recorded with `by: 'auto-run'`.

Automatic running needs the record collection for its lock. While its table is missing, nothing
is run and a warning says so.

On a platform that stops the process between requests, a step that runs in the background may
be cut off. Its lock expires, the step stays pending, and the next start tries again. Use a
migration file or a script there for a step that takes long.

## Who may run steps from the admin panel

`upgradeSteps.access` is a function that gets the request and returns `true` or `false`. It is
asked on the server for every request to the endpoints and every time the page is rendered, and
only for a request that has a user.

The default is nobody. The plugin cannot know who your staff are: on many sites customers sign up
in the collection the admin panel uses, and such a user must not be able to change stored data.
This is the same choice as for writes to payments, invoices and refunds, see
[Access control](./configuration.md#access-control).

`runUpgradeSteps` and the functions of the steps do not ask this function. Like the rest of the
Local API they are for your own code.

## The record of a run

The plugin keeps one document per step in the `billing-upgrade-steps` collection: when the step
last ran, by which version of the plugin, how many documents it changed and what started it, the
message of a run that failed, and the lock of a run in progress. The collection is hidden in the
admin panel and closed to REST and GraphQL. `collections.upgradeSteps` renames it.

Whether a step is needed is never read from this collection. It is asked of the data. The
record adds the history, and tells the admin panel what a run in the background came to.

**On Postgres and SQLite the collection is a table that a migration adds**
(`billing_upgrade_steps`), see the [upgrade notes](../UPGRADING.md). In development, where
Payload pushes the schema, and on MongoDB there is nothing to run.

Until the table exists:

- Payload starts and serves requests as before. The plugin logs one warning at start that names
  the collection and the commands.
- `getUpgradeStatus` reports every step from the data, with `recordStore.available: false`.
- `runUpgradeSteps` and the functions of the steps run, without a lock and without a record.
  Each run says so in the log, and its result has `recorded: false`.
- The run endpoint answers 503, and automatic running runs nothing: both need the lock.

## Two runs at the same moment

Each step has a lock, kept in its record. Two admins who click at the same moment, two instances
that start together, a click during an automatic run: one of them runs the step.

What the other one gets depends on how it asked:

| Caller | While another run of the step is in progress |
|---|---|
| `runUpgradeSteps`, the function of a step | Waits for the other run to end. If nothing is left to do, the step is not run again and the outcome is `skipped` with count 0 |
| The run endpoint, the **Run** button | Answered at once with 409, "A run of upgrade step ... is in progress" |
| Automatic running, for a step that should run before requests are served | Waits, within the 30 seconds of the start |
| Automatic running, for any other step | Starts without waiting and logs that the step is being run by another instance |

The run that holds a lock renews it every 10 seconds. A lock that was not renewed for 30 seconds
belongs to a process that is gone, and the next run takes it over. The times are read from the
clock of the database server, so instances whose clocks differ do not take a live lock from each
other.

## Steps that take long

The run endpoint keeps a request open for at most 10 seconds. A run that takes longer goes on in
the background of the server process: the endpoint answers 202 with `done: false`, the status
shows the step as `running`, and the page in the admin panel keeps asking until the step has
ended and then shows what it changed.

This needs a server process that keeps running after it answered. On a platform that freezes
the process once the response is sent, run a long step from a migration file or a script.

## The endpoints

Both ask `upgradeSteps.access`. A request without a user gets 401, a user the function refuses
403. The user is the one Payload finds for the request by its own rules, so a session cookie
only counts from an origin in the `csrf` list of your Payload config.

| Endpoint | |
|---|---|
| `GET /api/payload-billing/upgrade-steps` | The status, as `getUpgradeStatus` returns it |
| `POST /api/payload-billing/upgrade-steps/run` | Runs the steps named in `ids` of the JSON body, or every pending step without `ids` |

The run endpoint answers:

| Status | |
|---|---|
| 200 | `{ done: true, results, status }`. `results` has `{ id, count, outcome }` per step. `outcome` is `ran`, `skipped`, `busy`, `failed` (with `error`) or `not-run`, for a step behind one that failed |
| 202 | `{ done: false, results, status }`: the steps go on in the background, `outcome` is `running` |
| 400 | An id that is not a step of the plugin, or `ids` that is not a list. Nothing ran |
| 409 | Every step that was asked for has another run in progress. Nothing was started |
| 503 | The table of the record collection is missing |

A run through the endpoint is recorded with `by: 'admin'` and the user as `<collection>:<id>`.
