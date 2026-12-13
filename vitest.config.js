import path from 'path'
import { loadEnv } from 'payload/node'
import { fileURLToPath } from 'url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

export default defineConfig(() => {
  loadEnv(path.resolve(dirname, './dev'))

  // DATABASE_ADAPTER=postgres (`pnpm test:postgres`) runs the same tests on a Postgres server
  // and DATABASE_ADAPTER=mongodb (`pnpm test:mongo`) on a MongoDB replica set, instead of
  // temporary SQLite files. The global setup file prepares the server side and tells the test
  // workers how to name their databases.
  const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'

  return {
    plugins: [
      tsconfigPaths({
        ignoreConfigErrors: true,
      }),
    ],
    test: {
      // vitest 5 clears every mock's recorded calls before each test by default. vitest 4
      // did not, and these suites were written for that: a test may assert on calls that a
      // beforeAll hook or an earlier test recorded. Keep the old behaviour.
      clearMocks: false,
      environment: 'node',
      globalSetup: ['./dev/helpers/globalSetup.ts'],
      hookTimeout: 30_000,
      // Every spec file that boots Payload creates a database with all collections and indexes.
      // On the one MongoDB server of a run that is slow work that does not parallelise: with a
      // worker per CPU core, a dozen instances starting at once took longer than the hook
      // timeout on a busy machine. Four at a time start in a few seconds each.
      ...(adapterName === 'mongodb' ? { maxWorkers: 4 } : {}),
      testTimeout: 30_000,
    },
  }
})
