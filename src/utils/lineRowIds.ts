import type { CollectionSlug, PayloadRequest } from 'payload'

import { refusal } from './refusal'

interface RowIdsArgs {
  /** Slug of the collection the array field belongs to. */
  collection: string
  /** Id of the document being updated; leave it out for a create. */
  documentId?: null | number | string
  /** Name of the top-level array field, used in the paths of the refusals and in the lookup. */
  field: string
  /** The rows of the request, as sent. A row that is not an object has no id to check. */
  rows: unknown[]
  /** The rows the document has now, when it is an update. */
  storedRows?: { id?: null | number | string }[] | null
}

/**
 * Refuses (HTTP 400, naming the row) a request whose array rows carry a row id that cannot be
 * stored: one id on two rows of the request, or, on Postgres and SQLite, an id that a row of
 * another document already has.
 *
 * Payload lets a caller choose the ids of array rows; the admin panel sends the stored ids
 * back and makes up new ones for added rows. Postgres and SQLite keep the rows of all
 * documents in one table with the id as its primary key, so an id in use makes the insert of
 * the rows fail. Payload replaces the rows of a document by deleting and inserting them, and
 * on SQLite without transactions that failure comes after the document was updated and its
 * old rows were deleted: the caller gets a 500 and the document is left without rows. Checked
 * here, before anything is written, such a request changes nothing.
 *
 * Only ids that the stored document does not have are looked up, in one query, so a save that
 * sends the stored rows back costs nothing. Two requests that introduce the same new id at
 * the same moment can both pass; the database's primary key still refuses the second, with
 * the consequences described above on a database without transactions.
 *
 * MongoDB stores the rows inside their document, where an id only has to be unique within
 * that document and a query for it would read every document of the collection. So there
 * only the first rule applies, and a row that carries the id of another document's row is
 * stored as it always was, without touching the other document.
 */
export const refuseRowIdsInUse = async (
  req: PayloadRequest,
  { collection, documentId, field, rows, storedRows }: RowIdsArgs,
): Promise<void> => {
  const indexById = new Map<string, number>()
  rows.forEach((row, index) => {
    const id: unknown = typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined
    if (id === undefined || id === null || id === '') {
      return
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      throw refusal(`${field}.${index}.id must be text`, { path: `${field}.${index}.id` })
    }
    if (indexById.has(String(id))) {
      throw refusal(
        `${field}.${index}.id is the row id of line ${indexById.get(String(id))! + 1} of this request as well. Leave the id out for a new line`,
        { path: `${field}.${index}.id` },
      )
    }
    indexById.set(String(id), index)
  })

  const stored = new Set((storedRows ?? []).map((row) => String(row.id)))
  const unknown = [...indexById.keys()].filter((id) => !stored.has(id))
  if (unknown.length === 0 || req.payload.db.name === 'mongoose') {
    return
  }

  const found = await req.payload.find({
    collection: collection as CollectionSlug,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    // A trashed document still holds its rows.
    trash: true,
    where: {
      and: [
        { [`${field}.id`]: { in: unknown } },
        ...(documentId === undefined || documentId === null ? [] : [{ id: { not_equals: documentId } }]),
      ],
    },
  })
  const owner = found.docs[0] as unknown as Record<string, unknown> | undefined
  if (!owner) {
    return
  }
  const ownerRows = Array.isArray(owner[field]) ? (owner[field] as { id?: unknown }[]) : []
  const taken = unknown.find((id) => ownerRows.some((row) => String(row.id) === id)) ?? unknown[0]
  const index = indexById.get(taken) ?? 0
  throw refusal(
    `${field}.${index}.id is the row id of a line of another document. Leave the id out for a new line`,
    { path: `${field}.${index}.id` },
  )
}
