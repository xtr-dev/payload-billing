# Contributing

## Setup

```bash
pnpm install
pnpm dev            # demo app from dev/ on http://localhost:3000 (dev@payloadcms.com / test)
pnpm test           # vitest (dev/*.spec.ts, SQLite)
pnpm test:postgres  # the same tests on a Postgres server, see below
pnpm test:mongo     # the same tests on a MongoDB replica set, see below
pnpm test:oldest-payload  # the tests on the oldest Payload of the peer range, see below
pnpm typecheck
pnpm lint
pnpm test:pack      # build and check the packed exports
pnpm test:upgrade   # build, then upgrade databases that 0.16.0 and the latest release filled, see below
```

The repository uses pnpm 9 or 10. See [dev/README.md](./dev/README.md) for the demo app.

## Tests on Postgres

`pnpm test:postgres` needs a running Postgres server and `DATABASE_URI` set to a connection string
for it. The user must be allowed to create databases: every Payload instance the tests start gets a
database of its own, named `ptx_…`, and the run drops them afterwards. Nothing is written to
the database named in the URI.

```bash
docker run --rm -d --name billing-test-postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:16
DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:postgres
docker stop billing-test-postgres
```

The Postgres connections of the tests set `lock_timeout`, so a write that waits on a lock held by
its own request fails after a few seconds instead of hanging the run.

## Tests on MongoDB

`pnpm test:mongo` needs nothing running: without `DATABASE_URI` it starts a single-node MongoDB
replica set with [mongodb-memory-server](https://github.com/typegoose/mongodb-memory-server) (which
downloads the server binary on first use) and stops it after the run. A replica set, because only
then does Payload's MongoDB adapter use transactions, which is where the plugin behaves differently
from the SQLite run. With `DATABASE_URI` set (also through `dev/.env`), the tests run on that server
instead. The URL must then name the replica set (`?replicaSet=rs0`), and the run's databases
(`ptx_…`) are left on the server, so use one you throw away.

A test that cannot apply to one of the databases is skipped there, with a comment in the spec file
saying why. The database setup of the tests comes from `@xtr-dev/payload-tx/testing`.

The races between requests in `dev/payment-link-race.spec.ts` and
`dev/payment-link-race-other-mode.spec.ts` run 12 rounds each. A race is lost by chance: the fault
these tests were written for showed in about 1 of 20 rounds on a MongoDB replica set and in none
on the other databases. When you change `src/utils/paymentLink.ts`, run them with more rounds on
every database:

```bash
PAYMENT_LINK_RACE_ROUNDS=300 pnpm test:mongo dev/payment-link-race.spec.ts dev/payment-link-race-other-mode.spec.ts
```

## Tests on the oldest supported Payload

The tests above run on the Payload of the lockfile (3.96). The package accepts every Payload
from 3.37.0 on, and the database adapters have changed in that range. Before 3.47, for example,
the Postgres and SQLite adapters wrote the `data` of `payload.db.updateOne` as a whole row, so a
write of one field failed on the required columns it left out.

`pnpm test:oldest-payload` copies the repository to a temporary directory, installs the lowest
`payload` version of the peer range there together with the `@payloadcms/*` packages at that
version, and runs the tests in the copy. Your checkout and its `node_modules` are not changed.
It takes the same `DATABASE_ADAPTER` and `DATABASE_URI` as the other runs, and passes its
arguments on to vitest:

```bash
DATABASE_ADAPTER=postgres DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:oldest-payload
DATABASE_ADAPTER=postgres DATABASE_URI=… pnpm test:oldest-payload dev/refunds.spec.ts
```

CI runs it on Postgres and on MongoDB. About a quarter of the spec files are left out, because
they need something an old Payload does not have, and two more on MongoDB;
`scripts/test-oldest-payload.sh` lists them with the reason. CI does not run the old Payload on
SQLite. When you write to the database around Payload's operations (`payload.db.updateOne`, a
statement of your own), or add a `where` with an operator the plugin does not use yet, run the
tests that cover it with this command as well.

## The upgrade test

`pnpm test:upgrade` installs a host application with a published version of the plugin, creates
the schema and stores data with it, installs this build in its place and upgrades the database
the way UPGRADING.md says. Then it does the upgrade a second time, which must find nothing left
to do. The tests in `dev/` start on empty databases and cannot show a migration or a step that
fails on what an earlier version stored.

