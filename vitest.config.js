import path from 'path'
import { loadEnv } from 'payload/node'
import { fileURLToPath } from 'url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { configDefaults, defineConfig } from 'vitest/config'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

export default defineConfig(() => {
  loadEnv(path.resolve(dirname, './dev'))

  // DATABASE_ADAPTER=postgres (`pnpm test:postgres`) runs the same tests on a Postgres server
  // and DATABASE_ADAPTER=mongodb (`pnpm test:mongo`) on an in-memory MongoDB replica set,
  // instead of temporary SQLite files. Each has a global setup file that prepares the server
  // side and tells the test workers how to name their databases.
  const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'
  const globalSetupFiles = {
    mongodb: ['./dev/helpers/mongoGlobalSetup.ts'],
    postgres: ['./dev/helpers/postgresGlobalSetup.ts'],
    sqlite: [],
  }
  if (!(adapterName in globalSetupFiles)) {
    throw new Error(`DATABASE_ADAPTER must be sqlite, postgres or mongodb, but is "${adapterName}"`)
  }

  return {
    plugins: [
      tsconfigPaths({
        ignoreConfigErrors: true,
      }),
    ],
    test: {
      environment: 'node',
      // e2e.spec.ts is a Playwright suite (run by playwright.config.js); importing
      // @playwright/test inside vitest throws at collection time
      exclude: [...configDefaults.exclude, 'dev/e2e.spec.ts'],
      globalSetup: globalSetupFiles[adapterName],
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
