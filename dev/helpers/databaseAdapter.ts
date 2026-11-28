import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'

/**
 * Which database the demo and the tests run on. SQLite is the default; DATABASE_ADAPTER=postgres
 * (`pnpm test:postgres`) switches to Postgres, with DATABASE_URI as its connection string.
 */
const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'

if (!['postgres', 'sqlite'].includes(adapterName)) {
  throw new Error(`DATABASE_ADAPTER must be sqlite or postgres, but is "${adapterName}"`)
}

/** True when the Payload instances built by `databaseAdapter` run on Postgres. */
export const usesPostgres = adapterName === 'postgres'

/**
 * Environment variable through which dev/helpers/postgresGlobalSetup.ts hands the test
 * workers the prefix of this run's database names, and by which it finds the databases to
 * drop after the run.
 */
export const TEST_DATABASE_PREFIX_ENV = 'PAYLOAD_BILLING_TEST_DATABASE_PREFIX'

/**
 * The connection string for a Postgres database of its own for one Payload instance of one
 * vitest worker process: same server as DATABASE_URI, database named after the run, the
 * process and `name`. Each spec file boots Payload in its own process, some with their own
 * config, and Payload creates its tables on start; two instances sharing a database would
 * overwrite each other's schema and rows. The database does not exist yet: Payload's
 * Postgres adapter creates a missing database when it connects.
 */
const testDatabaseUri = (name: string): string => {
  const prefix = process.env[TEST_DATABASE_PREFIX_ENV]
  if (!process.env.DATABASE_URI || !prefix) {
    throw new Error(
      'Tests on Postgres are started with `pnpm test:postgres` and DATABASE_URI set to a Postgres connection string',
    )
  }

  const uri = new URL(process.env.DATABASE_URI)
  // Postgres cuts identifiers off at 63 bytes; the prefix and process id leave room for
  // the names used by the spec files.
  uri.pathname = `/${prefix}_${process.pid}_${name.replace(/\W/g, '_')}`
  return uri.toString()
}

interface DatabaseAdapterArgs {
  /** Tells this Payload instance's database apart from the others of the same process. */
  name: string
  /** The SQLite database file (a `file:` URL), used unless DATABASE_ADAPTER selects another database. */
  sqliteUrl: string
}

/**
 * The database adapter for a dev or test Payload config: SQLite on `sqliteUrl` by default,
 * Postgres when DATABASE_ADAPTER=postgres. Under vitest a Postgres instance gets its own
 * database (see `testDatabaseUri`); outside vitest it uses DATABASE_URI as given, so the
 * demo keeps its data between starts.
 */
export const databaseAdapter = ({ name, sqliteUrl }: DatabaseAdapterArgs) => {
  if (usesPostgres) {
    if (!process.env.DATABASE_URI) {
      throw new Error('DATABASE_ADAPTER=postgres needs DATABASE_URI set to a Postgres connection string')
    }
    if (!process.env.VITEST) {
      return postgresAdapter({ pool: { connectionString: process.env.DATABASE_URI } })
    }
    return postgresAdapter({
      pool: {
        connectionString: testDatabaseUri(name),
        // Guards against a hook writing on another connection than its request's transaction
        // (a nested Local API call without `req`). Such a write can need a row the transaction
        // has locked while the transaction waits for the hook, so neither ever finishes, and
        // Postgres does not see it as a deadlock because only one of the two waits inside the
        // database. With a lock timeout the write fails after a few seconds instead, and the
        // test reports what went wrong rather than timing out with two connections left stuck.
        options: '-c lock_timeout=3000',
      },
    })
  }

  return sqliteAdapter({ client: { url: sqliteUrl } })
}
