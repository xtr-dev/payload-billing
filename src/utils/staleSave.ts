import type { FieldHook } from 'payload'

import { refusal } from './refusal'

/**
 * The context key with which the host's own code, calling the Local API with
 * `overrideAccess: false`, lets an update take an invoice out of `paid`, or a payment out of
 * `succeeded`, `partially_refunded` or `refunded` (`context: { billingAllowStatusBack: true }`).
 * Callers of REST and GraphQL cannot set a context; they show that they have seen the document
 * as it is by sending its `updatedAt` along.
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

/**
 * The `updatedAt` an update sends along, compared with the stored one: 'older' for a save made
 * from a copy of the document that has been changed since, 'current' for one made from the
 * document as it is, 'none' when the update sends no `updatedAt` (or one that is not a date)
 * or the stored document has none.
 *
 * Payload leaves a submitted `updatedAt` in the data until just before the write, where it
 * replaces it with the moment of the write, so the hooks can read what the client sent. The
 * admin panel's edit form sends it with every save: `updatedAt` is a hidden field of the form.
 */
const sentVersion = (args: SaveArgs): 'current' | 'none' | 'older' => {
  if (restoring(args)) {
    return 'none'
  }
  const sent = moment((args.data as Record<string, unknown> | undefined)?.updatedAt)
  const stored = moment((args.originalDoc as Record<string, unknown> | undefined)?.updatedAt)
  if (Number.isNaN(sent) || Number.isNaN(stored)) {
    return 'none'
  }
  return sent < stored ? 'older' : 'current'
}

/**
 * A `beforeValidate` field hook that refuses an update by a caller of the API which was made
 * from an older copy of the document than the stored one: a form that was opened, left open
 * while a payment arrived, and saved afterwards. Such a save would write every field back as
 * it was when the form was opened, the old status among them. Answered with a 409; nothing is
 * written.
 *
 * Only a save that says which copy it was made from can be judged: one without `updatedAt` is
 * not refused here. The host's own code (Local API, which overrides access by default) is
 * never refused; that is also how the plugin's own writes after a payment or refund go
 * through.
 */
export const refuseStaleSave =
  (what: 'invoice' | 'payment'): FieldHook =>
  (args) => {
    if (args.operation !== 'update' || !forApiCaller(args) || sentVersion(args) !== 'older') {
      return undefined
    }
    const stored = new Date(moment((args.originalDoc as Record<string, unknown>).updatedAt)).toISOString()
    throw refusal(
      `This ${what} was changed after you opened it (last change: ${stored}). Reload it and make your change again.`,
      { status: 409 },
    )
  }

/**
 * Whether an update may take a document out of a status that records money received, or empty
 * what was recorded with it. It may when it comes from the host's own code, when the host
 * allowed it for this update (see {@link ALLOW_STATUS_BACK}), or when the caller sent the
 * `updatedAt` of the document as it is stored, which shows the change was decided on the
 * current document. An update that sends no `updatedAt` may have been put together from an
 * older copy, with the old status merely carried along, and may not.
 */
export const mayUndoSettlement = (args: SaveArgs): boolean =>
  !forApiCaller(args) ||
  (args.context as Record<string, unknown> | undefined)?.[ALLOW_STATUS_BACK] === true ||
  sentVersion(args) === 'current'

/** The refusal for an update that {@link mayUndoSettlement} does not let through. */
export const settlementKept = (what: 'invoice' | 'payment', status: string, change: string) =>
  refusal(
    `The ${what} is ${status}: ${change} needs the ${what} as it is now. Send its current \`updatedAt\` along with the change.`,
    { status: 400 },
  )
