import { sql } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'

import { TEST_DATABASE_PREFIX_ENV } from './databaseAdapter'

/**
 * Vitest global setup for `pnpm test:postgres`. Before the test workers start it picks a
 * prefix for this run's database names and hands it to them through the environment; after
 * the run it drops every database with that prefix.
 *
 * The databases themselves are created by the workers (see dev/helpers/databaseAdapter.ts),
 * one per Payload instance, on the server DATABASE_URI points at. The database named in
 * DATABASE_URI is only connected to, never written to, and its user must be allowed to
 * create databases. A prefix that is unique per run keeps two runs against one server from
 * sharing or dropping each other's data, and makes every run start from empty databases, as
 * the SQLite run does with its temporary files.
 */
export default function setup() {
  const serverUri = process.env.DATABASE_URI
  if (!serverUri) {
    throw new Error(
      'DATABASE_ADAPTER=postgres needs DATABASE_URI set to a Postgres connection string, for example postgres://postgres:postgres@127.0.0.1:5432/postgres',
    )
  }

  // Lower-case letters, digits and underscores only, so the name needs no escaping below.
  const prefix = `pb_test_${Date.now().toString(36)}_${process.pid}`
  process.env[TEST_DATABASE_PREFIX_ENV] = prefix

  return async () => {
    const server = drizzle(serverUri)
    try {
      const { rows } = await server.execute<{ datname: string }>(
        sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${prefix})`,
      )
      for (const { datname } of rows) {
        // DROP DATABASE takes no bound parameters. FORCE closes connections a test worker
        // left open, which would otherwise block the drop.
        await server.execute(sql.raw(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`))
      }
    } finally {
      await server.$client.end()
    }
  }
}
