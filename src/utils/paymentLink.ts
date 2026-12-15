import type { CollectionSlug, FieldHook, PayloadRequest } from 'payload'

import { getTransactionID } from '@xtr-dev/payload-tx'

import { sameDocument } from './leaveUnchangedOut'
import { createContextLogger } from './logger'
import { refusal } from './refusal'
import { replaceRelationship, replaceTextWithMore } from './sequence'
import { hostDecides, refuseWhenStale } from './staleSave'
import { isRetryableTransactionError, LOST_TO_ANOTHER_REQUEST } from './transientError'

/**
 * A payment is the payment of at most one invoice.
 *
 * An invoice and a payment point at each other: `invoice.payment` is the payment the invoice
 * records as the one that paid it, `payment.invoice` is the invoice the payment was made for.
 * Several payments may point at one invoice (a second attempt after a failed one), and the
 * invoice records one of them. The other direction is what this file keeps: one payment is
 * never recorded by two invoices. Without that, marking a second invoice paid with a payment
 * that already paid another one shows money twice that arrived once.
 *
 * The rule is kept as one implication, with the payment's own `invoice` field as the single
 * place that says whose payment it is:
 *
 *     an invoice records a payment  =>  that payment points at that invoice
 *
 * A payment has one `invoice`, so at most one invoice can record it. Two things follow, and
 * they are all there is to enforce:
 *
 * 1. An invoice that starts to record a payment (on create, or when an update changes its
 *    `payment`) is written into that payment first, and only when the payment points nowhere
 *    or at this invoice already. A payment that another invoice records is refused.
 * 2. A payment's `invoice` is not emptied or changed while an invoice records the payment.
 *    Whoever wants to move a payment takes it off the invoice first (`invoice.payment`), which
 *    leaves the invoice's status alone.
 *
 * The rule is about the data, not about who asks, so it holds for REST, GraphQL, the admin
 * panel and the host's own code through the Local API alike. What stays different per caller
 * is older than this rule: a caller of the API cannot give an invoice a payment that points
 * at another invoice at all, while the host's code may take such a payment over as long as
 * that other invoice does not record it.
 *
 * Two requests at the same moment are told apart by the database, not by what each of them
 * read: every change of `payment.invoice` is one statement that only applies while the payment
 * still points where the request found it and has not been written since
 * ({@link replaceRelationship}). Of two invoices that reach for one payment, one gets it and
 * the other is answered 409. That holds with and without transactions.
 *
 * The host's takeover needs more than that, because the question it depends on (does the
 * other invoice record the payment?) is answered by the invoices, while the payment is what
 * gets written. An invoice the payment already points at can start to record it between the
 * takeover's look at the invoices and its write, without `payment.invoice` changing at all.
 * So both sides mark the payment itself, with a statement that gives it an `updatedAt` later
 * than any it had, and each side orders its steps around its mark:
 *
 * - The takeover marks the payment first, asks the invoices after that, and moves the payment
 *   with a statement that only applies while its mark is still the payment's `updatedAt`.
 * - An invoice that starts to record a payment is stored first and marks the payment after
 *   that, with a statement that only applies while the payment points at the invoice.
 *
 * A takeover that marked the payment after the invoice did finds the invoice recording it
 * and is refused. One that marked it before finds its mark replaced when it comes to move
 * the payment, or has moved the payment already, in which case the invoice's statement does
 * not apply and the invoice gives the payment up again. Either way the database has applied
 * the statements in one order, and one of the two requests has the payment.
 *
 * The invoice and the payment are two documents, so the rule also depends on both writes
 * sharing one fate. A request can lose its database transaction halfway: MongoDB ends a
 * transaction that writes a document another transaction wrote, and Payload takes the
 * transaction off the request when an operation with that request fails. What was written
 * before is undone then, and what the request writes afterwards is stored on its own. An
 * update of many invoices goes on with its other invoices after one of them failed, so this
 * is not a rare corner there. Three things keep the rule through it:
 *
 * - A payment that could not be read is never taken for a payment that does not exist. The
 *   invoice fails instead of being stored without its link.
 * - After an update has stored an invoice, the payment is marked once more, which only
 *   applies while it points at that invoice, as the request sees it then. When it does not,
 *   the link was undone, the invoice was stored outside the transaction that holds the link,
 *   or the host's code took the payment over in between: the payment is taken off the
 *   invoice again and the update fails.
 * - A new invoice whose link fails is not kept: it goes with the request's transaction, or is
 *   removed where there is none. That includes a link that was written in a transaction the
 *   request lost before the invoice's create was done.
 *
 * Documents from before this rule can break it: an earlier version did not write an invoice
 * into the payment it was marked paid with on an update. The checks below therefore also ask
 * the invoices themselves whether one of them records the payment, and the upgrade step
 * `linkRecordedPayments` writes the missing links.
 */

