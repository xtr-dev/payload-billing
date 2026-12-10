import { MongoMemoryReplSet } from 'mongodb-memory-server'

import { TEST_DATABASE_PREFIX_ENV } from './databaseAdapter'

/**
 * Vitest global setup for `pnpm test:mongo`: starts an in-memory MongoDB before the test
 * workers start, points DATABASE_URI at it, and stops it after the run.
 *
 * It is a replica set (of one member) rather than a standalone server, because MongoDB only
 * supports transactions on a replica set and Payload's MongoDB adapter runs every operation in
 * one when it can. That is where the plugin behaves differently from the default SQLite run: a
 * hook's writes join the request's transaction, a failed side effect rolls the request back,
 * and two requests that write the same document end in a write conflict.
 *
 * A server of its own per run means a run never meets collections, indexes or documents left
 * by an earlier one, and nothing has to be cleaned up afterwards. Within the run every Payload
 * instance still gets its own database (see dev/helpers/databaseAdapter.ts), named with the
 * prefix chosen here. mongodb-memory-server downloads the server binary on first use and
 * caches it; MONGOMS_VERSION selects the server version.
 */
export default async function setup() {
  const replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  })

  process.env.DATABASE_URI = replicaSet.getUri()
  process.env[TEST_DATABASE_PREFIX_ENV] = `pb_test_${process.pid}`

  return async () => {
    await replicaSet.stop()
  }
}
