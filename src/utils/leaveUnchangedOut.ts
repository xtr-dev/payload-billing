import type { FieldHook } from 'payload'

/** Whether two stored or sent dates name the same moment; two empty ones do too. */
export const sameMoment = (a: unknown, b: unknown): boolean => {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null)
  }
  return new Date(a as string).getTime() === new Date(b as string).getTime()
}

/**
 * Whether two values of a relationship field point at the same document, whether each is the
 * id (a number, or text) or the document itself; two empty ones do too.
 */
export const sameDocument = (a: unknown, b: unknown): boolean => {
  const id = (value: unknown): null | string => {
    const raw = value && typeof value === 'object' ? (value as { id?: unknown }).id : value
    return raw === null || raw === undefined || raw === '' ? null : String(raw as number | string)
  }
  return id(a) === id(b)
}

/** Whether two values hold the same JSON; for fields of the `json` type. */
export const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * A `beforeChange` field hook that takes a value out of an update that does not change it, so
 * that the update does not write it.
 *
 * Payload's update reads the document, runs the hooks and then writes every field, including
 * the ones the request did not send, with the values it read. A request that only meant to
 * save a note would so write back the status, the number or the payment link it read a moment
 * ago, over what another request stored in between: an invoice that was just marked paid
 * would be open again, without the date and the payment. With the unchanged values left out,
 * the database keeps what it has for them.
 *
 * This covers the request that overlaps another one. It cannot cover a document that was read
 * long ago and is sent back whole: Payload reads the stored document again for that update,
 * and against that reading the old values are a change the caller asks for.
 *
 * Not applied when the collection keeps drafts in versions: there Payload builds the version
 * it stores from this same data and needs every field in it.
 */
export const leaveUnchangedOut =
  (same: (a: unknown, b: unknown) => boolean = (a, b) => a === b): FieldHook =>
  ({ collection, field, operation, originalDoc, siblingData, value }) => {
    const name = (field as { name?: string }).name
    const keepsDrafts = typeof collection?.versions === 'object' && !!collection.versions.drafts
    if (operation === 'update' && name && originalDoc && !keepsDrafts && same(value, originalDoc[name])) {
      delete siblingData[name]
    }
    return undefined
  }
