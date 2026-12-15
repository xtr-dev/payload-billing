import type { CollectionAfterChangeHook, CollectionAfterOperationHook, CollectionBeforeOperationHook, CollectionSlug, FieldHook } from 'payload'

import { refusal } from './refusal'
import { writeDocumentFields } from './sequence'

/**
 * The context key with which the host's own code, calling the Local API with
 * `overrideAccess: false`, lets an update take an invoice out of `paid`, or a payment out of
 * `succeeded`, `partially_refunded` or `refunded` (`context: { billingAllowStatusBack: true }`).
 * The same key lets such an update change the `invoice` or `amount` of a collected payment, or
 * set a payment whose refunds cover it back to `succeeded`.
 * Callers of REST and GraphQL cannot set a context; they show that they have seen the document
 * as it is by sending its `updatedAt` along, which is enough to leave a status but not for
 * those other changes.
 */
const ALLOW_STATUS_BACK = 'billingAllowStatusBack'

type SaveArgs = Pick<Parameters<FieldHook>[0], 'context' | 'data' | 'operation' | 'originalDoc' | 'overrideAccess' | 'req'>

/** A date as milliseconds, or NaN for anything that is not a date. */
const moment = (value: unknown): number =>
  value instanceof Date ? value.getTime() : typeof value === 'string' && value !== '' ? Date.parse(value) : Number.NaN

/** True for a caller of the API: REST, GraphQL, the admin panel, the Local API with `overrideAccess: false`. */
const forApiCaller = ({ overrideAccess }: SaveArgs): boolean => overrideAccess !== true

/**
 * True while Payload restores a version. The data of that update is the old version, with the
 * old `updatedAt` in it: it says nothing about what the caller has seen.
 */
const restoring = ({ req }: SaveArgs): boolean => Boolean((req?.context as Record<string, unknown> | undefined)?.isRestoringVersion)

/** The `updatedAt` each update was sent, per request: by document id, or under `*` for an update of many. */
const sentUpdatedAtNotes = new WeakMap<object, Map<string, unknown>>()

/**
 * A collection `beforeOperation` hook that notes the `updatedAt` an update was sent, before
 * Payload has touched the data.
 *
 * A field hook cannot tell this from its data. Payload completes the data of an update from
 * the stored document, field by field and all fields at once: by the time a second hook of a
 * field runs, `updatedAt` holds the stored value when the caller sent none, and an update
 * without `updatedAt` would look like one that carries the current one.
 *
 * The note is kept per request and document id. An update of many documents has one note for
 * all of them; an update of one document inside it (a hook that writes another invoice) has
 * its own.
 */
export const noteSentUpdatedAt: CollectionBeforeOperationHook = ({ args, operation, req }) => {
  if (operation !== 'update') {
    return args
  }
  const { data, id } = args as { data?: Record<string, unknown>; id?: number | string }
  const many = id === undefined
  const notes = (many ? undefined : sentUpdatedAtNotes.get(req)) ?? new Map<string, unknown>()
  sentUpdatedAtNotes.set(req, notes)
  notes.set(many ? '*' : String(id), data?.updatedAt)
  return args
}

/** What {@link noteSentUpdatedAt} noted for the update a field hook runs in; nothing without a note. */
const sentUpdatedAt = ({ originalDoc, req }: SaveArgs): unknown => {
  const notes = req ? sentUpdatedAtNotes.get(req) : undefined
  const id = String((originalDoc as Record<string, unknown> | undefined)?.id)
  return notes?.has(id) ? notes.get(id) : notes?.get('*')
}

/**
 * The `updatedAt` an update sends along, compared with the stored one: 'current' when the two
 * name the same moment, 'other' when they differ in either direction, 'none' when the update
 * sends no `updatedAt` (or one that is not a date) or the stored document has none.
 *
 * Only an equal value shows that the save was made from the document as it is stored. "Not
 * older than the stored one" would not: every server stamps `updatedAt` with its own clock, so
 * a payment stored by a server whose clock is behind leaves an `updatedAt` that is older than
 * the one a form was opened with, and a value a client made up (a date in the future) is newer
 * than anything stored. Both would pass as current. Equality does not depend on the order of
 * the clocks: a write changes the stored value (see {@link keepUpdatedAtMoving}), and a copy
 * from before that write no longer matches.
 *
 * The two are compared as moments, to the millisecond, which is what every database stores
 * and the API answers with. So the notation does not matter: another time zone offset, or
 * digits beyond the milliseconds, name the same moment.
 *
 * The admin panel's edit form sends `updatedAt` with every save: it is a hidden field of the
 * form. What was sent is read from the note {@link noteSentUpdatedAt} made, not from the data
 * a field hook is given (see there).
 */
