import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'

/**
 * Which database the demo and the tests run on. SQLite is the default; DATABASE_ADAPTER=postgres
 * (`pnpm test:postgres`) switches to Postgres and DATABASE_ADAPTER=mongodb (`pnpm test:mongo`)
 * to MongoDB, with DATABASE_URI as the connection string.
 */
const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'

if (!['mongodb', 'postgres', 'sqlite'].includes(adapterName)) {
  throw new Error(`DATABASE_ADAPTER must be sqlite, postgres or mongodb, but is "${adapterName}"`)
}

/** True when the Payload instances built by `databaseAdapter` run on Postgres. */
export const usesPostgres = adapterName === 'postgres'

/** True when the Payload instances built by `databaseAdapter` run on MongoDB. */
export const usesMongoDB = adapterName === 'mongodb'

/**
 * True when Payload runs its operations in database transactions: always on Postgres, and on
 * MongoDB because the test server is a replica set (`pnpm test:mongo` starts one). SQLite runs
 * without transactions unless the adapter is given `transactionOptions`, which the tests do not.
 */
export const usesTransactions = usesPostgres || usesMongoDB

/**
 * Environment variable through which the global setup file of a Postgres or MongoDB run
 * (dev/helpers/postgresGlobalSetup.ts, dev/helpers/mongoGlobalSetup.ts) hands the test workers
 * the prefix of this run's database names, and by which it finds the databases to drop after
 * the run.
 */
export const TEST_DATABASE_PREFIX_ENV = 'PAYLOAD_BILLING_TEST_DATABASE_PREFIX'

/**
 * The connection string for a database of its own for one Payload instance of one vitest worker
 * process: same server as DATABASE_URI, database named after the run, the process and `name`.
 * Each spec file boots Payload in its own process, some with their own config, and Payload
 * creates its tables (or collections and indexes) on start; two instances sharing a database
 * would overwrite each other's schema and rows. The database does not exist yet: both servers
 * create a missing database on first use.
 */
const testDatabaseUri = (name: string): string => {
  const prefix = process.env[TEST_DATABASE_PREFIX_ENV]
  if (!process.env.DATABASE_URI || !prefix) {
    throw new Error(
      'Tests on Postgres or MongoDB are started with `pnpm test:postgres` / `pnpm test:mongo`, which set DATABASE_URI and the database name prefix',
    )
  }

  const uri = new URL(process.env.DATABASE_URI)
  // Postgres cuts identifiers off at 63 bytes and MongoDB refuses longer database names; the
  // prefix and process id leave room for the names used by the spec files.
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
 * Postgres when DATABASE_ADAPTER=postgres, MongoDB when DATABASE_ADAPTER=mongodb. Under vitest
 * a Postgres or MongoDB instance gets its own database (see `testDatabaseUri`); outside vitest
 * it uses DATABASE_URI as given, so the demo keeps its data between starts.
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

  if (usesMongoDB) {
    if (!process.env.DATABASE_URI) {
      throw new Error('DATABASE_ADAPTER=mongodb needs DATABASE_URI set to a MongoDB connection string')
    }
    return mongooseAdapter({
      // Creates every collection and its indexes while connecting. Without this MongoDB creates
      // them in the background on first use, and the first transactions of a test run into a
      // collection that is still being created ("Collection namespace is already in use") or
      // a unique index that does not exist yet.
      ensureIndexes: true,
      url: process.env.VITEST ? testDatabaseUri(name) : process.env.DATABASE_URI,
    })
  }

  return sqliteAdapter({ client: { url: sqliteUrl } })
}
