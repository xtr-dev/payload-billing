import type { Access, CollectionConfig, Where } from 'payload'
import type { CollectionExtension } from '../plugin/config'

/**
 * The operations a consumer can override on a billing collection. `readVersions` only matters
 * to a host that turns on versions for the collection.
 */
export type BillingCollectionAccess = Partial<
  Pick<NonNullable<CollectionConfig['access']>, 'create' | 'delete' | 'read' | 'readVersions' | 'update'>
>

/**
 * Allows a request whose user signed in through the collection Payload uses for its admin
 * panel (`admin.user`, normally `users`). Anonymous requests and users of other auth
 * collections are denied. There is no role check: every user of that collection passes.
 *
 * It is the default for `read` on payments, invoices and refunds, and until 0.16.0 it was the
 * default for `create`, `update` and `delete` as well. Pass it as `access` to get that back:
 *
 * ```ts
 * const writes = { create: isAdminCollectionUser, update: isAdminCollectionUser, delete: isAdminCollectionUser }
 * billingPlugin({
 *   collections: { payments: { access: writes }, invoices: { access: writes }, refunds: { access: writes } },
 * })
 * ```
 *
 * Only do that when nobody but your staff can sign in to the admin collection. Where customers
 * register in it, this function cannot tell them from staff, and each of them could mark a
 * payment as succeeded or create a refund. Use a check on a role of your own there.
 */
export const isAdminCollectionUser: Access = ({ req }) =>
  !!req.user && req.user.collection === req.payload.config.admin.user

/**
 * The default for `create`, `update` and `delete`: nobody, through access control.
 *
 * A billing document records money. A payment that an API caller can set to `succeeded` marks
 * its invoice paid, and a refund that a caller can create pays money out. The plugin cannot
 * know who a host's staff are (on many sites customers sign up in the admin collection), so it
 * allows no write until the host names who may make one.
 *
 * Access control is only asked for a caller of the API: REST, GraphQL, the admin panel and the
 * Local API with `overrideAccess: false`. The plugin's own writes (webhooks, providers,
 * `refundPayment`, the sweeps and jobs) and the host's Local API calls override access and are
 * not affected.
 *
 * One function for all three operations and collections, so that the start-up message can tell
 * by identity whether a collection still has the default. Not exported from the package.
 */
export const refuseApiWrites: Access = () => false

/**
 * A query on a document, rewritten as a query on its versions. Payload keeps a version as
 * `{ parent: <document id>, version: { ...the document's fields } }`, and applies what
 * `readVersions` returns to that shape: `{ customer: { equals: 7 } }` has to become
 * `{ 'version.customer': { equals: 7 } }`, and a condition on `id` one on `parent`.
 */
const asVersionsQuery = (where: Where): Where =>
  Object.fromEntries(
    Object.entries(where).map(([key, value]) => {
      if (key === 'and' || key === 'or') {
        return [key, Array.isArray(value) ? value.map((part) => asVersionsQuery(part)) : value]
      }
      return [key === 'id' ? 'parent' : `version.${key}`, value]
    }),
  ) as Where

/**
 * The default for `readVersions`: whoever may read a document may read its versions, and
 * nobody else.
 *
 * Payload has no default of its own that would do: a collection without `readVersions` lets
 * every signed-in user read every version, users of other auth collections included, whatever
 * `read` says. The billing collections have no versions unless the host turns them on, and a
 * host that does expects the access it already set for the documents to cover their history.
 *
 * `read` is asked with the same arguments. An answer that is a query (staff read all, a
 * customer their own) is rewritten for the versions, so the caller gets the versions of the
 * documents that match it as they were when the version was stored.
 */
const readVersionsLikeRead =
  (read: Access): Access =>
  async (args) => {
    const result = await read(args)
    return typeof result === 'object' && result !== null ? asVersionsQuery(result) : result
  }

/**
 * Default access merged with the consumer's per-operation overrides (an override replaces only
 * the operation it names).
 */
export function resolveAccess(
  option: CollectionExtension | undefined,
): NonNullable<CollectionConfig['access']> {
  const access: NonNullable<CollectionConfig['access']> = {
    create: refuseApiWrites,
    delete: refuseApiWrites,
    read: isAdminCollectionUser,
    update: refuseApiWrites,
  }
  const overrides = typeof option === 'object' ? option.access : undefined
  for (const operation of ['create', 'delete', 'read', 'readVersions', 'update'] as const) {
    // An explicit undefined must keep the default: Payload treats a missing access function as
    // "any signed-in user", so spreading it over the default would silently reopen the operation.
    const override = overrides?.[operation]
    if (override !== undefined) {
      access[operation] = override
    }
  }
  // After the overrides: it follows the host's `read` when the host set one, and is itself
  // replaced by the host's `readVersions`.
  access.readVersions ??= readVersionsLikeRead(access.read as Access)
  return access
}