const sentVersion = (args: SaveArgs): 'current' | 'none' | 'other' => {
  if (restoring(args)) {
    return 'none'
  }
  const sent = moment(sentUpdatedAt(args))
  const stored = moment((args.originalDoc as Record<string, unknown> | undefined)?.updatedAt)
  if (Number.isNaN(sent) || Number.isNaN(stored)) {
    return 'none'
  }
  return sent === stored ? 'current' : 'other'
}

/**
 * Refuses an update by a caller of the API which was made from another copy of the document
 * than the stored one: a form that was opened, left open while a payment arrived, and saved
 * afterwards. Such a save would write every field back as it was when the form was opened, the
 * old status among them. Answered with a 409; nothing is written. An `updatedAt` the document
 * never had (a made-up or cached value) gets the same answer: it does not show which copy the
 * save was made from either.
 *
 * Only a save that says which copy it was made from can be judged: one without `updatedAt` is
 * not refused here. The host's own code (Local API, which overrides access by default) is
 * never refused; that is also how the plugin's own writes after a payment or refund go
 * through.
 *
 * Every `beforeValidate` field hook that can refuse an update calls this before its own rule.
 * Payload runs the hooks of all fields at the same time and answers with whichever refusal
 * comes first, so a rule that only one field checked would lose to another field's refusal
 * now and then: a form from before a failed save, whose number is no longer the stored one,
 * was told "the number cannot be changed" where "reload it" is what helps. With the check in
 * front of every rule the stale save is the answer whichever hook gets there first.
 */
export const refuseWhenStale = (what: 'invoice' | 'payment', args: SaveArgs): void => {
  if (args.operation !== 'update' || !forApiCaller(args) || sentVersion(args) !== 'other') {
    return
  }
  const stored = new Date(moment((args.originalDoc as Record<string, unknown>).updatedAt)).toISOString()
  throw refusal(
    `This ${what} was changed after you opened it (last change: ${stored}). Reload it and make your change again.`,
    { status: 409 },
  )
}

/** {@link refuseWhenStale} as a `beforeValidate` field hook of its own. */
export const refuseStaleSave =
  (what: 'invoice' | 'payment'): FieldHook =>
  (args) => {
    refuseWhenStale(what, args)
    return undefined
  }

/**
 * Whether the host allowed this one update to change what a collected payment recorded (see
 * {@link ALLOW_STATUS_BACK}), or the update comes from the host's own code, which is never
 * held to these rules.
 */
export const hostDecides = (args: SaveArgs): boolean =>
  !forApiCaller(args) || (args.context as Record<string, unknown> | undefined)?.[ALLOW_STATUS_BACK] === true

/**
 * Whether an update may take a document out of a status that records money received, or empty
 * what was recorded with it. It may when it comes from the host's own code, when the host
 * allowed it for this update (see {@link ALLOW_STATUS_BACK}), or when the caller sent the
 * `updatedAt` of the document as it is stored, which shows the change was decided on the
 * current document. An update that sends no `updatedAt` may have been put together from an
 * older copy, with the old status merely carried along, and may not.
 */
export const mayUndoSettlement = (args: SaveArgs): boolean => hostDecides(args) || sentVersion(args) === 'current'

/**
 * The refusal for an update that {@link mayUndoSettlement} does not let through. It says how
 * the caller shows that the change was decided on the document as it is. A stored document
 * without a readable `updatedAt` (a MongoDB document whose field was removed by hand) has no
 * value to send: there the way out is any other save first, which gives it one.
 */
export const settlementKept = (what: 'invoice' | 'payment', status: string, change: string, args: SaveArgs) => {
  const hasUpdatedAt = !Number.isNaN(moment((args.originalDoc as Record<string, unknown> | undefined)?.updatedAt))
  return refusal(
    `The ${what} is ${status}, and ${change} needs the ${what} as it is now. ` +
      (hasUpdatedAt
        ? 'Send its current `updatedAt` along with the change.'
        : `This ${what} has no \`updatedAt\` to send. Save another change to it first (a note or a description), which gives it one, ` +
          'and send that `updatedAt` along with this change.'),
    { status: 400 },
  )
}

