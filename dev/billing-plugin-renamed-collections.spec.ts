// Guards the billingPlugin collection-graph contract when every collection is
// renamed through the object form of collections.{payments,invoices,refunds}.
// The only existing object-form assertions are invoices.extend (dev/int.spec.ts)
// and the test provider's /process path with a renamed payments slug
// (dev/test-provider-slug.spec.ts). Neither applies all three settings nor
// inspects the plugin-created slugs and relationTo values. Field names stay
// invoice / refunds / payment; this asserts registration slugs and relationTo
// only. Run directly (`vitest run dev/billing-plugin-renamed-collections.spec.ts`)
// — it needs no database.
import type { Config, Field, Payload } from 'payload'
import { describe, expect, test } from 'vitest'

import { collectionSlugByRole } from '../src/collections/roles'
import { billingPlugin } from '../src/index'

const emptyConfig = (): Config => ({ collections: [] }) as unknown as Config

const findCollection = (config: Config, slug: string) =>
  config.collections?.find((collection) => collection.slug === slug)

const relationTo = (config: Config, collectionSlug: string, fieldName: string) => {
  const field = findCollection(config, collectionSlug)?.fields.find(
    (candidate) => 'name' in candidate && candidate.name === fieldName,
  ) as (Field & { relationTo?: string }) | undefined
  return field?.relationTo
}

/** The collection a join field reads from, and the field in it that points back. */
const joinTarget = (config: Config, collectionSlug: string, fieldName: string) => {
  const field = findCollection(config, collectionSlug)?.fields.find(
    (candidate) => 'name' in candidate && candidate.name === fieldName,
  ) as (Field & { collection?: string; on?: string }) | undefined
  return { collection: field?.collection, on: field?.on, type: field?.type }
}

describe('billingPlugin renamed collections', () => {
  test('object-form slugs for payments, invoices and refunds are the registered collections and every relationTo, with no default slug remaining', () => {
    const result = billingPlugin({
      collections: {
        payments: { slug: 'orders' },
        invoices: { slug: 'bills' },
        refunds: { slug: 'credits' },
      },
    })(emptyConfig())

    expect(result.collections?.map((collection) => collection.slug)).toEqual([
      'orders',
      'bills',
      'credits',
      'billing-sequences',
      'billing-upgrade-steps',
    ])

    expect(relationTo(result, 'orders', 'invoice')).toBe('bills')
    expect(joinTarget(result, 'orders', 'refunds')).toEqual({ type: 'join', collection: 'credits', on: 'payment' })
    expect(relationTo(result, 'bills', 'payment')).toBe('orders')
    expect(relationTo(result, 'credits', 'payment')).toBe('orders')

    const used = [
      ...(result.collections?.map((collection) => collection.slug) ?? []),
      relationTo(result, 'orders', 'invoice'),
      joinTarget(result, 'orders', 'refunds').collection,
      relationTo(result, 'bills', 'payment'),
      relationTo(result, 'credits', 'payment'),
    ]
    for (const defaultSlug of ['payments', 'invoices', 'refunds'] as const) {
      expect(used).not.toContain(defaultSlug)
    }
  })

  // The upgrade steps run inside `payload migrate`, where the plugin has not been started and
  // its options cannot be asked; they find the plugin's collections in the config instead.
  test('each collection can be found in the config by what it holds, also when the host renamed and rebuilt it', () => {
    const result = billingPlugin({
      collections: {
        // An `extend` that builds the collection anew, without carrying over what it was given.
        invoices: { slug: 'bills', extend: ({ slug, fields }) => ({ slug, custom: { mine: true }, fields }) },
        payments: { slug: 'orders' },
      },
    })(emptyConfig())
    const payload = { config: result } as unknown as Payload

    expect(collectionSlugByRole(payload, 'invoices')).toBe('bills')
    expect(collectionSlugByRole(payload, 'payments')).toBe('orders')
    expect(collectionSlugByRole(payload, 'refunds')).toBe('refunds')
    expect(findCollection(result, 'bills')?.custom).toMatchObject({ mine: true })
  })

  test('a config without the plugin has no such collection, and says so', () => {
    const payload = { config: { collections: [{ slug: 'invoices', fields: [] }] } } as unknown as Payload

    expect(() => collectionSlugByRole(payload, 'invoices')).toThrow(/billingPlugin/)
  })
})
