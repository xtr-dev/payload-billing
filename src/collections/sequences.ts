import type { CollectionConfig } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'

import { defaults } from '../plugin/config'

/**
 * The collection behind the plugin's number series: one document per series, with the last
 * number handed out. `src/utils/sequence.ts` explains how it is counted.
 *
 * Nobody reads or writes it through REST, GraphQL or the admin panel. A counter that is edited
 * by hand hands out numbers twice or leaves a gap, and the plugin itself writes it straight
 * through the database adapter, which no access rule governs. A host that has to move a
 * counter does so with the Local API (`overrideAccess` is its default) or in the database.
 *
 * Next to the counters the collection holds, for moments only, the marker of a draft invoice
 * that a request is giving its number (`key` starts with `finalizing:`).
 */
export function createSequencesCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  return {
    slug: pluginConfig.collections?.sequences ?? defaults.sequencesCollection,
    access: {
      create: () => false,
      delete: () => false,
      read: () => false,
      update: () => false,
    },
    admin: {
      group: 'Billing',
      hidden: true,
      useAsTitle: 'key',
    },
    fields: [
      {
        name: 'key',
        type: 'text',
        admin: {
          description: 'The series, for example invoice:2026',
        },
        index: true,
        required: true,
        unique: true,
      },
      {
        name: 'value',
        type: 'number',
        admin: {
          description: 'The last number handed out in this series',
        },
      },
    ],
    timestamps: true,
  }
}
