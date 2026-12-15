import type { CollectionSlug, FieldHook } from 'payload'

import { sameDocument } from './leaveUnchangedOut'
import { refusal } from './refusal'
import { hostDecides, refuseWhenStale } from './staleSave'

type LinkRule = {
  /**
   * The field of the linked document that points back at a document of this collection, when
   * a document that already points at another one is refused. Left out, only reading counts.
   */
  backField?: 'invoice'
  /** The field this rule guards, which is also what the linked document is called in the refusal. */
  field: 'invoice' | 'payment'
  /** Slug of the collection the field points into. */
  targetSlug: string
  /** What a document of this collection is called in the refusal. */
  what: 'invoice' | 'payment'
}

/**
 * A `beforeValidate` field hook for the two fields that link an invoice and a payment to each
 * other. It refuses a link that a caller of the API (REST, GraphQL, the admin panel, the Local
 * API with `overrideAccess: false`) is not in a position to make:
 *
 * - to a document the caller cannot read. Payload is asked with the caller's own access, so
 *   whatever the host configured for the collection decides, and a document that does not
 *   exist gets the same answer as one that is hidden;
 * - from an invoice to a payment that belongs to another invoice already.
 *
 * The second rule has no counterpart on the payment. A payment may name an invoice that
 * records another payment: that is a second attempt to pay the invoice, it changes nothing on
 * the invoice until it succeeds, and what happens then is the plugin's rule for a second
 * payment, not this one.
 *
 * Without it, access to one collection reached into the other. Creating an invoice writes
 * the invoice into the payment it names, with the plugin's own rights, so anyone allowed to
 * create invoices could take a payment away from the invoice it was collected for by sending
 * its id.
 *
 * Sending back the link the document has is no change and is not checked. The host's own
 * code, and an update the host allowed through the request's context (see `hostDecides`),
 * links what it wants.
 */
export const refuseLinkCallerMayNotMake =
  ({ backField, field, targetSlug, what }: LinkRule): FieldHook =>
  async (args) => {
    const { operation, originalDoc, req, value } = args
    if ((operation !== 'create' && operation !== 'update') || value === undefined || value === null || value === '') {
      return undefined
    }
    if (sameDocument(value, (originalDoc as Record<string, unknown> | undefined)?.[field]) || hostDecides(args)) {
      return undefined
    }
    refuseWhenStale(what, args)

    const id: unknown = typeof value === 'object' ? (value as { id?: unknown }).id : value
    const unreadable = refusal(`This ${field} does not exist, or you are not allowed to read it, so the ${what} cannot be linked to it`, {
      path: field,
    })
    if (typeof id !== 'string' && typeof id !== 'number') {
      throw unreadable
    }
    let target: null | Record<string, unknown>
    try {
      target = (await req.payload.findByID({
        id,
        // The slug is configurable, so it is not one of the generated collection slugs.
        collection: targetSlug as CollectionSlug,
        depth: 0,
        disableErrors: true,
        overrideAccess: false,
        req,
      })) as null | Record<string, unknown>
    } catch {
      // An id of the wrong shape for the collection fails in the database; to the caller it
      // is a document that does not exist.
      target = null
    }
    if (!target) {
      throw unreadable
    }

    const back = backField ? target[backField] : undefined
    const own: unknown = (originalDoc as Record<string, unknown> | undefined)?.id
    if (back !== null && back !== undefined && back !== '' && !(own !== undefined && sameDocument(back, own))) {
      throw refusal(`This ${field} belongs to another ${what}. Remove it there first, or link it from your own code (Local API).`, {
        path: field,
      })
    }
    return undefined
  }
