import type { Access, CollectionConfig, FieldAccess } from 'payload'

import type { BillingCollectionAccess, BillingPluginConfig } from '../../src/index'

/**
 * The host of the tests and of the demo app, set up the way the documentation recommends: the
 * users collection has a `role`, and only users with the role `staff` may create, update and
 * delete payments, invoices and refunds through the API.
 *
 * The plugin allows no such write by default, so a spec that writes over REST, GraphQL or the
 * Local API with `overrideAccess: false` has to say who may, like a real host. The spec files
 * that test the default itself (dev/api-writes-default.spec.ts) do not use this file.
 */
const isStaff: Access = ({ req }) => req.user?.role === 'staff'

const isStaffField: FieldAccess = ({ req }) => req.user?.role === 'staff'

/** `create`, `update` and `delete` for staff. `read` is left to the plugin's default or to the spec. */
const staffWrites = { create: isStaff, delete: isStaff, update: isStaff } satisfies BillingCollectionAccess

/**
 * The users collection, with the role the access functions read. A new user is a customer
 * unless the role is given, and only staff can change a role through the API: without that, a
 * customer could make themselves staff, since Payload lets a signed-in user update users.
 */
export const staffUsers: CollectionConfig = {
  slug: 'users',
  auth: true,
  fields: [
    {
      name: 'role',
      type: 'select',
      access: { create: isStaffField, update: isStaffField },
      defaultValue: 'customer',
      options: ['staff', 'customer'],
    },
  ],
}

type Collections = NonNullable<BillingPluginConfig['collections']>

/**
 * The plugin's `collections` option with `staffWrites` on payments, invoices and refunds. What
 * the spec passes is kept: a slug, an `extend`, and its own `access`, which wins per operation.
 */
export const withStaffWrites = (collections: Collections = {}): Collections => {
  const open = (option: Collections['payments']): Collections['payments'] => {
    const given = typeof option === 'string' ? { slug: option } : (option ?? {})
    return { ...given, access: { ...staffWrites, ...given.access } }
  }
  return {
    ...collections,
    invoices: open(collections.invoices),
    payments: open(collections.payments),
    refunds: open(collections.refunds),
  }
}