const linkRefusal = (message: string, path: 'invoice' | 'payment', status = 400) => refusal(message, { path, status })

/**
 * The answer for a request whose transaction the database ended for another request's, or
 * that lost it for that reason. Nothing of the document is stored, and the same request sent
 * again is judged by what the other one stored.
 */
const lostToAnotherRequest = () =>
  Object.assign(refusal('Another request changed this document at the same moment. Try again.', { status: 503 }), {
    [LOST_TO_ANOTHER_REQUEST]: true,
  })

/** The id a relationship value holds, whether it is the id or the document; `null` when it is empty. */
const idOf = (value: unknown): null | number | string => {
  const raw: unknown = value && typeof value === 'object' ? (value as { id?: unknown }).id : value
  return typeof raw === 'number' || (typeof raw === 'string' && raw !== '') ? raw : null
}

/** A date as milliseconds, or NaN for anything that is not a date. */
const moment = (value: unknown): number =>
  value instanceof Date ? value.getTime() : typeof value === 'string' && value !== '' ? Date.parse(value) : Number.NaN

/**
 * What an invoice's `beforeValidate` hook found the payment pointing at, for the step that
 * writes the link later in the same operation. The link is written against this reading and
 * not against a later one: a payment that another invoice reached for in between no longer
 * points where this request found it, and is not taken away from that invoice by a second
 * look.
 *
 * Kept per request, invoice and payment. One request can hold several invoices that name the
 * same payment (an update of many), and each of them is judged by its own reading. A new
 * invoice has no id before it is stored and is noted under `new`.
 */
const foundPointingAt = new WeakMap<PayloadRequest, Map<string, { invoice: null | number | string }>>()

const NEW_INVOICE = 'new'

const readingKey = (invoice: number | string, paymentId: number | string): string => `${String(invoice)}:${String(paymentId)}`

/**
 * The same reading, handed to the payment's own update that writes the link, with the
 * `updatedAt` the invoice's operation gave the payment as its mark: the update's hooks write
 * the link only while the payment still points there and still carries that mark.
 */
const expectedPointingAt = new WeakMap<PayloadRequest, Map<string, { invoice: null | number | string; mark: string }>>()

/** Per request and payment: the last invoice that is writing itself into the payment, see `linkInTurn`. */
const linkTurns = new WeakMap<PayloadRequest, Map<string, Promise<void>>>()

/**
 * Per request and payment: the invoice of this request that wrote itself into the payment,
 * and whether that invoice has been stored since. An update of many invoices gives each of
 * them the same payment; the ones after the first are told so, and none of them takes the
 * payment from an invoice of the same request that is still on its way to the database.
 */
const givenInRequest = new WeakMap<PayloadRequest, Map<string, { invoice: number | string; stored: boolean }>>()

/**
 * Per request and invoice: the payment an update wrote the invoice into, and the transaction
 * the request had at that moment, until the invoice is stored.
 */
const linkedByUpdate = new WeakMap<PayloadRequest, Map<string, { payment: number | string; transaction: number | string | undefined }>>()

/** How often an invoice tries to mark its payment while other requests keep writing that payment, see `markRecorded`. */
const MARK_ATTEMPTS = 5

/** An `updatedAt` for a payment that is later than the one it was read with, and not earlier than now. */
const laterThan = (read: number): string => new Date(Number.isNaN(read) ? Date.now() : Math.max(Date.now(), read + 1)).toISOString()

/** Per request and payment: the transaction a new invoice was about to be stored in, see `linkNewInvoice`. */
const createdIn = new WeakMap<PayloadRequest, Map<string, number | string | undefined>>()

/** The payments a request is storing right now, see {@link PaymentLinks.whileStoring}. */
const beingStored = new WeakMap<PayloadRequest, Set<string>>()

const notes = <T>(map: WeakMap<PayloadRequest, Map<string, T>>, req: PayloadRequest): Map<string, T> => {
  const noted = map.get(req) ?? new Map<string, T>()
  map.set(req, noted)
  return noted
}