The runner is shared by the xtr-dev plugins.
[Its README](https://github.com/xtr-dev/.github/blob/main/upgrade-test/README.md) describes the
phases of a run and the files a plugin supplies. `upgrade-test/run.mjs` downloads it, so the
test needs the network: for the runner, and for the npm registry.

```bash
pnpm test:upgrade                              # SQLite, with migrations and with schema push
pnpm test:upgrade --mode migrations            # one mode: migrations or push
pnpm test:upgrade --from one-call              # one version or scenario of upgrade-test/config.json
DATABASE_ADAPTER=mongodb pnpm test:upgrade     # starts an in-memory replica set
DATABASE_ADAPTER=postgres pnpm test:upgrade    # starts a Postgres container with Docker
DATABASE_ADAPTER=postgres DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:upgrade
```

With `DATABASE_URI` the test creates databases of its own on that server, named
`upgrade_test_…`, and drops them when it is done. A failure names the phase it happened in,
for example `seed`, `upgrade-schema`, `upgrade-steps` or `assert`.

What this plugin supplies is in `upgrade-test/`:

- `config.json` lists the databases and the versions to upgrade from. 0.16.0 is there twice,
  once for each form UPGRADING.md gives for the upgrade steps: `named-steps` is the
  `repair_invoice_figures` migration that names the three steps of 0.17, `one-call` the
  migration that calls `runUpgradeSteps`. `latest` is the newest version on npm.
- `seed.mjs` runs with the old version. On 0.16 it stores what only that version could: empty
  and unreadable figures, numbers with white space behind them, a payment without its invoice.
- `assert.mjs` runs with this build, before the upgrade steps (`beforeSteps`) and after them.
- `steps.mjs` hands the runner the upgrade steps: the migration files cut out of UPGRADING.md,
  the same calls from a script for a database without migrations, and the pending steps
  from `getUpgradeStatus`. The test fails when a step is pending after the steps ran, or when
  the second run changes a document.

On SQLite with schema push the result of an upgrade from 0.16.0 carries a note: the second
start of Payload failed once on `index … already exists`. That is the fault of Payload's schema
push that UPGRADING.md describes, and the runner accepts it once.

## Adding an upgrade step

An upgrade step is a one-off change to stored data that a release asks hosts to run.
[docs/upgrade-steps.md](https://github.com/xtr-dev/payload-billing/blob/main/docs/upgrade-steps.md)
describes what a host sees. Add one when a release changes what stored documents have to look
like and cannot read the old form for ever.

The code is in two places. `src/upgradeSteps/` is the part that knows nothing about billing:
the types, the engine that reads the status and runs steps, the record collection, the lock,
the endpoints and the admin view. It imports nothing from the rest of `src/`, and has to stay
that way, so that it can move to a package of its own for the other plugins. The steps of this
plugin are in `src/upgrade.ts`.

To add a step:

1. Write an `UpgradeStepDefinition` in `src/upgrade.ts` and add it to `billingUpgradeSteps`,
   which is ordered oldest first. Steps run in that order.
2. Give it an `id` in kebab case that says what it does. The id is stored in hosts' databases,
   so it never changes afterwards.
3. Set `sinceVersion` to the release that will contain it.
4. Write `check`. It returns `{ pending, unchangeable? }`: how many documents still need the
   step, and how many of those the step cannot change because a person has to decide
   something first. It has to be cheap, because it runs at every start, and it must read only.
   Set `decide` to what the host has to do about the ones that cannot be changed.
5. Write `run`. It returns how many documents it changed. A second run must find nothing and
   return 0. It must work inside `payload migrate`, where the plugin's `onInit` has not run.
   For writes of single fields use the helpers in `src/utils/sequence.ts`, not
   `payload.db.updateOne`, which writes whole rows on Payload before 3.47.
6. Set `safeWhileOldInstancesRun`: whether the step may run while instances of the previous
   version still serve requests. A step with `false` is never run automatically.
7. Set `beforeServing` to `true` only when the new version misbehaves until the step has run.
   Automatic running holds the start back for such a step.
8. Set `call` to the expression a host can run for this step alone, if you export one. The
   start-up warning prints it.

A step without `check` is possible, for a change whose need cannot be seen in the data. Its
status then comes from the record alone: pending until a run is recorded, and noted as not
needed on a database that holds no payments, invoices or refunds at start. Prefer a `check`.

Tests: `dev/upgrade-steps.spec.ts` holds the rules every step has to meet (a unique id, a
version, a description, a second run that changes nothing) and picks up a new step by itself.
Add a spec for what the step changes and what it leaves alone, on all three databases.

The upgrade test picks up a new step by itself as far as "nothing is pending after the steps
ran, and a second run changes nothing" goes. That only means something when the database of
the old version holds documents the step has to change, so add the case:

1. In `upgrade-test/seed.mjs`, store what the step repairs, with the version that could still
   store it. If only a version older than `latest` could, add that version to `from` in
   `upgrade-test/config.json`, and branch on `from.version` in the seed as `isLegacy` does.
2. In `upgrade-test/assert.mjs`, add the step to the list of ids in the default export, and
   check its count before and after the steps (`statusPending`, and the `counts` of the runs
   that were recorded).
3. If the step is one a host calls by name, add it to `run` in `upgrade-test/steps.mjs`.
   Steps that only run through `runUpgradeSteps` need nothing there.
4. Run `pnpm test:upgrade` on SQLite, Postgres and MongoDB. MongoDB cannot hold every value
   the other two can ("not a number", for one), so the counts can differ there:
   `unreadableFigures` in `upgrade-test/shared.mjs` shows how the test deals with that.

Docs: add the step to the table in `docs/upgrade-steps.md`, and say in `UPGRADING.md` what it
changes and why. A host that calls `runUpgradeSteps` from a migration file created for an
earlier release has to create a new migration for the new step; say so in the upgrade notes
of the release.

The version that a run records comes from `src/version.ts`. It holds a placeholder in the
source tree, and `pnpm build` writes the version of `package.json` into `dist/version.js`.
`pnpm test:pack` fails when the two differ.

## Documentation style

Write the README, the pages in `docs/` and code comments by [DOCS-STYLE.md](https://github.com/xtr-dev/.github/blob/main/DOCS-STYLE.md), the writing rule for all xtr-dev plugins. Run its checklist before you merge a documentation change and before every release.

## Pull requests and releases

Pull request titles use conventional-commit form, for example `fix(refunds): ...`. Releases run
from the manual Release workflow (xtr-dev/changelog), which sets the version and writes the
changelog, so do not change the version in a pull request.
