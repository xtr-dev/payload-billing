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
pnpm test:upgrade   # build, then upgrade a database that 0.16.0 filled, with the steps of UPGRADING.md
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

`pnpm test:upgrade` runs on SQLite by default and needs the npm registry, from which it downloads
0.16.0. With `DATABASE_ADAPTER=postgres` and the same `DATABASE_URI` it runs on the Postgres
server, in two databases named `billing_upgrade_…` that it drops when it is done:

```bash
DATABASE_ADAPTER=postgres DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:upgrade
```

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

## Pull requests and releases

Pull request titles use conventional-commit form, for example `fix(refunds): ...`. Releases run
from the manual Release workflow (xtr-dev/changelog), which sets the version and writes the
changelog, so do not change the version in a pull request.