/** The fields of a stored invoice that undoing a link reads. */
interface StoredInvoice {
  id: number | string
  number?: unknown
  paidAt?: unknown
  payment?: unknown
  status?: unknown
}

interface PaymentLinks {
  /**
   * For the `afterChange` hook of an updated invoice, once everything the update writes to
   * the invoice is stored: marks the payment the update wrote the invoice into, which only
   * works while that payment points at the invoice. When it does not, the payment is taken
   * off the invoice again and the update fails.
   */
  confirmLinkedPayment: (req: PayloadRequest, stored: StoredInvoice, previous: StoredInvoice | undefined) => Promise<void>
  /**
   * `beforeChange` hook of `invoice.payment`, after the hook that leaves an unchanged value
   * out: writes the invoice into the payment an update starts to record.
   */
  invoiceLinksPayment: FieldHook
  /** `beforeValidate` hook of `invoice.payment`: refuses a payment that is another invoice's. */
  invoiceMayRecordPayment: FieldHook
  /**
   * For the `afterChange` hook of a new invoice, which has its id only now: writes the invoice
   * into the payment it records. When that fails the request fails, and the invoice is not
   * kept: with a transaction it goes with the request, without one it is removed.
   */
  linkNewInvoice: (req: PayloadRequest, invoice: { id: number | string; payment?: unknown }) => Promise<void>
  /**
   * Whether the running update of this payment is the one an invoice's operation makes to
   * write itself into the payment. That update changes where the payment points and nothing
   * else, and the invoice's operation is still at work around it.
   */
  linking: (req: PayloadRequest, paymentId: number | string) => boolean
  /** `beforeValidate` hook of `payment.invoice`: a payment stays with the invoice that records it. */
  paymentKeepsRecordingInvoice: FieldHook
  /**
   * `beforeChange` hook of `payment.invoice`, after the hook that leaves an unchanged value
   * out: makes a change of the field the one conditional statement described above.
   */
  paymentPointsElsewhere: FieldHook
  /**
   * Runs `work` for a payment this request has just stored. An invoice that is settled inside
   * it finds the payment pointing at it already, and does not write the payment a second time:
   * the answer of the payment's own save would otherwise carry an `updatedAt` that is no
   * longer the stored one.
   */
  whileStoring: <T>(req: PayloadRequest, paymentId: number | string, work: () => Promise<T>) => Promise<T>
}

