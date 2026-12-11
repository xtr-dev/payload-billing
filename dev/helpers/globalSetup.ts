// Vitest global setup for every test run. It prepares the database DATABASE_ADAPTER selects
// before the test workers start (a temporary directory for SQLite files, a name prefix for this
// run's Postgres databases, an in-memory MongoDB replica set when DATABASE_URI names no server)
// and cleans up after the run. Vitest wants a file with a default export.
export { globalSetup as default } from '@xtr-dev/payload-tx/testing'
