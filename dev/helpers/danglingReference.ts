import type { Payload } from 'payload'

import { sql } from '@payloadcms/db-postgres'

import { usesMongoDB, usesPostgres } from './databaseAdapter'

/**
 * Makes this Payload instance's database stop enforcing foreign keys, so that deleting a
 * document leaves its id behind in the documents that point at it. That is how MongoDB always
 * behaves, and it is the only way to get a reference to a missing document on the SQL adapters:
 * there a relationship column is a foreign key, and deleting the document clears the references
 * to it (or is refused when the reference is required).
 *
 * Only for a spec file with a database of its own, since it changes the schema for every test
 * that runs after it.
 */
export async function stopEnforcingForeignKeys(payload: Payload): Promise<void> {
  // MongoDB has no foreign keys to begin with
  if (usesMongoDB) {
    return
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = payload.db as any

  if (usesPostgres) {
    const { rows } = (await db.drizzle.execute(
      sql`SELECT conrelid::regclass::text AS table_name, conname FROM pg_constraint WHERE contype = 'f'`,
    )) as { rows: { conname: string; table_name: string }[] }
    for (const { conname, table_name } of rows) {
      // regclass already quotes a table name that needs it
      await db.drizzle.execute(sql.raw(`ALTER TABLE ${table_name} DROP CONSTRAINT "${conname}"`))
    }
    return
  }

  // SQLite cannot drop a constraint, but enforces foreign keys per connection, and the adapter
  // keeps one connection as long as no transaction is opened (its default).
  await db.client.execute('PRAGMA foreign_keys = OFF')
}
