import type { CollectionSlug, FieldHook, PayloadRequest } from 'payload'

import { getTransactionID } from '@xtr-dev/payload-tx'

import { sameDocument } from './leaveUnchangedOut'
import { createContextLogger } from './logger'
import { refusal } from './refusal'
import { replaceRelationship } from './sequence'
import { hostDecides, refuseWhenStale } from './staleSave'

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
 * Documents from before this rule can break it: an earlier version did not write an invoice
 * into the payment it was marked paid with on an update. The checks below therefore also ask
 * the invoices themselves whether one of them records the payment, and the upgrade step
 * `linkRecordedPayments` writes the missing links.
 */

/** Marks a refusal that this rule made, for the caller that has to undo its own write on it. */
const LINK_REFUSED = 'billingPaymentLinkRefused'

/** Whether an error is a refusal of this rule. */
export const isLinkRefusal = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as Record<string, unknown>)[LINK_REFUSED] === true

const linkRefusal = (message: string, path: 'invoice' | 'payment', status = 400) =>
  Object.assign(refusal(message, { path, status }), { [LINK_REFUSED]: true })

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
 * The same reading, handed to the payment's own update that writes the link: its hooks
 * compare it with the payment as that update reads it.
 */
const expectedPointingAt = new WeakMap<PayloadRequest, Map<string, { invoice: null | number | string }>>()

/** Per request and payment: the last invoice that is writing itself into the payment, see `linkInTurn`. */
const linkTurns = new WeakMap<PayloadRequest, Map<string, Promise<void>>>()

/** The payments a request is storing right now, see {@link PaymentLinks.whileStoring}. */
const beingStored = new WeakMap<PayloadRequest, Set<string>>()

const notes = <T>(map: WeakMap<PayloadRequest, Map<string, T>>, req: PayloadRequest): Map<string, T> => {
  const noted = map.get(req) ?? new Map<string, T>()
  map.set(req, noted)
  return noted
}

interface PaymentLinks {
  /**
   * `beforeChange` hook of `invoice.payment`, after the hook that leaves an unchanged value
   * out: writes the invoice into the payment an update starts to record.
   */
  invoiceLinksPayment: FieldHook
  /** `beforeValidate` hook of `invoice.payment`: refuses a payment that is another invoice's. */
  invoiceMayRecordPayment: FieldHook
  /**
   * For the `afterChange` hook of a new invoice, which has its id only now: writes the invoice
   * into the payment it records. When that is refused the request fails; on a database
   * without transactions the stored invoice is first left without the payment.
   */
  linkNewInvoice: (req: PayloadRequest, invoice: { id: number | string; payment?: unknown }) => Promise<void>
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
  const readPayment = async (req: PayloadRequest, id: number | string): Promise<null | Record<string, unknown>> => {
    try {
      return (await req.payload.findByID({
        id,
        // The slug is configurable, so it is not one of the generated collection slugs.
        collection: paymentsSlug as CollectionSlug,
        depth: 0,
        disableErrors: true,
        req,
      })) as null | Record<string, unknown>
    } catch {
      // An id of the wrong shape for the collection fails in the database; the relationship's
      // own validation answers for it.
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
    // A payment that points at another invoice is that invoice's attempt at least. A caller
    // of the API does not take it over; the host's code may, unless that invoice records it.
    if (elsewhere && !hostDecides(args)) {
      throw linkRefusal('This payment belongs to another invoice. Remove it there first.', 'payment')
    }
    if (await recordedElsewhere(req, paymentId, own)) {
      throw anotherInvoices()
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

    // Not with a new `updatedAt` for the payment this request is storing itself: nobody else
    // has read what it stored, and the answer of its save must carry the stored `updatedAt`.
    const storing = beingStored.get(req)?.has(String(paymentId)) === true
    const read = moment(payment.updatedAt)
    const held = await replaceRelationship(req, {
      id: paymentId,
      collection: paymentsSlug,
      expected,
      field: 'invoice',
      ...(storing ? {} : { updatedAt: new Date(Number.isNaN(read) ? Date.now() : Math.max(Date.now(), read + 1)).toISOString() }),
      value: expected,
    })
    if (!held) {
      throw linkedAtTheSameMoment('payment')
    }
    if (expected !== null && sameDocument(expected, invoiceId)) {
      return
    }

    const expectations = notes(expectedPointingAt, req)
    expectations.set(String(paymentId), { invoice: expected })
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
    if (operation !== 'update' || paymentId === null || invoiceId === null) {
      return undefined
    }
    if (sameDocument(paymentId, (originalDoc as Record<string, unknown>).payment)) {
      return undefined
    }
    await linkInTurn(req, paymentId, invoiceId, false)
    return undefined
  }

  const linkNewInvoice: PaymentLinks['linkNewInvoice'] = async (req, invoice) => {
    const paymentId = idOf(invoice.payment)
    if (paymentId === null) {
      return
    }
    // Asked before the link is tried: Payload takes the transaction off the request when an
    // operation in it fails.
    const inTransaction = (await getTransactionID(req.payload, req)) !== undefined
    try {
      await linkInTurn(req, paymentId, invoice.id, true)
    } catch (error) {
      // With a transaction the invoice goes with the request. Without one it is stored: it
      // is left without the payment it may not record, and the request still fails.
      if (isLinkRefusal(error) && !inTransaction) {
        await replaceRelationship(req, { id: invoice.id, collection: invoicesSlug, expected: paymentId, field: 'payment', value: null })
        throw Object.assign(error as Error, {
          message: `${(error as Error).message} The invoice was stored without the payment.`,
        })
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
    const unchangedSince = moment(stored.updatedAt)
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

  return { invoiceLinksPayment, invoiceMayRecordPayment, linkNewInvoice, paymentKeepsRecordingInvoice, paymentPointsElsewhere, whileStoring }
}