/**
 * A collection `afterChange` hook that makes sure an update leaves the document with another
 * `updatedAt` than it had, and a later one.
 *
 * Payload stamps an update with the clock of the server that runs it. Two writes within one
 * millisecond get the same value, and a server whose clock is behind another's stamps its
 * write with a moment before the one that is stored. A form that was opened before such a
 * write would then still hold the stored `updatedAt`, or one that a later write comes to
 * repeat, and its save would count as made from the current document (see `sentVersion`).
 * So when the new value is not later than the one the update read, it is replaced by that one
 * plus a millisecond, in the database and in the document the update answers with.
 */
export const keepUpdatedAtMoving =
  (collection: CollectionSlug): CollectionAfterChangeHook =>
  async ({ doc, operation, previousDoc, req }) => {
    const document = doc as Record<string, unknown>
    const before = moment((previousDoc as Record<string, unknown> | undefined)?.updatedAt)
    const after = moment(document.updatedAt)
    if (operation !== 'update' || Number.isNaN(before) || Number.isNaN(after) || after > before) {
      return doc
    }
    const updatedAt = new Date(before + 1).toISOString()
    await writeDocumentFields(req.payload, req, { id: document.id as number | string, collection, dates: { updatedAt } })
    document.updatedAt = updatedAt
    return doc
  }

/**
 * A collection `afterOperation` hook that makes a create or an update answer with the document
 * as it is stored when every hook has run, when that is no longer the document Payload wrote.
 *
 * The answer of a save is what the admin panel's form holds from then on, and it sends that
 * `updatedAt` with the next save. Payload answers with the document as its own write left it.
 * A hook that writes the same document after that (a host's `afterChange` hook that stores a
 * computed value or a sync marker) moves the stored `updatedAt` on, and the form's next save
 * would be refused as made from an older copy, although nobody else touched the document:
 * every save after the first, until the page is reloaded.
 *
 * So the stored `updatedAt` is read here, inside the request's transaction where there is one.
 * When it is the one Payload answered with, which is the usual case, nothing else happens.
 * Otherwise the document is read again as a whole, the way the caller would read it, and that
 * is the answer. The whole document and not only its `updatedAt`: the later write can also be
 * another request's (a payment that marked the invoice paid a moment after this save wrote),
 * and an answer that paired the old status with the new `updatedAt` would let the form put
 * that old status back as if it had been decided on the invoice as it is now.
 *
 * When the second read fails or the caller may not read the document, the answer stays as it
 * is: the save itself has succeeded.
 */
export const answerWithStoredDocument =
  (collection: CollectionSlug): CollectionAfterOperationHook =>
  async ({ args, operation, req, result }) => {
    const single = operation === 'create' || operation === 'updateByID'
    const answered: unknown[] = single ? [result] : operation === 'update' ? ((result as { docs?: unknown[] } | null)?.docs ?? []) : []
    const documents = answered.filter(
      (doc): doc is { id: number | string; updatedAt: unknown } =>
        typeof doc === 'object' && doc !== null && 'id' in doc && 'updatedAt' in doc,
    )
    if (documents.length === 0) {
      return result
    }
    const read = args as { depth?: number; overrideAccess?: boolean; populate?: never; select?: never; showHiddenFields?: boolean }
    let replaced = result
    try {
      const { docs: stored } = await req.payload.db.find({
        collection,
        limit: documents.length,
        pagination: false,
        req,
        select: { updatedAt: true },
        where: { id: { in: documents.map((doc) => doc.id) } },
      })
      const storedAt = new Map(stored.map((doc) => [String(doc.id), moment((doc as Record<string, unknown>).updatedAt)]))
      for (const doc of documents) {
        const updatedAt = storedAt.get(String(doc.id))
        if (updatedAt === undefined || Number.isNaN(updatedAt) || updatedAt === moment(doc.updatedAt)) {
          continue
        }
        const current: unknown = await req.payload.findByID({
          id: doc.id,
          collection,
          depth: read.depth,
          disableErrors: true,
          overrideAccess: read.overrideAccess === true,
          populate: read.populate,
          req,
          select: read.select,
          showHiddenFields: read.showHiddenFields,
          user: req.user,
        })
        if (!current || typeof current !== 'object') {
          continue
        }
        if (single) {
          replaced = current as typeof result
        } else {
          const docs = (result as { docs: unknown[] }).docs
          docs[docs.indexOf(doc)] = current
        }
      }
    } catch {
      // The answer stays the document of the operation's own write.
    }
    return replaced
  }
