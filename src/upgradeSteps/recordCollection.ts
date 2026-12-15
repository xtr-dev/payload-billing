import type { CollectionConfig } from 'payload'

/**
 * The collection that records the runs of upgrade steps: one document per step, with its
 * last run, its last failure and the lock of a run in progress.
 *
 * Nobody reads or writes it through REST, GraphQL or the admin panel, and it is hidden
 * there. The engine reads and writes it through the Local API, which overrides access, and
 * takes the lock with one statement straight to the database. What the documents say is
 * shown by the status function.
 *
 * Every field but `step` is optional and none is a select: a lock is written before the
 * first run of a step has anything to record, and a new kind of trigger must not need a
 * schema migration. Document locking is off, so that Payload's own collection of locked
 * documents gets no column for this one and the migration is one new table.
 */
export const createUpgradeStepsCollection = ({ group, slug }: { group?: string; slug: string }): CollectionConfig => ({
  slug,
  access: {
    create: () => false,
    delete: () => false,
    read: () => false,
    update: () => false,
  },
  admin: {
    ...(group ? { group } : {}),
    hidden: true,
    useAsTitle: 'step',
  },
  fields: [
    {
      name: 'step',
      type: 'text',
      admin: { description: 'The id of the upgrade step' },
      index: true,
      required: true,
      unique: true,
    },
    { name: 'runs', type: 'number', admin: { description: 'How many runs of the step ended without an error' } },
    { name: 'lastRunAt', type: 'date' },
    { name: 'lastRunVersion', type: 'text', admin: { description: 'The version of the plugin that ran the step' } },
    { name: 'lastRunCount', type: 'number', admin: { description: 'How many documents the last run changed' } },
    { name: 'lastRunBy', type: 'text', admin: { description: 'What started the last run: migration, script, function, admin, auto-run or fresh-install' } },
    { name: 'lastRunUser', type: 'text', admin: { description: 'The user who started the last run from the admin panel' } },
    { name: 'lastErrorAt', type: 'date' },
    { name: 'lastError', type: 'text', admin: { description: 'The message of the last run that failed; empty after a run that succeeded' } },
    {
      name: 'lockedAt',
      type: 'number',
      admin: { description: "When the run in progress last showed that it is alive, in milliseconds on the database server's clock" },
    },
    { name: 'lockedBy', type: 'text', admin: { description: 'Names the run that holds the lock' } },
  ],
  lockDocuments: false,
  timestamps: true,
})
