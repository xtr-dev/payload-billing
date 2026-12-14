# Contributing

## Setup

```bash
pnpm install
pnpm dev            # demo app from dev/ on http://localhost:3000 (dev@payloadcms.com / test)
pnpm test           # vitest (dev/*.spec.ts, SQLite)
pnpm test:postgres  # the same tests on a Postgres server, see below
pnpm test:mongo     # the same tests on a MongoDB replica set, see below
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

## Pull requests and releases

Pull request titles use conventional-commit form, for example `fix(refunds): ...`. Releases run
from the manual Release workflow (xtr-dev/changelog), which sets the version and writes the
changelog, so do not change the version in a pull request.