/** The hooks that keep a payment with one invoice, for the two collections of a plugin instance. */
export const paymentLinks = ({ invoicesSlug, paymentsSlug }: { invoicesSlug: string; paymentsSlug: string }): PaymentLinks => {
  /**
   * The payment, or `null` when there is none with this id.
   *
   * A read that failed says nothing about whether the payment exists. Two failures are told
   * apart from "not there", because the caller would otherwise go on and store an invoice
   * whose payment was never asked: the database ended the request's transaction (MongoDB,
   * for another request that wrote the same document), and the request lost its transaction
   * to this read (Payload rolls it back when an operation with the request fails).
   */
  const readPayment = async (req: PayloadRequest, id: number | string): Promise<null | Record<string, unknown>> => {
    const transaction = await getTransactionID(req.payload, req)
    try {
      return (await req.payload.findByID({
        id,
        // The slug is configurable, so it is not one of the generated collection slugs.
        collection: paymentsSlug as CollectionSlug,
        depth: 0,
        disableErrors: true,
        req,
      })) as null | Record<string, unknown>
    } catch (error) {
      if (isRetryableTransactionError(error)) {
        throw lostToAnotherRequest()
      }
      if (transaction !== undefined && (await getTransactionID(req.payload, req)) !== transaction) {
        throw error
      }
      // What is left is an id of the wrong shape for the collection, which fails in the
      // database; the relationship's own validation answers for it.
      return null
    }
  }

  /**
   * Whether an invoice other than `except` records the payment. Asked of the invoices
   * themselves, with the plugin's own rights and including invoices in the trash, which can
   * be restored: the payment's `invoice` field does not tell for documents from before the
   * rule.
   */
  const recordedElsewhere = async (req: PayloadRequest, paymentId: number | string, except: null | number | string | undefined): Promise<boolean> => {
    const { docs } = await req.payload.find({
      collection: invoicesSlug as CollectionSlug,
      depth: 0,
      limit: 1,
      pagination: false,
      req,
      select: {},
      trash: true,
      where: {
        and: [{ payment: { equals: paymentId } }, ...(except === null || except === undefined ? [] : [{ id: { not_equals: except } }])],
      },
    } as never)
    return docs.length > 0
  }

  const anotherInvoices = () =>
    linkRefusal(
      'This payment is the payment of another invoice, and a payment can be the payment of one invoice only. Remove it from that invoice first.',
      'payment',
    )

  const givenTwice = () =>
    linkRefusal(
      'This request gives this payment to more than one invoice, and a payment can be the payment of one invoice only. Another invoice of this request has it.',
      'payment',
    )

  /**
   * The note of this request having written another invoice than `own` into the payment,
   * when `pointsAt` still is that invoice; `undefined` otherwise.
   */
  const givenToAnotherHere = (req: PayloadRequest, paymentId: number | string, pointsAt: null | number | string, own: null | number | string) => {
    const given = givenInRequest.get(req)?.get(String(paymentId))
    return given !== undefined && sameDocument(given.invoice, pointsAt) && !(own !== null && sameDocument(given.invoice, own)) ? given : undefined
  }

  const linkedAtTheSameMoment = (path: 'invoice' | 'payment') =>
    linkRefusal('Another request changed the link between this payment and its invoice at the same moment. Read both again before you try again.', path, 409)

  const invoiceMayRecordPayment: FieldHook = async (args) => {
    const { operation, originalDoc, req, value } = args
    const paymentId = idOf(value)
    const own = idOf((originalDoc as Record<string, unknown> | undefined)?.id)
    if ((operation !== 'create' && operation !== 'update') || paymentId === null) {
      return undefined
    }
    if (sameDocument(value, (originalDoc as Record<string, unknown> | undefined)?.payment)) {
      return undefined
    }
    refuseWhenStale('invoice', args)
    const payment = await readPayment(req, paymentId)
    if (!payment) {
      return undefined
    }
    const pointsAt = idOf(payment.invoice)
    const elsewhere = pointsAt !== null && !(own !== null && sameDocument(pointsAt, own))
    // An invoice of this same request has the payment: an update of many invoices that names
    // one payment for all of them. No other request is involved and nothing is to be removed
    // elsewhere, so a refusal says what the request did. While that invoice is not stored
    // yet, nobody takes the payment from it, the host's code included.
    const givenHere = givenToAnotherHere(req, paymentId, pointsAt, own)
    if (givenHere && !givenHere.stored) {
      throw givenTwice()
    }
    // A payment that points at another invoice is that invoice's attempt at least. A caller
    // of the API does not take it over; the host's code may, unless that invoice records it.
    if (elsewhere && !hostDecides(args)) {
      throw givenHere ? givenTwice() : linkRefusal('This payment belongs to another invoice. Remove it there first.', 'payment')
    }
    if (await recordedElsewhere(req, paymentId, own)) {
      throw givenHere ? givenTwice() : anotherInvoices()
    }
    notes(foundPointingAt, req).set(readingKey(own ?? NEW_INVOICE, paymentId), { invoice: pointsAt })
    return undefined
  }

  /**
   * Writes `invoiceId` into the payment. Returns without a write for a payment that does not
   * exist, which only a database without foreign keys lets an invoice point at.
   *
   * In two steps, both conditional on the payment pointing where this operation found it:
   *
   * 1. The payment is written as it is, with a new `updatedAt`. That fails without an error
   *    when the payment points elsewhere by now, which is the ordinary way to lose against
   *    another invoice. Where the request has a transaction the payment is this request's
   *    from here on: Postgres holds the row, MongoDB ends any other transaction that writes
   *    it. And a request that is moving the payment elsewhere at this moment, which read it
   *    before this invoice recorded it, finds it changed in its own conditional statement.
   * 2. When the payment has to point at another invoice than before, its own update writes
   *    that, so its hooks run as for any other change of a payment, the host's among them.
   *
   * The first step is what keeps the second from failing inside a transaction. Payload ends
   * a request's transaction when an operation in it fails; in an update of many invoices the
   * invoices after the failed one would then be written outside of it.
   */
  const link = async (req: PayloadRequest, paymentId: number | string, invoiceId: number | string, isNew: boolean): Promise<void> => {
    const key = readingKey(isNew ? NEW_INVOICE : invoiceId, paymentId)
    const found = foundPointingAt.get(req)?.get(key)
    foundPointingAt.get(req)?.delete(key)
    const payment = await readPayment(req, paymentId)
    if (!payment) {
      createContextLogger(req.payload, 'Invoices Collection').warn(
        `Invoice ${invoiceId} points at payment ${paymentId}, which does not exist; no payment was linked back`,
      )
      return
    }
    const pointsAt = idOf(payment.invoice)
    // Another invoice of this request has taken the payment since this one looked. Also for
    // the host's code, which may otherwise take a payment over from an invoice that does not
    // record it: that invoice may not be stored yet, or may have been stored in between.
    const givenHere = givenToAnotherHere(req, paymentId, pointsAt, invoiceId)
    if (givenHere && (!found || !sameDocument(found.invoice, pointsAt) || !givenHere.stored || (await recordedElsewhere(req, paymentId, invoiceId)))) {
      throw givenTwice()
    }
    // Without a reading of this operation's own (a hook of the host put the payment into the
    // data after validation) the payment is judged as it is now, and only one that points
    // nowhere or here is linked: nothing has shown that it may be taken from another invoice.
    if (!found) {
      if (pointsAt !== null && !sameDocument(pointsAt, invoiceId)) {
        throw linkRefusal('This payment belongs to another invoice. Remove it there first.', 'payment')
      }
      if (await recordedElsewhere(req, paymentId, invoiceId)) {
        throw anotherInvoices()
      }
    }
    const expected = found ? found.invoice : pointsAt
    if (!sameDocument(expected, pointsAt)) {
      throw linkedAtTheSameMoment('payment')
    }

    // The payment already points at this invoice and this request is storing the payment
    // itself: nothing is to be moved, and the invoice marks the payment once it is stored
    // (see `markRecorded`). The payment is only held here, without a new `updatedAt`.
    const pointsHere = expected !== null && sameDocument(expected, invoiceId)
    const storing = pointsHere && beingStored.get(req)?.has(String(paymentId)) === true
    const read = moment(payment.updatedAt)
    // The mark: later than the `updatedAt` just read, and only written while the payment
    // still has that one, so no two requests ever store the same mark.
    const mark = laterThan(read)
    const held = await replaceRelationship(req, {
      id: paymentId,
      collection: paymentsSlug,
      expected,
      field: 'invoice',
      ...(Number.isNaN(read) ? {} : { unchangedSince: new Date(read).toISOString() }),
      ...(storing ? {} : { updatedAt: mark }),
      value: expected,
    })
    if (!held) {
      throw linkedAtTheSameMoment('payment')
    }
    if (pointsHere) {
      notes(givenInRequest, req).set(String(paymentId), { invoice: invoiceId, stored: isNew })
      return
    }
    // The payment is taken from another invoice, which only the host's code gets this far
    // with. That invoice did not record the payment when this operation first looked. It is
    // asked again now that the payment carries this request's mark: an invoice that started
    // to record the payment before the mark is found here, and one that starts after it
    // replaces the mark, which the move below then does not find.
    if (expected !== null && (await recordedElsewhere(req, paymentId, invoiceId))) {
      throw anotherInvoices()
    }

    const expectations = notes(expectedPointingAt, req)
    expectations.set(String(paymentId), { invoice: expected, mark })
    try {
      await req.payload.update({
        id: paymentId,
        collection: paymentsSlug as CollectionSlug,
        // The id type differs per database (number or string), which the generated collection
        // types of a host cannot express for a relationship written by id.
        data: { invoice: invoiceId } as never,
        req,
      })
    } finally {
      expectations.delete(String(paymentId))
    }
    notes(givenInRequest, req).set(String(paymentId), { invoice: invoiceId, stored: isNew })
  }

  /**
   * {@link link}, one invoice at a time per request and payment. An update of many invoices
   * runs its invoices side by side in one request; each of them has to find the payment as
   * the one before left it.
   */
  const linkInTurn = async (req: PayloadRequest, paymentId: number | string, invoiceId: number | string, isNew: boolean): Promise<void> => {
    const turns = notes(linkTurns, req)
    const before = turns.get(String(paymentId)) ?? Promise.resolve()
    const mine = before.then(() => link(req, paymentId, invoiceId, isNew))
    // The next in line waits for this one whether it failed or not.
    turns.set(String(paymentId), mine.catch(() => undefined))
    await mine
  }

  const invoiceLinksPayment: FieldHook = async ({ operation, originalDoc, req, siblingData }) => {
    const paymentId = idOf((siblingData as Record<string, unknown>).payment)
    const invoiceId = idOf((originalDoc as Record<string, unknown> | undefined)?.id)
    if (operation === 'create' && paymentId !== null) {
      notes(createdIn, req).set(String(paymentId), await getTransactionID(req.payload, req))
      return undefined
    }
    if (operation === 'update' && invoiceId !== null) {
      // A note that an earlier update of this invoice with the same request left behind,
      // because it failed before the invoice was stored, is not about this update.
      linkedByUpdate.get(req)?.delete(String(invoiceId))
    }
    if (operation !== 'update' || paymentId === null || invoiceId === null) {
      return undefined
    }
    if (sameDocument(paymentId, (originalDoc as Record<string, unknown>).payment)) {
      return undefined
    }
    // Read before the link: a hook that runs with the payment's update can end the transaction.
    const transaction = await getTransactionID(req.payload, req)
    await linkInTurn(req, paymentId, invoiceId, false)
    // Noted only when the payment was written: one that does not exist is left alone.
    if (sameDocument(givenInRequest.get(req)?.get(String(paymentId))?.invoice, invoiceId)) {
      notes(linkedByUpdate, req).set(String(invoiceId), { payment: paymentId, transaction })
    }
    return undefined
  }

  /**
   * Marks a payment as recorded by `invoiceId`, which is stored with the payment by now: one
   * statement that gives the payment a later `updatedAt` and only applies while the payment
   * points at the invoice. Tells whether it did.
   *
   * This is the invoice's half of what keeps the host's takeover of a payment apart from an
   * invoice that starts to record it (see the top of this file). The statement runs with the
   * request as it is now: inside the transaction that holds the link it finds the link, and
   * after that transaction was taken off the request it finds what is stored without it,
   * which is where the invoice's own write has gone as well.
   *
   * The statement also compares the `updatedAt` it read, so that the new one is later than
   * the stored one whatever the clock says. Another request that wrote the payment in between
   * (a takeover that marked it and was then refused, the provider's report) makes it miss,
   * and it is tried again from a new read as long as the payment points at the invoice.
   */
  const markRecorded = async (req: PayloadRequest, paymentId: number | string, invoiceId: number | string): Promise<boolean> => {
    for (let attempt = 0; attempt < MARK_ATTEMPTS; attempt += 1) {
      const payment = await readPayment(req, paymentId)
      if (!payment || !sameDocument(idOf(payment.invoice), invoiceId)) {
        return false
      }
      const read = moment(payment.updatedAt)
      const marked = await replaceRelationship(req, {
        id: paymentId,
        collection: paymentsSlug,
        expected: invoiceId,
        field: 'invoice',
        ...(Number.isNaN(read) ? {} : { unchangedSince: new Date(read).toISOString() }),
        updatedAt: laterThan(read),
        value: invoiceId,
      })
      if (marked) {
        const given = givenInRequest.get(req)?.get(String(paymentId))
        if (given && sameDocument(given.invoice, invoiceId)) {
          given.stored = true
        }
        return true
      }
    }
    return false
  }

  /**
   * Takes `paymentId` off a stored invoice that may not record it, and puts back what the
   * update changed along with it: the payment the invoice recorded before (when that one
   * still points at the invoice) and, when the update also changed the status, the status
   * and the date of payment of before. Each statement only applies while the invoice still
   * holds what this update stored, so an invoice whose write was undone with the request's
   * transaction, or that another request has written since, is left alone.
   */
  const takeBack = async (
    req: PayloadRequest,
    paymentId: number | string,
    stored: StoredInvoice,
    previous: StoredInvoice | undefined,
  ): Promise<void> => {
    const invoiceId = stored.id
    const before = idOf(previous?.payment)
    if (!(await replaceRelationship(req, { id: invoiceId, collection: invoicesSlug, expected: paymentId, field: 'payment', value: before }))) {
      return
    }
    if (
      before !== null &&
      !(await replaceRelationship(req, { id: before, collection: paymentsSlug, expected: invoiceId, field: 'invoice', value: invoiceId }))
    ) {
      await replaceRelationship(req, { id: invoiceId, collection: invoicesSlug, expected: before, field: 'payment', value: null })
    }
    const { number, status } = stored
    if (typeof number !== 'string' || typeof status !== 'string' || typeof previous?.status !== 'string' || previous.status === status) {
      return
    }
    const paidAt = moment(previous.paidAt)
    await replaceTextWithMore(req, {
      collection: invoicesSlug,
      dates: { paidAt: Number.isNaN(paidAt) ? null : new Date(paidAt).toISOString() },
      document: { field: 'number', value: number },
      expected: status,
      field: 'status',
      value: previous.status,
    })
  }

  const confirmLinkedPayment: PaymentLinks['confirmLinkedPayment'] = async (req, stored, previous) => {
    const invoiceId = idOf(stored.id)
    const linked = invoiceId === null ? undefined : linkedByUpdate.get(req)?.get(String(invoiceId))
    if (invoiceId === null || linked === undefined) {
      return
    }
    linkedByUpdate.get(req)?.delete(String(invoiceId))
    const paymentId = linked.payment
    if (await markRecorded(req, paymentId, invoiceId)) {
      return
    }
    const given = givenInRequest.get(req)?.get(String(paymentId))
    if (given && sameDocument(given.invoice, invoiceId)) {
      givenInRequest.get(req)?.delete(String(paymentId))
    }
    try {
      await takeBack(req, paymentId, stored, previous)
    } catch (error) {
      createContextLogger(req.payload, 'Invoices Collection').error(
        `Invoice ${String(invoiceId)} may record payment ${String(paymentId)}, which does not point at it, and the payment could not be taken off it: ` +
          (error instanceof Error ? error.message : String(error)),
      )
    }
    // The link was undone with the transaction it was written in, or the invoice was stored
    // outside that transaction.
    if (linked.transaction !== undefined && (await getTransactionID(req.payload, req)) !== linked.transaction) {
      throw refusal(
        'This request lost its database transaction while the invoice was saved, and the payment was not written with it. The invoice does not record the payment. Try again.',
        { path: 'payment', status: 503 },
      )
    }
    // Another request moved the payment while this invoice was being stored.
    throw linkRefusal(
      'Another request took this payment for another invoice at the same moment. The invoice does not record the payment. Read both again before you try again.',
      'payment',
      409,
    )
  }

  /**
   * Removes a new invoice that was stored without a transaction and whose payment could not
   * be linked. Past the collection's hooks: nothing has happened with the invoice yet, and
   * the rules for deleting an invoice are about invoices that were answered for. Tells
   * whether the invoice is gone.
   */
  const removeNewInvoice = async (req: PayloadRequest, invoiceId: number | string, paymentId: number | string): Promise<boolean> => {
    const logger = createContextLogger(req.payload, 'Invoices Collection')
    try {
      // `deleteMany`, which finds nothing to remove without an error: an invoice that went
      // with a transaction the request lost is not there any more.
      await req.payload.db.deleteMany({ collection: invoicesSlug as CollectionSlug, req, where: { id: { equals: invoiceId } } })
      if (req.payload.collections[invoicesSlug as CollectionSlug]?.config.versions) {
        await req.payload.db.deleteVersions({ collection: invoicesSlug as CollectionSlug, req, where: { parent: { equals: invoiceId } } })
      }
      return true
    } catch (error) {
      logger.error(`Invoice ${String(invoiceId)} was stored but its payment ${String(paymentId)} could not be linked, and the invoice could not be removed: ${String(error)}`)
    }
    // The least that has to hold: the invoice does not record a payment that is not its own.
    await replaceRelationship(req, { id: invoiceId, collection: invoicesSlug, expected: paymentId, field: 'payment', value: null }).catch(
      (error: unknown) => {
        logger.error(`Invoice ${String(invoiceId)} still records payment ${String(paymentId)}, which could not be taken off it: ${String(error)}`)
      },
    )
    return false
  }

  const linkNewInvoice: PaymentLinks['linkNewInvoice'] = async (req, invoice) => {
    const paymentId = idOf(invoice.payment)
    if (paymentId === null) {
      return
    }
    const transactions = createdIn.get(req)
    const hadTransaction = transactions?.get(String(paymentId))
    transactions?.delete(String(paymentId))
    try {
      // The invoice was stored in a transaction that the request has lost since, so the
      // invoice is gone with it. A payment linked now would point at nothing.
      if (hadTransaction !== undefined && (await getTransactionID(req.payload, req)) !== hadTransaction) {
        throw lostToAnotherRequest()
      }
      await linkInTurn(req, paymentId, invoice.id, true)
      // A hook that ran with the payment's update can have ended the request's transaction,
      // and the invoice with it. The answer must not be an invoice that is not stored.
      if (hadTransaction !== undefined && (await getTransactionID(req.payload, req)) !== hadTransaction) {
        throw lostToAnotherRequest()
      }
      // The invoice is stored with the payment, so the payment is marked as for an update.
      // A payment that does not exist was not linked and is not marked.
      if (sameDocument(givenInRequest.get(req)?.get(String(paymentId))?.invoice, invoice.id) && !(await markRecorded(req, paymentId, invoice.id))) {
        givenInRequest.get(req)?.delete(String(paymentId))
        throw linkedAtTheSameMoment('payment')
      }
    } catch (error) {
      // Asked now and not before the link: Payload takes the transaction off the request when
      // an operation in it fails. With a transaction the invoice goes with the request.
      // Without one it is stored, by this request alone (removing an invoice that went with
      // a transaction removes nothing). It is removed again, so that a caller who tries
      // again does not end up with two invoices, one of them paid by nothing.
      if ((await getTransactionID(req.payload, req)) === undefined && !(await removeNewInvoice(req, invoice.id, paymentId)) && error instanceof Error) {
        error.message = `${error.message} The invoice was stored without the payment.`
      }
      throw error
    }
  }

  const paymentKeepsRecordingInvoice: FieldHook = async (args) => {
    const { operation, originalDoc, req, value } = args
    const paymentId = idOf((originalDoc as Record<string, unknown> | undefined)?.id)
    if (operation !== 'update' || value === undefined || paymentId === null) {
      return undefined
    }
    if (sameDocument(value, (originalDoc as Record<string, unknown>).invoice)) {
      return undefined
    }
    refuseWhenStale('payment', args)
    // An invoice that is writing itself into the payment has asked this already, before it
    // was stored. Asked again here, two new invoices that name one payment at the same moment
    // would each find the other and both be refused; the conditional statement lets one win.
    if (expectedPointingAt.get(req)?.has(String(paymentId))) {
      return undefined
    }
    const target = idOf(value)
    if (await recordedElsewhere(req, paymentId, target)) {
      throw linkRefusal(
        `This payment is the payment of an invoice, so its invoice cannot be ${target === null ? 'removed' : 'changed'}. ` +
          'Remove the payment from that invoice first.',
        'invoice',
      )
    }
    return undefined
  }

  const paymentPointsElsewhere: FieldHook = async ({ operation, originalDoc, req, siblingData }) => {
    const stored = originalDoc as Record<string, unknown> | undefined
    const paymentId = idOf(stored?.id)
    const sent: unknown = (siblingData as Record<string, unknown>).invoice
    if (operation !== 'update' || !stored || paymentId === null || sent === undefined || sameDocument(sent, stored.invoice)) {
      return undefined
    }
    const pointsAt = idOf(stored.invoice)
    const expectation = expectedPointingAt.get(req)?.get(String(paymentId))
    if (expectation && !sameDocument(expectation.invoice, pointsAt)) {
      throw linkedAtTheSameMoment('payment')
    }
    // An invoice's operation moves the payment only while the payment carries the mark that
    // operation gave it. Any other change compares the `updatedAt` this update read.
    const unchangedSince = expectation ? moment(expectation.mark) : moment(stored.updatedAt)
    const moved = await replaceRelationship(req, {
      id: paymentId,
      collection: paymentsSlug,
      expected: pointsAt,
      field: 'invoice',
      // A payment without a readable `updatedAt` (a MongoDB document whose field was removed
      // by hand) is compared by where it points only.
      ...(Number.isNaN(unchangedSince) ? {} : { unchangedSince: new Date(unchangedSince).toISOString() }),
      value: idOf(sent),
    })
    if (!moved) {
      throw linkedAtTheSameMoment(expectation ? 'payment' : 'invoice')
    }
    return undefined
  }

  const whileStoring: PaymentLinks['whileStoring'] = async (req, paymentId, work) => {
    const storing = beingStored.get(req) ?? new Set<string>()
    beingStored.set(req, storing)
    const key = String(paymentId)
    const nested = storing.has(key)
    storing.add(key)
    try {
      return await work()
    } finally {
      if (!nested) {
        storing.delete(key)
      }
    }
  }

  const linking: PaymentLinks['linking'] = (req, paymentId) => expectedPointingAt.get(req)?.has(String(paymentId)) === true

  return { confirmLinkedPayment, linking, invoiceLinksPayment, invoiceMayRecordPayment, linkNewInvoice, paymentKeepsRecordingInvoice, paymentPointsElsewhere, whileStoring }
}
