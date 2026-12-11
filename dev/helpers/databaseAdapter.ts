import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { testAdapterName, testDatabaseAdapter, testUsesTransactions } from '@xtr-dev/payload-tx/testing'

/**
 * Which database the demo and the tests run on. SQLite is the default; DATABASE_ADAPTER=postgres
 * (`pnpm test:postgres`) switches to Postgres and DATABASE_ADAPTER=mongodb (`pnpm test:mongo`)
 * to MongoDB, with DATABASE_URI as the connection string.
 */
const adapterName = testAdapterName()

/** True when the Payload instances built by `databaseAdapter` run on Postgres. */
export const usesPostgres = adapterName === 'postgres'

/** True when the Payload instances built by `databaseAdapter` run on MongoDB. */
export const usesMongoDB = adapterName === 'mongodb'

/**
 * True when Payload runs its operations in database transactions: always on Postgres, and on
 * MongoDB because the test server is a replica set (`pnpm test:mongo` starts one). SQLite runs
 * without transactions unless the adapter is given `transactionOptions`, which the tests do not.
 */
export const usesTransactions = testUsesTransactions()

interface DatabaseAdapterArgs {
  /** Tells this Payload instance's database apart from the others of the same process. */
  name: string
  /** The SQLite database file (a `file:` URL), used unless DATABASE_ADAPTER selects another database. */
  sqliteUrl: string
}

/**
 * The database adapter for a dev or test Payload config: SQLite on `sqliteUrl` by default,
 * Postgres when DATABASE_ADAPTER=postgres, MongoDB when DATABASE_ADAPTER=mongodb.
 *
 * Under vitest a Postgres or MongoDB instance gets an empty database of its own on the server
 * of DATABASE_URI, named after the run, the worker process and `name`. Each spec file boots
 * Payload in its own process, some with their own config, and Payload creates its tables (or
 * collections and indexes) on start; two instances sharing a database would overwrite each
 * other's schema and rows. The Postgres connections get a `lock_timeout`, so a hook that writes
 * outside its request's transaction and waits on a row that transaction has locked fails after
 * a few seconds with the reason, instead of hanging the test. Outside vitest the adapter uses
 * DATABASE_URI as given, so the demo keeps its data between starts.
 */
export const databaseAdapter = ({ name, sqliteUrl }: DatabaseAdapterArgs) => {
  if (process.env.VITEST) {
    return testDatabaseAdapter({
      name,
      // The spec files choose their own SQLite file and remove it when they are done.
      sqlite: { client: { url: sqliteUrl } },
    })
  }

  if (usesPostgres) {
    if (!process.env.DATABASE_URI) {
      throw new Error('DATABASE_ADAPTER=postgres needs DATABASE_URI set to a Postgres connection string')
    }
    return postgresAdapter({ pool: { connectionString: process.env.DATABASE_URI } })
  }

  if (usesMongoDB) {
    if (!process.env.DATABASE_URI) {
      throw new Error('DATABASE_ADAPTER=mongodb needs DATABASE_URI set to a MongoDB connection string')
    }
    return mongooseAdapter({
      // Creates every collection and its indexes while connecting. Without this MongoDB creates
      // them in the background on first use, and the first transactions run into a collection
      // that is still being created ("Collection namespace is already in use") or a unique
      // index that does not exist yet.
      ensureIndexes: true,
      url: process.env.DATABASE_URI,
    })
  }

  return sqliteAdapter({ client: { url: sqliteUrl } })
}
