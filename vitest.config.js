import path from 'path'
import { loadEnv } from 'payload/node'
import { fileURLToPath } from 'url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { configDefaults, defineConfig } from 'vitest/config'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

export default defineConfig(() => {
  loadEnv(path.resolve(dirname, './dev'))

  // DATABASE_ADAPTER=postgres (`pnpm test:postgres`) runs the same tests on a Postgres
  // server instead of temporary SQLite files; the global setup file names the run's
  // databases and drops them afterwards.
  const usesPostgres = process.env.DATABASE_ADAPTER === 'postgres'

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
      globalSetup: usesPostgres ? ['./dev/helpers/postgresGlobalSetup.ts'] : [],
      hookTimeout: 30_000,
      testTimeout: 30_000,
    },
  }
})
