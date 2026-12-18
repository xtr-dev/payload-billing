import type {
  CollectionAfterChangeHook,
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
  Field,
  FieldHook,
  Payload,
  PayloadRequest,
} from 'payload'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { validateInvoicePdfOptions } from '../pdf/check'
import { invoicePdfEndpoint } from '../pdf/endpoint'
import { extractSlug } from '../plugin/utils'
import {
  assertIssuableDate,
  drawInvoiceNumber,
  generateDraftPlaceholder,
  generateInvoiceNumber,
  INVOICE_NUMBER_ATTEMPTS,
  isDraftPlaceholder,
  isInvoiceNumberTaken,
  resolveInvoiceNumbering,
  yearInTimeZone,
} from '../utils/invoiceNumber'
import {
  claimByUniqueText,
  claimsInTransaction,
  ensureUniqueIndex,
  isUniqueViolation,
  releaseMarker,
  replaceTextWithMore,
  replaceUniqueText,
  sqliteBusyAnswer,
  takeMarker,
  writeDocumentFields,
} from '../utils/sequence'
import { getTransactionID } from '@xtr-dev/payload-tx'
import { STALE_INVOICE_STATUS } from '../utils/invoiceSettlement'
import { leaveUnchangedOut, sameDocument, sameMoment } from '../utils/leaveUnchangedOut'
import { withoutPadding } from '../utils/paddedNumbers'
import { paymentLinks } from '../utils/paymentLink'
import { refuseLinkCallerMayNotMake } from '../utils/linkAccess'
import { LOST_TO_ANOTHER_REQUEST, wait, writeConflictAnswer } from '../utils/transientError'
import { changedLockedField, isLockedStatus, resolveLockTotals } from '../utils/lockTotals'
import { calculateInvoiceTotals, hasTaxInfo, MAX_AMOUNT } from '../utils/tax'
import { requireWholeAmount } from '../utils/money'
import { refuseNumberText } from '../utils/numberText'
import { refuseRowIdsInUse } from '../utils/lineRowIds'
import { resolveLineTax, taxBreakdownField, validateTaxCategories } from './taxFields'
import { createContextLogger } from '../utils/logger'
import { APIError } from 'payload'
import { refusal } from '../utils/refusal'
import { answerWithStoredDocument, keepUpdatedAtMoving, mayUndoSettlement, noteSentUpdatedAt, refuseStaleSave, refuseWhenStale, settlementKept } from '../utils/staleSave'
import { findSideEffectTarget } from '../utils/sideEffect'
import { isValidCurrencyCode } from '../providers/currency'
import type { Invoice } from '../plugin/types/index'

/**
 * A field hook for Payload's duplicate: the copy starts without the original's value. It
 * returns `null` because Payload keeps the original's value when the hook returns `undefined`.
 */
const clearOnDuplicate = () => null

/**
 * Whether a field hook was called for a caller of the API (REST, GraphQL, the admin panel, or
 * the Local API with `overrideAccess: false`) and not for the host's own code. The rules on
 * `number` and `issuedAt` differ for the two: the host's code may import invoices with any
 * number and date, a user may not number or backdate.
 *
 * The rules on `number` and `issuedAt` live in `beforeValidate` field hooks, because those are
 * the hooks Payload tells `overrideAccess`, for each operation on its own. They do not rely on
 * a note on the request or on the data object: a request is shared by the operations nested in
 * it (a host hook that writes a second invoice), and a host hook may hand Payload another data
 * object than the one it was given.
 */
const forApiCaller = ({ overrideAccess }: { overrideAccess?: boolean }): boolean => overrideAccess !== true

/**
 * A `beforeValidate` hook for `paidAt` and `payment`: what a payment recorded on an invoice is
 * not emptied by an update that may have been put together from an older copy of the invoice
 * (see `mayUndoSettlement`). Only an update that sends the field empty is looked at; the
 * plugin's own clearing of the date, when an invoice leaves `paid`, happens in a later hook.
 */
const keepWhatThePaymentRecorded =
  (field: 'paidAt' | 'payment', change: string): FieldHook =>
  (args) => {
    const { operation, originalDoc, value } = args
    const stored: unknown = originalDoc?.[field]
    if (operation !== 'update' || (value !== null && value !== '') || stored === null || stored === undefined) {
      return undefined
    }
    refuseWhenStale('invoice', args)
    if (!mayUndoSettlement(args)) {
      throw settlementKept('invoice', String(originalDoc?.status), change, args)
    }
    return undefined
  }

/**
 * Where the request's context keeps, per invoice id, whether an update of that invoice in
 * this request came from a caller of the API. Read by the one rule that cannot be judged in a
 * `beforeValidate` field hook: the lock on an issued invoice's figures, which compares the
 * invoice as it will be stored, after every hook has run, and is checked in a `beforeChange`
 * field hook, which Payload does not tell `overrideAccess`.
 *
 * The note is kept per invoice, so an operation on another invoice nested in this one (with
 * the same request) does not touch it. And it only ever changes towards "a caller of the API":
 * when a hook of the host updates the same invoice inside a caller's request, both updates are
 * held to the lock. An update without a note is held to it as well.
 */
const API_CALLER_UPDATES = 'billingInvoiceApiCallerUpdates'

const noteUpdateCaller = (req: PayloadRequest, id: unknown, apiCaller: boolean): void => {
  req.context ??= {}
  const context = req.context as Record<string, unknown>
  const noted = (context[API_CALLER_UPDATES] as Map<string, boolean> | undefined) ?? new Map<string, boolean>()
  context[API_CALLER_UPDATES] = noted
  noted.set(String(id), apiCaller || noted.get(String(id)) === true)
}

const updateIsForApiCaller = (req: PayloadRequest, id: unknown): boolean =>
  ((req.context as Record<string, unknown> | undefined)?.[API_CALLER_UPDATES] as Map<string, boolean> | undefined)?.get(String(id)) !== false

/**
 * The context key with which the host's own code lets an update replace an invoice's number
 * by a draft placeholder (`context: { billingReleaseInvoiceNumber: true }`), which is refused
 * otherwise. The number that is given up is then held by no invoice.
 */
const RELEASE_NUMBER = 'billingReleaseInvoiceNumber'

/**
 * How far along an invoice is, for judging a status change that another request overtook:
 * a draft, an issued invoice that is open, and an invoice that was settled one way or another.
 */
const statusStage = (status: unknown): number => (status === 'draft' ? 0 : status === 'open' ? 1 : 2)

/**
 * Whether an update may still set `wanted` on an invoice whose status another request changed
 * from `read` to `current` after this update had read it. It may when nothing changed, when
 * the other request stored the very status this one asks for, or when this one takes the
 * invoice further than the other did (a draft that was opened meanwhile can still be marked
 * paid). It may not take the invoice back (to `open` when a payment has just marked it paid)
 * or sideways (to `void` when it has just been paid): that decision was made for an invoice
 * that no longer looks the way the caller saw it.
 */
const mayStillSetStatus = (read: unknown, current: unknown, wanted: unknown): boolean =>
  current === read || current === wanted || statusStage(wanted) > statusStage(current)

/**
 * The waits, in milliseconds, before each new attempt of the statement that stores a status on
 * a database without transactions, when the database refused it for a reason of its own.
 */
const STATUS_WRITE_RETRY_DELAYS_MS = [20, 50, 100, 200, 400, 600, 600]

/** The statuses an invoice can have, in the order the admin panel lists them. */
const INVOICE_STATUSES = ['draft', 'open', 'paid', 'void', 'uncollectible']

/**
 * How long a request that wants to finalize a draft waits for another request that is
 * finalizing the same draft, in milliseconds, before it is refused. The other request needs
 * one number and one write; on a database without transactions that takes milliseconds.
 */
const FINALIZE_WAIT_MS = 5_000

/**
 * How long the marker of a request that is finalizing a draft counts, in milliseconds. A
 * request holds it for one draw from the series and takes it away itself, also when it fails.
 * Only a server that stopped in between leaves one behind, on MongoDB or on a database without
 * transactions (on SQL with them the marker is undone with the request). After this long another request takes it
 * over. Longer than any draw can wait (30 seconds), so a request that is merely slow keeps it.
 */
const FINALIZE_MARKER_LIFETIME_MS = 60_000

/**
 * The drafts that a request of this server process is giving their number right now, by
 * Payload instance and marker key, each with a promise that settles when that step has ended.
 *
 * A second request of the same process for the same draft waits for that promise in place of
 * looking for the marker every 50 ms. That matters on SQLite, whose statements run without
 * yielding to Node's timers: with many requests at work, a 50 ms timer was measured to fire
 * after 5 seconds and more, and a double finalize took half a minute.
 */
const finalizingHere = new WeakMap<Payload, Map<string, Promise<void>>>()

/**
 * Every number field of an invoice, as paths for `refuseNumberText`. The totals the plugin
 * calculates (`subtotal`, `amount`, a line's `totalAmount`, the breakdown) are among them
 * although a value sent for them is overwritten: one rule for all number fields is easier to
 * rely on than a list of fields in which text happens to be ignored.
 */
const INVOICE_NUMBER_FIELDS = [
  'items.*.quantity',
  'items.*.unitAmount',
  'items.*.taxRate',
  'items.*.totalAmount',
  'discountAmount',
  'taxAmount',
  'subtotal',
  'amount',
  'taxBreakdown.*.rate',
  'taxBreakdown.*.netAmount',
  'taxBreakdown.*.taxAmount',
]

/**
 * The default of the `taxAmount` field, which the database column has as well. The admin
 * panel's create form sends it for an invoice whose tax the user did not fill in.
 */
const TAX_AMOUNT_DEFAULT = 0

/** Whether a stored figure is "not a number", which 0.16.0 stored for text sent as a figure. */
const isUnreadable = (value: unknown): boolean => typeof value === 'number' && Number.isNaN(value)

export function createInvoicesCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  const {customerRelationSlug, customerInfoExtractor} = pluginConfig

  // Field.required is boolean, so Option 2's either/or cannot live here.
  // Required only without a customer relationship (Option 3); address is
  // included because a name/email-only create is the documented other half.
  const customerSnapshotRequired = !customerRelationSlug

  // Get slugs for relationships - these need to be determined before building fields
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
  const sequencesSlug = pluginConfig.collections?.sequences ?? defaults.sequencesCollection

  // What keeps a payment with one invoice, see `paymentLinks`.
  const links = paymentLinks({ invoicesSlug, paymentsSlug })

  const taxCategories = validateTaxCategories(pluginConfig)

  // The help of a line's `taxCategory` in the admin panel names the keys that can be typed
  // there. The field stays a text field: a select would turn the Postgres column into an enum,
  // which is a schema change for every host, and a custom input needs a client component in
  // the host's import map, which this package does not ship.
  const taxCategoryKeys = Object.entries(taxCategories).map(([key, category]) => `${key} (${category.rate}%)`)
  const taxCategoryHelp =
    taxCategoryKeys.length > 0
      ? `Key of a tax category: ${taxCategoryKeys.join(', ')}. Sets the rate, label and reason of this line. Leave empty for a line without a category`
      : 'Key of a tax category. None are configured (the tax.categories option of the plugin), so leave this empty and use the tax rate'

  // `null` for `invoiceNumbers: 'timestamp'`, the numbers that need no counter.
  const numbering = resolveInvoiceNumbering(pluginConfig.invoiceNumbers)
  const lockTotals = resolveLockTotals(pluginConfig.invoices?.lockTotals)

  // Throws on an `invoicePdf` time zone, locale or limit that cannot work, so that Payload
  // stops at startup and not at the first PDF a customer asks for.
  validateInvoicePdfOptions(pluginConfig.invoicePdf)

  /**
   * A timestamp-based number (or, with `prefix: 'DRAFT'`, a draft's placeholder) that no stored
   * invoice has. The number is only looked for among the stored invoices, never reserved, so
   * two servers can still pass this check with the same number at the same moment. The unique
   * index refuses the second of those writes, and that create fails with a validation error on
   * `number`; it can be sent again.
   */
  const drawTimestampNumber = async (req: PayloadRequest, generate: () => string): Promise<string> => {
    let number = generate()
    for (let attempt = 1; attempt < INVOICE_NUMBER_ATTEMPTS; attempt += 1) {
      if (!(await isInvoiceNumberTaken(req, invoicesSlug, number))) {
        break
      }
      number = generate()
    }
    return number
  }

  /**
   * Gives an invoice its date of issue and the next number of its series, in that order: the
   * date decides the year, and with it the series. `issuedAt` is the date the caller sent or
   * the invoice already had; without one the invoice is issued now.
   */
  const issue = async (
    req: PayloadRequest,
    invoice: Partial<Invoice>,
    issuedAt: null | string | undefined,
  ): Promise<{ issuedAt: string; number: string }> => {
    if (!numbering) {
      throw new Error('Invoice numbers are not drawn from a series when invoiceNumbers is "timestamp"')
    }
    const date = issuedAt ? new Date(issuedAt) : new Date()
    const number = await drawInvoiceNumber(req, { date, invoice, invoicesSlug, numbering, sequencesSlug })
    if (issuedAt) {
      return { issuedAt, number }
    }
    // The request may have waited for its number behind other requests. Dating the invoice
    // after the wait keeps the dates of a series in the order of its numbers. Across midnight
    // on 31 December the earlier moment is kept, so the date stays in the year of the number.
    const now = new Date()
    const sameYear = yearInTimeZone(now, numbering.timeZone) === yearInTimeZone(date, numbering.timeZone)
    return { issuedAt: (sameYear ? now : date).toISOString(), number }
  }

  /**
   * Gives a draft that still has its placeholder the next number of the series, and returns
   * that number and the date of issue. Called when an update takes the draft out of `draft`.
   *
   * Two requests can finalize one draft at the same moment, and both have read it with its
   * placeholder. Only one may draw a number, or the invoice would use up two. So a request
   * first puts a marker for the invoice in the sequences collection, which the database gives
   * to one request at a time (see `takeMarker`). The request that has it reads the invoice
   * once more: if another request issued it in the meantime, it answers with that number.
   * Otherwise it draws the number and stores it in place of the placeholder at once, with one
   * statement, so the number is on the invoice before the hooks that follow this one run and
   * before Payload writes the rest of the update. Then it gives the marker up.
   *
   * A request that does not get the marker waits and tries again. On SQL with transactions it
   * has already waited, inside its own attempt, for the other request's transaction to end.
   * Elsewhere it looks every 50 ms. A request of the same server process does not look at all
   * but waits for the other one's step to end (see `finalizingHere`). A draft whose marker is still there after
   * {@link FINALIZE_WAIT_MS} is refused with a 409. A marker left by a server that stopped
   * (not possible on SQL with transactions) is taken over after {@link FINALIZE_MARKER_LIFETIME_MS}.
   *
   * MongoDB with transactions needs no marker. The update has claimed the invoice by then
   * (see `refuseStaleStatus`): no other request has written it since this one read it, and
   * none can until this one's transaction ends. So the number is drawn and stored at once. A
   * second request for the same draft was ended by MongoDB when it tried to claim the invoice,
   * before it drew anything.
   */
  const finalize = async (
    req: PayloadRequest,
    originalDoc: Partial<Invoice>,
    data: Partial<Invoice>,
  ): Promise<{ issuedAt?: null | string; number: string }> => {
    // A date the request cleared in so many words means "issue it now", not the stored date.
    const issuedAt = data.issuedAt === null ? undefined : (data.issuedAt ?? originalDoc.issuedAt)
    const store = async (expected: string) => {
      try {
        const issued = await issue(req, { ...originalDoc, ...data }, issuedAt)
        const written = await replaceUniqueText(req, { collection: invoicesSlug, expected, field: 'number', value: issued.number })
        if (!written) {
          throw refusal('The invoice was changed while it was being finalized. Try again.', { status: 409 })
        }
        return issued
      } catch (error) {
        if (isUniqueViolation(error)) {
          // An invoice with an explicit number took this number while it was being drawn.
          throw refusal('Another invoice took the next number of the series at the same moment. Try again.', { status: 409 })
        }
        throw error
      }
    }
    if (await claimsInTransaction(req)) {
      return store(originalDoc.number!)
    }

    const marker = { collection: sequencesSlug, key: `finalizing:${invoicesSlug}:${String(originalDoc.id)}` }
    const stored = async (): Promise<Partial<Invoice>> => {
      const read = (await req.payload.findByID({
        id: originalDoc.id as number | string,
        collection: invoicesSlug as never,
        depth: 0,
        disableErrors: true,
        overrideAccess: true,
        req,
        trash: true,
      })) as null | Partial<Invoice>
      if (!read || typeof read.number !== 'string') {
        throw refusal('The invoice was deleted while it was being finalized', { status: 409 })
      }
      return read
    }
    const deadline = Date.now() + FINALIZE_WAIT_MS
    const here = finalizingHere.get(req.payload) ?? new Map<string, Promise<void>>()
    finalizingHere.set(req.payload, here)
    for (;;) {
      // Before anything else, also before the first try for the marker: the request ahead may
      // be between its last statement and its release.
      const ahead = here.get(marker.key)
      if (ahead) {
        await ahead
        continue
      }
      // Noted before the first statement, not after it: a second request of this process
      // that arrives while that statement is on its way must find this one here.
      let done = () => {}
      const step = new Promise<void>((resolve) => {
        done = resolve
      })
      here.set(marker.key, step)
      let marked = false
      try {
        marked = await takeMarker(req, { ...marker, staleAfterMs: FINALIZE_MARKER_LIFETIME_MS })
        if (marked) {
          const current = await stored()
          if (!isDraftPlaceholder(current.number)) {
            // Another request issued the invoice after this one had read it. Both answer
            // with the same number.
            return { issuedAt: current.issuedAt, number: current.number! }
          }
          return await store(current.number!)
        }
      } finally {
        if (marked) {
          // On SQL this fails when the database has ended the request's transaction; the
          // marker is then undone with everything else the transaction wrote.
          await releaseMarker(req, marker).catch(() => undefined)
        }
        here.delete(marker.key)
        done()
      }
      // The marker is with a request of another server process.
      if (Date.now() > deadline) {
        throw refusal('Another request is finalizing this invoice. Try again.', { status: 409 })
      }
      await wait(50)
    }
  }

  /** The invoice as it is stored now, read with the request (and so inside its transaction). */
  const readStored = async (req: PayloadRequest, id: unknown): Promise<null | Partial<Invoice>> =>
    (await req.payload.findByID({
      id: id as number | string,
      collection: invoicesSlug as never,
      depth: 0,
      disableErrors: true,
      overrideAccess: true,
      req,
      trash: true,
    })) as null | Partial<Invoice>

  /**
   * The status each update of one invoice by id found stored when it began, per request and
   * invoice id: read in `beforeOperation`, before the update's own read of the invoice. A
   * request that updates the same invoice again notes the status anew.
   *
   * `committed` says that the status was read outside of the request's transaction, which is
   * done on MongoDB. A MongoDB transaction sees the database as it was at its first read: a
   * read inside it at this point would fix that moment before the update's own read, and an
   * update that another request overtook would end in MongoDB's write conflict (a 503 that
   * says to try again) in place of the refusal that says what happened.
   */
  const statusAtStart = new WeakMap<PayloadRequest, Map<string, { committed: boolean; status: unknown }>>()

  /** The stored status of an invoice, inside the request's transaction or as committed. */
  const readStatus = async (req: PayloadRequest, id: number | string, committed: boolean): Promise<unknown> =>
    (
      await req.payload.db
        .findOne<{ id: number | string; status?: unknown }>({
          collection: invoicesSlug,
          req: committed ? undefined : req,
          select: { status: true },
          where: { id: { equals: id } },
        })
        .catch(() => null)
    )?.status

  /** The refusal of a status change that rests on a status the invoice no longer has. */
  const staleStatus = (current: unknown) =>
    Object.assign(
      refusal(
        `The invoice was changed by another request while this one was being saved: its status is now ${String(current)}. ` +
          'Read it again before changing its status.',
        { path: 'status', status: 409 },
      ),
      { [STALE_INVOICE_STATUS]: true },
    )

  /**
   * Called for an update that changes the status, before anything is drawn or written: makes
   * sure the status the request read is still the stored one, and refuses the update when
   * another request has changed it in between to something else than this one asks for.
   *
   * Without this the later of two overlapping requests wins whatever it carries: a form that
   * sets a draft to `open` would undo the `paid` that a payment stored a moment earlier, and
   * the provider, which was answered, does not report the payment again. The invoice is
   * claimed for the request where the database can do that (see `claimByUniqueText`), so on
   * Postgres and on a MongoDB replica set the answer holds until the request has written.
   * Which changes are let through all the same is in `mayStillSetStatus`.
   */
  const refuseStaleStatus = async (req: PayloadRequest, originalDoc: Partial<Invoice>, status: unknown): Promise<void> => {
    if (typeof originalDoc.number !== 'string' || originalDoc.number === '') {
      return
    }
    let current: unknown
    try {
      const claimed = await claimByUniqueText(req, { collection: invoicesSlug, field: 'number', read: 'status', value: originalDoc.number })
      // No invoice with the number this request read: another request gave it its number, or
      // deleted it.
      current = claimed ? claimed.read : (await readStored(req, originalDoc.id))?.status
    } catch (error) {
      if (!(error as { claimLost?: boolean } | null)?.claimLost) {
        throw error
      }
      // MongoDB ended this request's transaction because another request wrote the invoice.
      // For a draft that was being issued the caller is told the number it got, as soon as
      // that request has committed it.
      if (!isDraftPlaceholder(originalDoc.number)) {
        throw error
      }
      const deadline = Date.now() + FINALIZE_WAIT_MS
      for (;;) {
        const seen = (await req.payload.findByID({
          id: originalDoc.id as number | string,
          collection: invoicesSlug as never,
          depth: 0,
          disableErrors: true,
          overrideAccess: true,
          trash: true,
        })) as null | Partial<Invoice>
        if (!seen) {
          throw refusal('The invoice was deleted while it was being finalized', { status: 409 })
        }
        if (!isDraftPlaceholder(seen.number)) {
          throw Object.assign(
            refusal(`Another request finalized this invoice at the same moment; its number is ${seen.number!}.`, { status: 409 }),
            { [LOST_TO_ANOTHER_REQUEST]: true },
          )
        }
        // The other request has stored its change and it was not a number (a note, a line):
        // there is nothing left to wait for, and this request can be sent again at once.
        if (!sameMoment(seen.updatedAt, originalDoc.updatedAt)) {
          throw error
        }
        if (Date.now() > deadline) {
          throw Object.assign(refusal('Another request is changing this invoice. Try again.', { status: 409 }), {
            [LOST_TO_ANOTHER_REQUEST]: true,
          })
        }
        await wait(50)
      }
    }
    if (current === undefined || current === null) {
      throw refusal('The invoice was deleted while it was being saved', { status: 409 })
    }
    if (!mayStillSetStatus(originalDoc.status, current, status)) {
      throw staleStatus(current)
    }
    // The other request can also have finished before this update read the invoice, while
    // this one was already on its way (it waited for the database, or in a hook that runs
    // before the read). Its status wish was then made for the invoice as it was before, and it
    // read an invoice that a payment had marked paid in the meantime. That shows in the
    // status the invoice had when this update began, which is compared with the one the
    // update read: two readings of the stored invoice, not two clocks. Such an update is held
    // to the same rule: it may take the invoice further, not back or sideways.
    const starts = statusAtStart.get(req)
    const key = String(originalDoc.id)
    if (starts?.has(key)) {
      const atStart = starts.get(key)!
      starts.delete(key)
      if (atStart.status === originalDoc.status || mayStillSetStatus(atStart.status, originalDoc.status, status)) {
        return
      }
      // A status that was read as committed also differs from the one the update read when
      // this request changed the invoice itself, earlier in its transaction. That is no
      // other request's change: the committed status is still the one from the start then.
      if (atStart.committed && (await readStatus(req, originalDoc.id as number | string, true)) !== originalDoc.status) {
        return
      }
      throw staleStatus(originalDoc.status)
    }
  }

  /** What an update on a database without transactions still has to write, see `pendingStatus`. */
  interface PendingStatus {
    /** The date the invoice was paid, when the update changes it: ISO text, or `null` to empty it. */
    paidAt?: null | string
    /** The payment the invoice records, when the update changes it: an id, or `null` to empty it. */
    payment?: null | number | string
    /** The status the update read. */
    read: string
    /** The status the update asks for. */
    wanted: string
  }

  /**
   * Status changes that are still to be written, per request and invoice id: on a database
   * without transactions the `status` field's hook takes a new status out of the update and
   * notes it here, the hooks of `paidAt` and `payment` add a new value of theirs, and
   * `writePendingStatus` stores them after the update's own write.
   */
  const pendingStatus = new WeakMap<PayloadRequest, Map<string, PendingStatus>>()

  /**
   * Per request and invoice id: a promise that settles when the `status` field's `beforeChange`
   * hook of the running update has decided whether the status is written apart.
   *
   * Payload runs the hooks of all fields of a document at the same time, each field's own
   * hooks in a row. The hooks of `paidAt` and `payment` depend on what the hook of `status`
   * decides, and that hook asks the database adapter first, so they wait for this promise
   * instead of relying on which hook happens to get there first. It is made by the
   * collection's `beforeChange` hook, which runs before any field hook.
   */
  const statusDecisions = new WeakMap<PayloadRequest, Map<string, { decided: () => void; promise: Promise<void> }>>()

  const awaitStatusDecision = (req: PayloadRequest, id: unknown): void => {
    let decided = () => {}
    const promise = new Promise<void>((resolve) => {
      decided = resolve
    })
    const decisions = statusDecisions.get(req) ?? new Map<string, { decided: () => void; promise: Promise<void> }>()
    statusDecisions.set(req, decisions)
    decisions.set(String(id), { decided, promise })
  }

  /**
   * A `beforeChange` hook for `paidAt` and `payment`: when the update's new status is written
   * by a statement of its own (see `pendingStatus`), a new date or payment is written by that
   * statement too and taken out of the update's own write. The three say one thing together.
   * Written apart, a reader between the two writes, or a hook that fails between them, finds
   * an invoice with the date it was paid and the status of before.
   */
  const writeWithPendingStatus =
    (field: 'paidAt' | 'payment'): FieldHook =>
    async ({ operation, originalDoc, req, siblingData }) => {
      if (operation !== 'update' || !originalDoc) {
        return undefined
      }
      await statusDecisions.get(req)?.get(String(originalDoc.id))?.promise
      const pending = pendingStatus.get(req)?.get(String(originalDoc.id))
      const value: unknown = siblingData[field]
      if (!pending || value === undefined) {
        return undefined
      }
      const empty = value === null || value === ''
      if (field === 'paidAt') {
        // A value that is no date stays in the data, where the field's validation refuses it.
        if (!empty && (typeof value !== 'string' || Number.isNaN(new Date(value).getTime()))) {
          return undefined
        }
        pending.paidAt = empty ? null : new Date(value).toISOString()
      } else {
        const id: unknown = typeof value === 'object' && !empty ? (value as { id?: unknown }).id : value
        if (!empty && typeof id !== 'number' && typeof id !== 'string') {
          return undefined
        }
        // Payload checks that a relationship points at a document only for a value that is
        // still in the data when this hook has run, so the check is made here.
        if (!empty && !(await findSideEffectTarget(req, paymentsSlug, id as number | string).catch(() => null))) {
          throw refusal(`The payment ${String(id)} does not exist`, { path: 'payment' })
        }
        pending.payment = empty ? null : (id as number | string)
      }
      delete siblingData[field]
      return undefined
    }

  /** How often the statement that stores a status is tried against a status that keeps changing. */
  const STATUS_WRITE_ROUNDS = 10

  /**
   * Stores the status an update asked for, on a database without transactions, and puts it in
   * the document the update answers with. One statement that only applies while the invoice
   * has the status that is expected, so of two requests that change the status at the same
   * moment the database applies one, and the other is judged by what that one stored: it
   * may still go on when it takes the invoice further (see `mayStillSetStatus`), and is
   * refused with a 409 otherwise. The other fields of a refused update have been written by
   * then; there is no transaction to take them back.
   *
   * The statement also stores the date the invoice was paid and its payment, when the update
   * changes them, and a new `updatedAt`. The new `updatedAt` is what makes a form stale that
   * read the invoice between the update's own write and this statement: it holds the old
   * status, and without it would hold the stored `updatedAt` as well.
   */
  const writePendingStatus = async (req: PayloadRequest, doc: Invoice): Promise<void> => {
    const pending = pendingStatus.get(req)?.get(String(doc.id))
    if (!pending) {
      return
    }
    pendingStatus.get(req)?.delete(String(doc.id))
    let expected = pending.read
    const written = Date.parse(doc.updatedAt)
    const updatedAt = new Date(Number.isNaN(written) ? Date.now() : Math.max(Date.now(), written + 1)).toISOString()
    // The update's other fields are stored by now, so this statement has to get through: a
    // database that is busy for a moment (SQLite while another process writes) would
    // otherwise leave the update half done. It is tried again for about two seconds before
    // the error goes to the caller.
    const replace = async (): Promise<boolean> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await replaceTextWithMore(req, {
            collection: invoicesSlug,
            dates: { ...(pending.paidAt === undefined ? {} : { paidAt: pending.paidAt }), updatedAt },
            document: { field: 'number', value: doc.number },
            expected,
            field: 'status',
            relationships: pending.payment === undefined ? {} : { payment: pending.payment },
            value: pending.wanted,
          })
        } catch (error) {
          const delay = STATUS_WRITE_RETRY_DELAYS_MS[attempt]
          if (delay === undefined || error instanceof APIError) {
            throw error
          }
          await wait(delay)
        }
      }
    }
    for (let round = 1; !(await replace()); round += 1) {
      const current: unknown = (await readStored(req, doc.id))?.status
      if (typeof current !== 'string') {
        throw refusal('The invoice was deleted while it was being saved', { status: 409 })
      }
      // Another request stored a status in between. When it is the one this update asks for,
      // or one this update may still go on from, the statement is sent again for that status,
      // so that the date and the payment of this update are stored as well.
      if (!mayStillSetStatus(pending.read, current, pending.wanted) || round >= STATUS_WRITE_ROUNDS) {
        throw staleStatus(current)
      }
      expected = current
    }
    doc.status = pending.wanted as Invoice['status']
    doc.updatedAt = updatedAt
    if (pending.paidAt !== undefined) {
      doc.paidAt = pending.paidAt
    }
    if (pending.payment !== undefined) {
      doc.payment = pending.payment as Invoice['payment']
    }
  }

  const fields: Field[] = [
    {
      name: 'number',
      type: 'text',
      admin: {
        // The help says what a user of the admin panel can do, which is less than the host's
        // own code can: with numbers from a series the panel, like every caller of the API,
        // is refused a number it chose and a change of a stored one (see the `beforeValidate`
        // hook below), so the field is read-only there and says so. The host's code still
        // writes any number through the Local API. With timestamp numbers the field can be
        // filled in.
        description: !numbering
          ? 'Invoice number. Leave empty to have one generated (INV-<unix-ms-timestamp>-<three digits>, e.g. INV-1755289904123-042)'
          : numbering.assign === 'finalize'
            ? 'Invoice number. Assigned from the invoice number series when the invoice leaves the draft status; until then a draft has a placeholder. It cannot be filled in or changed here'
            : 'Invoice number. Assigned from the invoice number series when the invoice is saved for the first time. It cannot be filled in or changed here',
        readOnly: !!numbering,
      },
      index: true,
      // Not `required: true`: that would make `number` mandatory in the host's generated types,
      // so creating an invoice from code would need a dummy `number: ''`. The beforeValidate hook
      // fills it on create, and this validator still rejects a stored invoice without a number
      // (for example when an admin clears the field on update).
      //
      // An update that leaves the number as it is does not write it (see `leaveUnchangedOut`),
      // and then there is no value here to check.
      validate: (value: null | string | undefined, { operation }: { operation?: string }) =>
        (typeof value === 'string' && value.trim() !== '') || (value === undefined && operation === 'update')
          ? true
          : 'Invoice number is required',
      hooks: {
        beforeChange: [
          // A locked invoice (`invoices.lockTotals`) keeps its figures, its addressee and its
          // number for callers of the API. Checked here because this hook runs after every
          // hook of the collection, the host's included, and before any field hook has taken
          // a value out of the data: `data` is the whole invoice as it would be stored, with
          // the totals calculated again from what the request sent. It is compared with the
          // stored invoice field by field, so a save that sends every field back unchanged,
          // as the admin panel does, passes. The host's own code is not held to the lock.
          ({ data, operation, originalDoc, req }) => {
            if (
              operation !== 'update' ||
              !data ||
              !originalDoc ||
              !isLockedStatus(originalDoc.status, lockTotals) ||
              !updateIsForApiCaller(req, originalDoc.id)
            ) {
              return undefined
            }
            const lockedAs = String(originalDoc.status)
            const changed = changedLockedField(originalDoc as Record<string, unknown>, data as Record<string, unknown>)
            if (changed) {
              throw refusal(
                `${changed} cannot be changed: the invoice is ${lockedAs}, and its figures are locked from '${String(lockTotals)}' on`,
                { path: changed },
              )
            }
            // A status that is not locked would open the invoice for the changes refused
            // above, in the next request.
            if (!isLockedStatus(data.status ?? lockedAs, lockTotals)) {
              throw refusal(
                `The status cannot be set to ${String(data.status)}: the invoice is ${lockedAs}, and its figures are locked from '${String(lockTotals)}' on`,
                { path: 'status' },
              )
            }
            return undefined
          },
          leaveUnchangedOut(),
        ],
        beforeValidate: [
          (args) => {
            const { operation, originalDoc, req, value } = args
            if (operation === 'update' && originalDoc) {
              // For the lock on an issued invoice's figures, see `API_CALLER_UPDATES`.
              noteUpdateCaller(req, originalDoc.id, forApiCaller(args))
            }
            // A save made from an older copy of the invoice gets that answer, not one about the
            // number that copy still holds (see `refuseWhenStale`).
            refuseWhenStale('invoice', args)
            const stored: unknown = operation === 'update' ? originalDoc?.number : undefined
            const hasNumber = typeof stored === 'string' && stored.trim() !== ''
            const blank = value === null || (typeof value === 'string' && value.trim() === '')

            // An invoice does not lose its number. Checked here and not only by the field's
            // validator, because Payload skips validation when it saves a draft version: a
            // draft save that cleared the number left an invoice that no later save could
            // pass, the plugin's own "mark as paid" included.
            if (hasNumber && blank) {
              throw refusal('The number of an invoice cannot be removed', { path: 'number' })
            }
            if (typeof value !== 'string' || blank) {
              return undefined
            }
            // With numbers from a series the number is the plugin's to give. A caller of the
            // API cannot choose one, on a new invoice or on a stored one: a chosen number can
            // lie anywhere in this or a later series (next year's first number, taken today),
            // look like a number of the series without being one, or replace the number an
            // invoice was sent out with. The host's own code can still write any number, which
            // is how invoices from another system are imported. Both sides are compared without
            // the white space around them: versions up to 0.16.0 stored a number as it was
            // sent, and an invoice whose stored number ends in a space must still be saved.
            if (numbering && forApiCaller(args) && value.trim() !== (typeof stored === 'string' ? stored.trim() : stored)) {
              throw refusal(
                operation === 'update'
                  ? 'The number of an invoice cannot be changed'
                  : 'The invoice number is assigned from the series and cannot be chosen',
                { path: 'number' },
              )
            }
            // A placeholder over a number the invoice was issued with: that is a document
            // read while the invoice was a draft and written back after it was issued. The
            // number would be held by no invoice from then on, so it is refused for the host's
            // code as well, unless that code says it means it.
            if (hasNumber && !isDraftPlaceholder(stored) && isDraftPlaceholder(value.trim())) {
              if ((req.context as Record<string, unknown> | undefined)?.[RELEASE_NUMBER] !== true) {
                throw refusal(
                  `The invoice has the number ${stored}; the draft placeholder ${value.trim()} cannot replace it. ` +
                    'The data was read before the invoice was issued: read it again, or leave `number` out of the update. ' +
                    `To give the number up on purpose, pass context: { ${RELEASE_NUMBER}: true }.`,
                  { path: 'number', status: 409 },
                )
              }
              // Only a draft has a placeholder. An invoice that gives its number up and keeps
              // another status would be numbered again at once with `assign: 'finalize'`, and
              // be an issued invoice without a number otherwise.
              const status: unknown = args.siblingData?.status ?? originalDoc?.status
              if (status !== 'draft') {
                throw refusal(
                  `The invoice is ${String(status)}: its number can only be replaced by a draft placeholder together with status 'draft'`,
                  { path: 'number' },
                )
              }
            }
            return undefined
          },
        ],
        // A copy made with Payload's duplicate is a new invoice and gets a number of its own
        // on create. Without this hook Payload appends " - Copy" to the original's number,
        // which puts an invoice outside of the series.
        beforeDuplicate: [clearOnDuplicate],
      },
      unique: true,
    },
    // Optional customer relationship
    ...(customerRelationSlug ? [{
      name: 'customer',
      type: 'relationship' as const,
      admin: {
        position: 'sidebar' as const,
        description: 'Link to customer record (optional when the customer name and email are filled in)',
      },
      relationTo: customerRelationSlug as any,
      required: false,
    }] : []),
    // Basic customer info fields (embedded)
    {
      name: 'customerInfo',
      type: 'group',
      admin: {
        description: customerRelationSlug && customerInfoExtractor
          ? 'Customer billing information (auto-populated when a customer is selected; an invoice without a customer keeps the name and email it was created with)'
          : 'Customer billing information',
        readOnly: !!(customerRelationSlug && customerInfoExtractor),
      },
      fields: [
        {
          name: 'name',
          type: 'text',
          admin: {
            description: 'Customer name',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'email',
          type: 'email',
          admin: {
            description: 'Customer email address',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'phone',
          type: 'text',
          admin: {
            description: 'Customer phone number',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'company',
          type: 'text',
          admin: {
            description: 'Company name (optional)',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'taxId',
          type: 'text',
          admin: {
            description: 'Tax ID or VAT number',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
      ],
    },
    {
      name: 'billingAddress',
      type: 'group',
      admin: {
        description: customerRelationSlug && customerInfoExtractor
          ? 'Billing address (auto-populated when a customer is selected)'
          : 'Billing address',
        readOnly: !!(customerRelationSlug && customerInfoExtractor),
      },
      fields: [
        {
          name: 'line1',
          type: 'text',
          admin: {
            description: 'Address line 1',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'line2',
          type: 'text',
          admin: {
            description: 'Address line 2',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'city',
          type: 'text',
          admin: {
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'state',
          type: 'text',
          admin: {
            description: 'State or province',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'postalCode',
          type: 'text',
          admin: {
            description: 'Postal or ZIP code',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'country',
          type: 'text',
          admin: {
            description: 'Country code (e.g., US, GB)',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          maxLength: 2,
          required: customerSnapshotRequired,
        },
      ],
    },
    {
      name: 'status',
      type: 'select',
      admin: {
        position: 'sidebar',
      },
      defaultValue: 'draft',
      hooks: {
        beforeChange: [
          // On a database without transactions nothing keeps another request from changing
          // the status between this update's first check (`refuseStaleStatus`) and its
          // write: a second look just before the write still leaves the write itself, and two
          // requests that both looked in time would store their status one over the other (a
          // payment's `paid` lost under a form's `open`). So a new status is not part of the
          // update's write there. It is taken out of the data here and written by the
          // `afterChange` hook with a statement that only applies while the invoice still has
          // the status this request read (see `writePendingStatus`), together with a new date
          // of payment and a new payment (see `writeWithPendingStatus`). With a transaction
          // the invoice was claimed by the first check and the status is written as usual.
          async ({ collection, operation, originalDoc, req, siblingData, value }) => {
            const decide = async (): Promise<undefined> => {
              if (operation !== 'update' || !originalDoc || value === originalDoc.status) {
                return undefined
              }
              // Anything that is not a status stays in the data for the validator to refuse.
              if (typeof value !== 'string' || !INVOICE_STATUSES.includes(value) || typeof originalDoc.status !== 'string') {
                return undefined
              }
              if ((await getTransactionID(req.payload, req)) !== undefined) {
                return undefined
              }
              // Payload stores a version of the invoice between the update's write and the
              // `afterChange` hooks. With versions the status therefore stays in the update's
              // own write, or every version would be stored with the status of the one before.
              // The status is read once more instead, as late as a hook can, which leaves the
              // moment of the write itself.
              if (collection?.versions) {
                const current = (await readStored(req, originalDoc.id))?.status
                if (current !== undefined && !mayStillSetStatus(originalDoc.status, current, value)) {
                  throw staleStatus(current)
                }
                return undefined
              }
              const pending = pendingStatus.get(req) ?? new Map<string, PendingStatus>()
              pendingStatus.set(req, pending)
              pending.set(String(originalDoc.id), { read: originalDoc.status, wanted: value })
              delete siblingData.status
              return undefined
            }
            try {
              return await decide()
            } finally {
              // The hooks of `paidAt` and `payment` wait for this (see `statusDecisions`).
              statusDecisions.get(req)?.get(String(originalDoc?.id))?.decided()
            }
          },
          leaveUnchangedOut(),
        ],
        beforeValidate: [
          // Before any other rule on the status: a save made from an older copy of the
          // invoice is refused as a whole.
          refuseStaleSave('invoice'),
          // `paid` says that money was received. An update leaves it only when the caller
          // decided that on the invoice as it is now, not when a client sends along the
          // status it read at some earlier moment.
          (args) => {
            const { operation, originalDoc, value } = args
            if (operation !== 'update' || originalDoc?.status !== 'paid' || typeof value !== 'string' || value === 'paid') {
              return undefined
            }
            if (!mayUndoSettlement(args)) {
              throw settlementKept('invoice', 'paid', `setting its status to ${value}`, args)
            }
            return undefined
          },
          // A caller of the API who takes a draft out of `draft` issues it with the date the
          // draft has, or the one sent along. That date has to pass the same rule as a date
          // sent on a create: a draft that was dated last year and is finalized now would
          // otherwise still join last year's series. Judged before any number is drawn.
          (args) => {
            const { operation, originalDoc, siblingData, value } = args
            if (numbering?.assign !== 'finalize' || operation !== 'update' || !originalDoc || !forApiCaller(args)) {
              return undefined
            }
            const leavesDraft = originalDoc.status === 'draft' && typeof value === 'string' && value !== 'draft'
            if (!leavesDraft || !isDraftPlaceholder(originalDoc.number as string | undefined)) {
              return undefined
            }
            // Fields are filled in from the stored invoice one by one; `issuedAt` comes after
            // this field, so a date that was not sent is not in the data yet.
            const date: unknown = siblingData?.issuedAt === undefined ? originalDoc.issuedAt : siblingData.issuedAt
            if (typeof date === 'string' && !Number.isNaN(new Date(date).getTime())) {
              assertIssuableDate(new Date(date), numbering)
            }
            return undefined
          },
        ],
        // A copy starts as a draft: it has not been sent to anyone and nothing was paid on
        // it, whatever the state of the invoice it was copied from.
        beforeDuplicate: [() => 'draft'],
      },
      options: INVOICE_STATUSES.map((value) => ({ label: value.charAt(0).toUpperCase() + value.slice(1), value })),
      required: true,
      // What Payload checks for a required select, with one exception: an update that leaves
      // the status as it is does not write it (see `leaveUnchangedOut`) and so has no value.
      validate: (value: unknown, { operation }: { operation?: string }) => {
        if (value === undefined && operation === 'update') {
          return true
        }
        if (value === undefined || value === null || value === '') {
          return 'This field is required.'
        }
        return typeof value === 'string' && INVOICE_STATUSES.includes(value) ? true : 'This field has an invalid selection'
      },
    },
    {
      name: 'currency',
      type: 'text',
      admin: {
        description: 'ISO 4217 currency code (e.g., USD, EUR)',
      },
      defaultValue: 'USD',
      maxLength: 3,
      required: true,
    },
    {
      name: 'items',
      type: 'array',
      admin: {
        // Custom row labeling can be added here when needed
      },
      fields: [
        {
          name: 'description',
          type: 'text',
          admin: {
            width: '40%',
          },
          required: true,
        },
        {
          name: 'quantity',
          type: 'number',
          admin: {
            width: '15%',
          },
          defaultValue: 1,
          min: 1,
          required: true,
        },
        {
          name: 'unitAmount',
          type: 'number',
          admin: {
            description: 'Amount in cents. Negative for a credit line',
            width: '20%',
          },
          required: true,
        },
        {
          name: 'totalAmount',
          type: 'number',
          admin: {
            description: 'Calculated: quantity × unitAmount',
            readOnly: true,
            width: '20%',
          },
        },
        {
          name: 'taxCategory',
          type: 'text',
          admin: {
            description: taxCategoryHelp,
            width: '25%',
          },
        },
        {
          name: 'taxRate',
          type: 'number',
          admin: {
            description: 'Tax rate in percent, for a line without a category. With a category: the rate that was applied',
            width: '25%',
          },
          max: 100,
          min: 0,
        },
        {
          name: 'taxLabel',
          type: 'text',
          admin: {
            description: 'What the invoice prints for this rate',
            width: '25%',
          },
        },
        {
          name: 'taxReason',
          type: 'text',
          admin: {
            description: 'Why no tax is charged (reverse charge, export, exempt)',
            width: '25%',
          },
        },
      ],
      minRows: 1,
      required: true,
    },
    {
      name: 'pricesIncludeTax',
      type: 'checkbox',
      admin: {
        description: 'The unit amounts and the discount include tax. The net amounts are then derived from them',
      },
      defaultValue: false,
    },
    {
      name: 'subtotal',
      type: 'number',
      admin: {
        description: 'Sum of all line items',
        readOnly: true,
      },
    },
    {
      name: 'discountAmount',
      type: 'number',
      admin: {
        description: 'Discount in cents, subtracted from the subtotal. Cannot exceed the subtotal',
      },
      defaultValue: 0,
      min: 0,
    },
    {
      name: 'taxAmount',
      type: 'number',
      admin: {
        description:
          'Tax amount in cents. Calculated when lines have a tax rate or category; a figure filled in here replaces the calculated tax. ' +
          'For a tax of 0 on such lines, leave 0 here and tick "Tax Overridden"',
      },
      // The default is the one the column has had since before tax was calculated. It stays
      // because a changed column default makes Drizzle rebuild the whole `invoices` table on
      // SQLite, and that rebuild fails for a host upgrading from 0.16.0 (it copies columns the
      // old table does not have yet). The database keeps the default; Payload never gets to
      // apply it, see the hook below. The admin panel's create form does send it, which the
      // collection's `beforeValidate` hook allows for.
      defaultValue: TAX_AMOUNT_DEFAULT,
      hooks: {
        beforeDuplicate: [
          // A copy made with Payload's duplicate is a new invoice, and its tax is calculated
          // from its own lines. Payload would hand the copy the source's `taxAmount`, and a
          // `taxAmount` in the data of a create is the host's figure: the copy would carry the
          // source's calculated tax as a frozen override that no edit of the lines changes.
          // So a figure the plugin calculated is not copied. A figure that was the host's own
          // is: the tax of an invoice without rates, and an override on an invoice with rates.
          ({ data, value }) => {
            const rated = Array.isArray(data?.items) && data.items.some(hasTaxInfo)
            return !rated || data?.taxOverridden === true ? value : null
          },
        ],
        beforeValidate: [
          // Tells an invoice that leaves the tax to the plugin from one whose host says the
          // tax is 0. Payload fills a field the caller did not send before the collection's
          // hook runs: from the stored invoice on an update, from the source on a duplicate,
          // and with the field's default otherwise, so "nothing sent" and "0 sent" would look
          // the same. A field hook still sees that nothing was sent (`siblingData` holds the
          // raw input). It then hands on the stored or copied figure, and `null` when there
          // is none, which keeps the default out: the collection hook reads `null` as "no
          // figure from the host".
          ({ previousValue, siblingData, value }) =>
            siblingData.taxAmount === undefined ? ((previousValue as null | number | undefined) ?? null) : value,
        ],
      },
    },
    {
      name: 'taxOverridden',
      type: 'checkbox',
      admin: {
        description:
          'The tax amount was filled in by hand and replaces the calculated tax. Untick to calculate it from the lines again. ' +
          'Ticked on a new invoice with the tax amount left at 0: no tax, although the lines have a rate',
      },
      defaultValue: false,
    },
    taxBreakdownField('Net and tax per tax category or rate, after discount. Calculated from the lines; empty when no line has a rate or the tax amount was filled in by hand'),
    {
      name: 'amount',
      type: 'number',
      admin: {
        description: 'Total amount: subtotal − discount + tax, or subtotal − discount when the prices include tax',
        readOnly: true,
      },
    },
    {
      name: 'issuedAt',
      type: 'date',
      admin: {
        date: {
          pickerAppearance: 'dayOnly',
        },
        description: numbering?.assign === 'finalize'
          ? 'Date of issue. Set when the invoice leaves the draft status and gets its number, unless filled in'
          : 'Date of issue. Set when the invoice is created, unless filled in',
      },
      hooks: {
        beforeChange: [leaveUnchangedOut(sameMoment)],
        beforeValidate: [
          // A caller of the API cannot date an invoice into another year or the future: the
          // date decides which series the number comes from. A date the invoice already has
          // is not judged again, so an invoice of last year can still be saved.
          (args) => {
            const { operation, originalDoc, value } = args
            if (!numbering || !forApiCaller(args) || value === null || value === undefined || value === '') {
              return undefined
            }
            refuseWhenStale('invoice', args)
            const date = new Date(value as string)
            if (Number.isNaN(date.getTime())) {
              throw refusal('The date of issue is not a valid date', { path: 'issuedAt' })
            }
            const stored: unknown = operation === 'update' ? originalDoc?.issuedAt : undefined
            if (!stored || !sameMoment(stored, value)) {
              assertIssuableDate(date, numbering)
            }
            return undefined
          },
        ],
        // A copy is issued when it is created (or finalized), not when its original was.
        beforeDuplicate: [clearOnDuplicate],
      },
    },
    {
      name: 'dueDate',
      type: 'date',
      admin: {
        date: {
          pickerAppearance: 'dayOnly',
        },
      },
      hooks: {
        // A copy gets the default term counted from its own creation.
        beforeDuplicate: [clearOnDuplicate],
      },
    },
    {
      name: 'paidAt',
      type: 'date',
      admin: {
        // Also shown on an invoice that is not `paid` but has a value: a void or uncollectible
        // invoice that a payment arrived for keeps its status and records the money here.
        condition: (data) => data.status === 'paid' || !!data.paidAt,
        description: 'When the invoice was paid, or when a payment arrived for an invoice that was already void or uncollectible',
        readOnly: true,
      },
      hooks: {
        // A save that overlaps the payment's arrival read the invoice without this date, and
        // must not write that emptiness back over it.
        beforeChange: [leaveUnchangedOut(sameMoment), writeWithPendingStatus('paidAt')],
        beforeValidate: [keepWhatThePaymentRecorded('paidAt', 'removing the date it was paid')],
        // The payment was made on the original, not on its copy.
        beforeDuplicate: [clearOnDuplicate],
      },
    },
    {
      name: 'payment',
      type: 'relationship',
      admin: {
        // Staff have to see the payment on a closed invoice to refund it or reopen the invoice
        condition: (data) => data.status === 'paid' || !!data.payment,
        description: 'The payment that paid the invoice. On a void or uncollectible invoice: a payment that arrived after the invoice was closed',
        position: 'sidebar',
      },
      hooks: {
        // As for `paidAt`: an overlapping save keeps the link the payment has just stored.
        // An update that starts to record a payment writes itself into that payment before
        // its own write, and is refused when the payment has gone to another invoice.
        // Once the invoice is stored, the payment is asked whether it still points at it: a
        // request that lost its transaction in between has stored the invoice without the link.
        beforeChange: [leaveUnchangedOut(sameDocument), links.invoiceLinksPayment, writeWithPendingStatus('payment')],
        beforeValidate: [
          keepWhatThePaymentRecorded('payment', 'removing its payment'),
          refuseLinkCallerMayNotMake({ field: 'payment', targetSlug: paymentsSlug, what: 'invoice' }),
          links.invoiceMayRecordPayment,
        ],
        // The payment paid the original; a copy linked to it would look paid.
        beforeDuplicate: [clearOnDuplicate],
      },
      relationTo: paymentsSlug,
    },
    {
      name: 'notes',
      type: 'textarea',
      admin: {
        description: 'Internal notes',
      },
    },
    {
      name: 'customerNotes',
      type: 'textarea',
      admin: {
        description:
          'Text for the customer, printed on the invoice PDF under the totals. Empty: the text of the invoicePdf.notes option.',
      },
    },
    {
      name: 'metadata',
      type: 'json',
      admin: {
        description: 'Additional invoice metadata',
      },
    },
  ]

  const baseConfig: CollectionConfig = {
    slug: invoicesSlug,
    access: resolveAccess(pluginConfig.collections?.invoices),
    admin: {
      defaultColumns: ['number', 'customerInfo.name', 'status', 'amount', 'currency', 'dueDate'],
      group: 'Billing',
      useAsTitle: 'number',
    },
    // The PDF endpoint exists only with the `invoicePdf` option, and not with `endpoint: false`.
    ...(pluginConfig.invoicePdf && (pluginConfig.invoicePdf === true || pluginConfig.invoicePdf.endpoint !== false)
      ? { endpoints: [invoicePdfEndpoint(pluginConfig, invoicesSlug)] }
      : {}),
    fields,
    hooks: {
      // An invoice request over REST that failed for a reason that passes: MongoDB ended it
      // because another request wrote the same invoice, or the SQLite file was locked by
      // another program. Both are answered with a 503 that says so, see the two functions.
      afterError: [({ error, req }) => writeConflictAnswer(error) ?? sqliteBusyAnswer(req.payload, error)],
      afterChange: [
        async (args) => {
          const { doc, operation, req } = args
          const logger = createContextLogger(req.payload, 'Invoices Collection')

          await keepUpdatedAtMoving(invoicesSlug)(args)
          await writePendingStatus(req, doc)
          // Everything this update writes to the invoice is stored now, the payment it starts
          // to record included, which on a database without transactions is written with the
          // status by the statement above.
          if (operation === 'update') {
            await links.confirmLinkedPayment(req, doc, args.previousDoc)
          }

          // An invoice that is not a draft should not keep a draft's placeholder. The plugin's
          // `beforeChange` hook numbers a draft when the update takes it out of `draft`, but
          // it can only see the status as it is when that hook runs: a hook of the host that
          // runs later (one added after the plugin's, or a hook on the `status` field) can
          // still change it, and no hook runs after all of those and before the write. So
          // the stored invoice is looked at here, and one that was issued without a number
          // gets its number and date now, in the same transaction where there is one.
          //
          // When that fails (the series cannot be reached, another invoice took the number at
          // the same moment) the request fails. With a transaction that takes the stored
          // status back with it. Without one the write has happened, so the invoice is set
          // back to `draft` first: it is a draft again, as before the request, and not an
          // issued invoice without a number. (What this cannot reach is an update that never
          // gets here: with `versions` on, on a database without transactions, a hook of the
          // host that throws after the write and before this hook leaves the status stored
          // with the placeholder.)
          if (numbering?.assign === 'finalize' && doc.status !== 'draft' && isDraftPlaceholder(doc.number)) {
            try {
              const issued = await issue(req, doc, doc.issuedAt)
              let written: boolean
              try {
                written = await replaceUniqueText(req, { collection: invoicesSlug, expected: doc.number, field: 'number', value: issued.number })
              } catch (error) {
                throw isUniqueViolation(error)
                  ? refusal('Another invoice took the next number of the series at the same moment. Try again.', { status: 409 })
                  : error
              }
              if (!written) {
                throw refusal('The invoice was changed while it was being issued. Try again.', { status: 409 })
              }
              await writeDocumentFields(req.payload, req, {
                id: doc.id,
                collection: invoicesSlug,
                // With the `updatedAt` of the write just made: the caller is answered with that
                // one, and a later save that sends it back must not look older than the invoice.
                dates: { issuedAt: issued.issuedAt, updatedAt: doc.updatedAt },
              })
              doc.number = issued.number
              doc.issuedAt = issued.issuedAt
            } catch (error) {
              if ((await getTransactionID(req.payload, req)) === undefined) {
                await writeDocumentFields(req.payload, req, { id: doc.id, collection: invoicesSlug, texts: { status: 'draft' } })
                  .catch((undoError: unknown) => {
                    logger.error(
                      `Invoice ${String(doc.id)} was stored as ${String(doc.status)} without a number, and could not be set back to draft: ` +
                        (undoError instanceof Error ? undoError.message : String(undoError)),
                    )
                  })
              }
              throw error
            }
          }

          if (operation === 'create') {
            // Debug: the caller that created the invoice knows it did, and at info a seed that
            // creates many invoices would print one line for each.
            logger.debug(`Invoice created: ${doc.number}`)

            // A new invoice that records a payment is written into that payment, now that it
            // has an id. Creating the invoice locks the payment row until this request's
            // transaction ends (the invoice points at it), so the payment is updated inside
            // that transaction. Any failure of that fails the request and the invoice is not
            // kept (see `paymentLinks`): an invoice stored with a payment that does not point
            // back at it is what the rule between the two forbids.
            if (doc.payment) {
              await links.linkNewInvoice(req, doc)
            }
          }

          // An invoice that is marked paid does not change its linked payment. Whether that
          // payment was collected is for its provider to say (webhook or sync) or for an explicit
          // update of the payment: an invoice can be settled by hand, for example by a bank
          // transfer, while the provider payment was never paid and must not become refundable.
          return doc
        },
      ] satisfies CollectionAfterChangeHook<Invoice>[],
      afterOperation: [answerWithStoredDocument(invoicesSlug)],
      beforeChange: [
        async ({ data, operation, req, originalDoc }) => {
          if (operation === 'update' && originalDoc) {
            awaitStatusDecision(req, originalDoc.id)
          }

          // Sync customer info from relationship if extractor is provided
          if (customerRelationSlug && customerInfoExtractor && data.customer) {
            // Check if customer changed or this is a new invoice
            const customerChanged = operation === 'create' ||
              (originalDoc && originalDoc.customer !== data.customer)

            if (customerChanged) {
              // A customer id that matches no document is the caller's to correct, so it is
              // refused with the reason. `disableErrors` returns null for it instead of
              // throwing NotFound, which keeps this case apart from an extractor that throws.
              const customer: unknown = await req.payload.findByID({
                collection: customerRelationSlug as never,
                disableErrors: true,
                id: data.customer as never,
                req,
              })
              if (!customer) {
                throw refusal('The selected customer does not exist', { path: 'customer' })
              }

              try {
                // Awaited, so an extractor may be async. A promise read as the result has none
                // of the fields, and the invoice would be stored with an empty customer
                // snapshot and no error. A plain object passes through `await` unchanged.
                const extractedInfo = await customerInfoExtractor(customer)

                // Update the invoice data with extracted info
                data.customerInfo = {
                  name: extractedInfo.name,
                  email: extractedInfo.email,
                  phone: extractedInfo.phone,
                  company: extractedInfo.company,
                  taxId: extractedInfo.taxId,
                }

                if (extractedInfo.billingAddress) {
                  data.billingAddress = extractedInfo.billingAddress
                }
              } catch (error) {
                // A throwing extractor is a fault in the host's code, not in the request: the
                // cause goes to the log and the request fails without details (HTTP 500).
                const logger = createContextLogger(req.payload, 'Invoices Collection')
                logger.error(`Failed to extract customer info: ${String(error)}`)
                throw new Error('Failed to extract customer information')
              }
            }
          }

          // A date that cannot be read is refused here: the hooks below use it to find the
          // year, and Payload validates fields only after this hook has run.
          if (data.issuedAt !== undefined && data.issuedAt !== null &&
              (typeof data.issuedAt !== 'string' || Number.isNaN(new Date(data.issuedAt).getTime()))) {
            throw refusal('The date of issue is not a valid date', { path: 'issuedAt' })
          }
          // JavaScript reads more date notations than the databases do: "2026" or
          // "+002026-06-15T00:00:00Z" is a date here and an error in Postgres. Storing the
          // date in the one notation every database takes keeps the three in step.
          if (typeof data.issuedAt === 'string') {
            data.issuedAt = new Date(data.issuedAt).toISOString()
          }

          // An update that gives an invoice another number relies on the database to refuse a
          // number that is in use. Where that cannot be made sure of (MongoDB whose unique
          // index cannot be built because two invoices already share a number), the number is
          // looked up instead, so that such a pair can still be repaired through the API.
          if (operation === 'update' && typeof data.number === 'string' && data.number !== originalDoc?.number) {
            try {
              await ensureUniqueIndex(req.payload, invoicesSlug, 'number')
            } catch (error) {
              if (await isInvoiceNumberTaken(req, invoicesSlug, data.number, originalDoc?.id)) {
                throw refusal('Another invoice has this number', { path: 'number', status: 409 })
              }
              req.payload.logger.error(String(error))
            }
          }

          const storedNumber = operation === 'update' ? originalDoc?.number : undefined
          if (operation === 'update' && typeof data.number === 'string' && data.number.trim() !== '' && data.number !== storedNumber) {
            // Spaces around a number are typing errors, on an update as on a create.
            data.number = withoutPadding(data.number)
          }

          // An issued invoice keeps a date of issue. `null` here is a date the request cleared
          // in so many words: a field it did not send carries the stored value by now. An
          // invoice that never had one (issued by a version that did not date invoices) can
          // still be saved, and a draft can lose its date again.
          if (
            operation === 'update' &&
            data.issuedAt === null &&
            originalDoc?.issuedAt &&
            originalDoc.status !== 'draft' &&
            (data.status ?? originalDoc.status) !== 'draft'
          ) {
            throw refusal('An issued invoice keeps its date of issue; it can be changed, not removed', { path: 'issuedAt' })
          }

          // A change of status rests on the status this request read. See the function.
          if (operation === 'update' && originalDoc && data.status !== undefined && data.status !== originalDoc.status) {
            await refuseStaleStatus(req, originalDoc, data.status)
          }

          if (operation === 'create') {
            // Normalize and validate the ISO 4217 currency code
            if (data.currency) {
              data.currency = data.currency.toUpperCase()
              if (!isValidCurrencyCode(data.currency)) {
                throw refusal('Currency must be a valid ISO 4217 code', { path: 'currency' })
              }
            }

            // A draft has not been issued yet when numbers are assigned on finalizing: it gets
            // a placeholder now, and its number and date of issue when it leaves `draft`.
            const staysUnissued = numbering?.assign === 'finalize' && data.status === 'draft'

            // Generate the invoice number if none was provided (a blank one counts as not
            // provided). The `number` field's validator relies on this running first: it rejects
            // an empty number. A number the caller passed is left alone and does not move the
            // counter: when it is in use, the unique index reports that on the field.
            if (!data.number?.trim()) {
              if (!numbering) {
                data.issuedAt ??= new Date().toISOString()
                data.number = await drawTimestampNumber(req, generateInvoiceNumber)
              } else if (staysUnissued) {
                data.number = await drawTimestampNumber(req, generateDraftPlaceholder)
              } else {
                Object.assign(data, await issue(req, data, data.issuedAt))
              }
            } else {
              // Spaces around a number the caller passed are typing errors, and would make
              // `INV-2026-0007 ` a different number from the `INV-2026-0007` of the series.
              data.number = withoutPadding(data.number)
              if (!staysUnissued) {
                data.issuedAt ??= new Date().toISOString()
              }
            }

            // Set due date if not provided (30 days from now)
            if (!data.dueDate) {
              const dueDate = new Date()
              dueDate.setDate(dueDate.getDate() + 30)
              data.dueDate = dueDate.toISOString()
            }
          }

          // With numbers assigned on finalizing, a draft that moves to another status is issued
          // here: its placeholder is replaced by the next number of the series. Three things
          // have to hold, so that an invoice draws a number once and only when it is issued:
          // the stored invoice is a draft, the update takes it out of draft, and the stored
          // number is still a placeholder. An invoice that already has a number (given by the
          // caller, or from before the option was set) keeps it, also when it was set back to
          // draft in between, and so does one whose number the host later overwrote with
          // something that merely looks like a placeholder.
          if (operation === 'update' && numbering?.assign === 'finalize' && originalDoc) {
            const status = data.status ?? originalDoc.status
            const number = data.number ?? originalDoc.number
            const stored = originalDoc.number
            const leavesDraft = originalDoc.status === 'draft' && !!status && status !== 'draft'
            if (leavesDraft && isDraftPlaceholder(number) && typeof stored === 'string' && isDraftPlaceholder(stored)) {
              Object.assign(data, await finalize(req, originalDoc, data))
            }
          }

          // Every invoice that leaves `draft` has a date of issue from then on. The branches
          // above date an invoice together with its number; this covers the draft that got
          // its number some other way (written by the host, or by a version that did not date
          // invoices) and is issued now.
          if (
            operation === 'update' &&
            originalDoc?.status === 'draft' &&
            !!data.status &&
            data.status !== 'draft' &&
            !data.issuedAt
          ) {
            data.issuedAt = new Date().toISOString()
          }

          // Set paid date when status changes to paid
          if (data.status === 'paid' && !data.paidAt) {
            data.paidAt = new Date().toISOString()
          }
        },
      ] satisfies CollectionBeforeChangeHook<Invoice>[],
      beforeOperation: [
        noteSentUpdatedAt,
        async ({ args, operation, req }) => {
          // A delete of one invoice first waits for a request that is changing that invoice's
          // status, and Payload reads the invoice only after that. Otherwise a delete that
          // found a draft (and passed an access rule that allows deleting drafts only) removes
          // the invoice a moment after another request issued it, and its number is gone
          // from the series. Now the access rule is applied to the invoice as issued. Only
          // where the database can hold a row for a transaction, which is Postgres; a delete
          // of several invoices by a query is not held up.
          if (operation === 'delete') {
            const { id } = args as { id?: number | string }
            if (
              numbering &&
              id !== undefined &&
              req.payload.db.name === 'postgres' &&
              (await getTransactionID(req.payload, req)) !== undefined
            ) {
              await claimByUniqueText(req, { collection: invoicesSlug, field: 'id', read: 'status', value: id })
            }
            return args
          }
          // An update of one invoice that sets a status: the status that is stored now, before
          // anything else of the update runs, is what the caller's wish is measured against
          // when the update comes to read another one (see `refuseStaleStatus`).
          const updated = args as { data?: { status?: unknown }; id?: number | string }
          if (operation === 'update' && updated.id !== undefined) {
            const starts = statusAtStart.get(req) ?? new Map<string, { committed: boolean; status: unknown }>()
            statusAtStart.set(req, starts)
            // What an earlier update of this invoice in the same request noted says nothing
            // about this one.
            starts.delete(String(updated.id))
            if (typeof updated.data?.status === 'string') {
              // An id that matches no invoice is Payload's to report, when it reads the invoice.
              const committed = req.payload.db.name === 'mongoose' && (await getTransactionID(req.payload, req)) !== undefined
              const stored = await readStatus(req, updated.id, committed)
              if (stored !== undefined) {
                starts.set(String(updated.id), { committed, status: stored })
              }
            }
          }
          if (operation !== 'create' && operation !== 'update') {
            return args
          }
          const { data } = args as { data?: Partial<Invoice> }

          // A copy made with Payload's duplicate starts as a draft (see the `status` field's
          // `beforeDuplicate` hook). Data sent along with the duplicate is laid over the copy
          // after that hook has run, so a status in it is taken out here: the copy of a paid
          // invoice would otherwise be a paid invoice that nobody paid.
          const { duplicateFromID } = args as { duplicateFromID?: unknown }
          if (operation === 'create' && duplicateFromID !== undefined && duplicateFromID !== null && data && 'status' in data) {
            delete data.status
          }

          // The hooks below and Payload's unique check both treat `number` as text. A number
          // or an object from a JSON body is refused here, as a fault in the request.
          const sentNumber: unknown = data?.number
          if (sentNumber !== undefined && sentNumber !== null && typeof sentNumber !== 'string') {
            throw refusal('The invoice number must be text', { path: 'number' })
          }

          // `items` has to be a list of lines. Payload's array field takes a number as a count
          // of rows: it stores the invoice without lines, with totals that were never
          // calculated (on create) or that belong to the lines it has just removed (on update).
          const sentLines: unknown = data?.items
          if (sentLines !== undefined && sentLines !== null && !Array.isArray(sentLines)) {
            throw refusal('items must be a list of invoice lines', { path: 'items' })
          }

          // Text in a figure is judged as the caller sent it, before Payload reads it as a number.
          refuseNumberText(data, INVOICE_NUMBER_FIELDS)

          // No invoice gets a number before the database refuses two invoices with one number
          // (see `ensureUniqueIndex`: on MongoDB that index may still be missing after a start).
          // Checked here, before the request's transaction has run anything, for every
          // operation that can store a number: a create, and an update that sets a status
          // other than `draft` (which numbers a draft with `assign: 'finalize'`).
          const finalizes =
            numbering?.assign === 'finalize' && operation === 'update' && !!data?.status && data.status !== 'draft'
          if (operation === 'create' || finalizes) {
            await ensureUniqueIndex(req.payload, invoicesSlug, 'number')
          }
          return args
        },
      ] satisfies CollectionBeforeOperationHook[],
      beforeValidate: [
        async ({ data, operation, originalDoc, req }) => {
          if (!data) {return}

          // With a customer collection an invoice is billed either to a customer record or to a
          // guest described by the snapshot alone. This holds with an extractor too: the extractor
          // only fills the snapshot when a customer is selected, so a host that sells to both
          // members and guests can still invoice a guest by supplying the name and email itself.
          if (customerRelationSlug &&
              !data.customer && (!data.customerInfo?.name || !data.customerInfo?.email)) {
            throw refusal('Either select a customer or provide customer information')
          }

          // If no customer collection, ensure customer info is provided
          if (!customerRelationSlug && (!data.customerInfo?.name || !data.customerInfo?.email)) {
            throw refusal('Customer name and email are required')
          }

          // The ISO 4217 currency code. Checked on create and whenever an update changes it.
          // An update that leaves it alone is not held up by a code an earlier version stored
          // unchecked: a payment that arrives for such an invoice must still be able to mark it
          // paid. The `beforeChange` hook below checks the code of a new invoice as well, and
          // puts it in capitals; this check comes first so that a value that is not text is
          // refused here and never reaches that hook's `toUpperCase`. An update keeps the
          // capitalisation it sends, as it always did: settlement compares codes without
          // regard to case.
          const stored = operation === 'update' ? originalDoc : undefined
          if (data.currency !== undefined && data.currency !== null && data.currency !== stored?.currency) {
            const currency: unknown = data.currency
            if (typeof currency !== 'string' || !isValidCurrencyCode(currency.toUpperCase())) {
              throw refusal('Currency must be a valid ISO 4217 code', { path: 'currency' })
            }
          }

          // The totals are calculated again on every write. Payload completes an update from
          // the stored invoice before this hook runs, so the lines, the discount and the tax
          // figure are all here whatever the request sent, and the stored totals always agree
          // with the stored lines. A total the caller sends is overwritten.
          const storedItems = stored?.items
          // Checked in `beforeOperation` for what a caller sends; once more here, for data
          // that a hook of the host changed since, because the code below relies on it.
          if (data.items !== undefined && data.items !== null && !Array.isArray(data.items)) {
            throw refusal('items must be a list of invoice lines', { path: 'items' })
          }
          const sentItems: unknown[] | undefined = Array.isArray(data.items) ? data.items : undefined
          if (sentItems) {
            await refuseRowIdsInUse(req, { collection: invoicesSlug, documentId: stored?.id, field: 'items', rows: sentItems, storedRows: storedItems })
          }
          // 0.16.0 stored "not a number" in these two figures when it was sent text for them,
          // and counted the figure as 0 in the amount. Payload has filled the stored value
          // in where the request left the field out, so it is still unreadable here. It
          // counts as 0, as before, and 0 is what this update stores for it; the update is not
          // refused for a value it did not send. (An empty `taxAmount` is "no figure from
          // the host", which the calculation below turns into 0 for an invoice without rates.)
          if (stored && isUnreadable(stored.discountAmount) && isUnreadable(data.discountAmount)) {
            data.discountAmount = 0
          }
          if (stored && isUnreadable(stored.taxAmount) && isUnreadable(data.taxAmount)) {
            data.taxAmount = null
          }
          if (!sentItems && !Array.isArray(storedItems)) {
            // No lines at all: the `items` field's own `required` validation reports it.
            return
          }

          /**
           * Checks every figure the totals depend on and calculates them. Throws a refusal
           * (HTTP 400 naming the field) for a figure that is not a whole number in range, so
           * nothing is written and no arithmetic runs on a fraction, a `NaN` or an amount too
           * large to be exact.
           */
          const settleTotals = () => {
            // Lines that are sent get their line total and their tax fields settled. Stored
            // lines that are not sent are used as they are. A missing quantity or unit amount
            // is left to the field's own `required` validation, which runs after this hook and
            // refuses the write. No totals are calculated for such a request: a line counted
            // as 0 would otherwise be reported as a discount above the subtotal.
            let incomplete = false
            const items = sentItems
              ? resolveLineTax(
                  sentItems.map((raw, index) => {
                    const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Invoice['items'][number]
                    const quantity: unknown = item.quantity ?? null
                    const unitAmount: unknown = item.unitAmount ?? null
                    incomplete ||= quantity === null || unitAmount === null
                    const total =
                      BigInt(quantity === null ? 0 : requireWholeAmount(quantity, `items.${index}.quantity`, 1)) *
                      // A negative unit amount is a credit line, such as a credit for the unused
                      // part of a plan. What it may do to the total is checked below.
                      BigInt(unitAmount === null ? 0 : requireWholeAmount(unitAmount, `items.${index}.unitAmount`, -MAX_AMOUNT))
                    if (total > BigInt(MAX_AMOUNT) || total < -BigInt(MAX_AMOUNT)) {
                      throw refusal(`items.${index}.totalAmount (quantity × unitAmount) cannot exceed ${MAX_AMOUNT}`, {
                        path: `items.${index}.totalAmount`,
                      })
                    }
                    return { ...item, totalAmount: Number(total) }
                  }),
                  storedItems,
                  taxCategories,
                )
              : (storedItems ?? [])
            if (incomplete) {
              return
            }

            const subtotal = items.reduce((sum, item, index) => sum + BigInt(requireWholeAmount(item.totalAmount ?? 0, `items.${index}.totalAmount`, -MAX_AMOUNT)), 0n)
            if (subtotal > BigInt(MAX_AMOUNT)) {
              throw refusal(`subtotal cannot exceed ${MAX_AMOUNT}`, { path: 'subtotal' })
            }
            // Credit lines may reduce an invoice to 0 and no further: an invoice below 0 is a
            // credit note, which no payment provider can collect.
            const belowZero = () => refusal('The credit lines take the invoice total below 0', { path: 'amount' })
            if (subtotal < 0n) {
              throw belowZero()
            }

            // A discount is one invoice-level figure, so the lines keep showing the undiscounted
            // prices and the invoice can print the discount as its own row. It may not exceed the
            // subtotal: a larger discount would turn the invoice into a credit, which no payment
            // provider can collect.
            const sentDiscount: unknown = data.discountAmount ?? null
            const discountAmount = sentDiscount === null ? 0 : requireWholeAmount(sentDiscount, 'discountAmount')
            if (BigInt(discountAmount) > subtotal) {
              throw refusal('Discount cannot exceed the invoice subtotal', { path: 'discountAmount' })
            }

            // Whose figure the tax is: the host's, or the plugin's own calculation. `hostTax` is
            // the host's figure, or `null` when there is none and the plugin calculates (which
            // gives 0 for an invoice without rates).
            // - On create, a `taxAmount` in the data is the host's figure. One value is not
            //   enough to say so: 0 on an invoice with rates, see below.
            // - On update, `taxAmount: null` withdraws the host's figure, and so does unticking
            //   `taxOverridden`. A `taxAmount` that differs from the stored one is a new figure
            //   of the host's.
            // - A `taxAmount` equal to the stored one says nothing: the admin panel sends every
            //   field back, and Payload fills in what a request leaves out. Whose figure it is
            //   then follows from the stored invoice. With rates on its lines the stored figure
            //   was calculated unless `taxOverridden` says otherwise, and a calculated figure
            //   is never kept: it is calculated again, also when the lines no longer have a
            //   rate, where it becomes 0. Without rates on the stored lines the stored figure
            //   was the host's, and it stays for as long as the lines have no rates; once a
            //   line gets one, the plugin calculates.
            const rated = items.some(hasTaxInfo)
            const sentTax: unknown = data.taxAmount ?? null
            let hostTax: null | number
            if (sentTax === null) {
              hostTax = null
            } else if (!stored) {
              hostTax = requireWholeAmount(sentTax, 'taxAmount')
              // 0 is the field's default, and the admin panel's create form sends the default
              // of every field the user left alone. A 0 on a new invoice whose lines have
              // rates therefore says nothing about whose figure it is, and read as the
              // host's it would store an invoice with 21% lines and no tax. It counts as "not
              // sent" and the tax is calculated, unless the request also says
              // `taxOverridden: true` ("Tax Overridden" ticked in the form), which is how a
              // caller stores a tax of 0 on lines with rates on purpose. A JSON body over REST,
              // GraphQL and the Local API are held to the same rule: nothing in the data
              // tells them from the form. Any other figure is the host's without the flag.
              if (hostTax === TAX_AMOUNT_DEFAULT && rated && data.taxOverridden !== true) {
                hostTax = null
              }
            } else if (data.taxOverridden === false && stored.taxOverridden === true) {
              hostTax = null
            } else if (sentTax !== (stored.taxAmount ?? null)) {
              hostTax = requireWholeAmount(sentTax, 'taxAmount')
            } else if (Array.isArray(storedItems) && storedItems.some(hasTaxInfo)) {
              hostTax = stored.taxOverridden === true ? requireWholeAmount(sentTax, 'taxAmount') : null
            } else {
              hostTax = rated ? null : requireWholeAmount(sentTax, 'taxAmount')
            }

            const pricesIncludeTax = data.pricesIncludeTax === true
            // With prices that include tax the figure says how much of the total is tax, so
            // it cannot be more than the total.
            if (pricesIncludeTax && hostTax !== null && BigInt(hostTax) > subtotal - BigInt(discountAmount)) {
              throw refusal('taxAmount cannot exceed the total when the prices include tax', { path: 'taxAmount' })
            }

            let totals
            try {
              totals = calculateInvoiceTotals({
                discountAmount,
                lines: items.map((item) => ({
                  amount: item.totalAmount || 0,
                  taxCategory: item.taxCategory,
                  taxLabel: item.taxLabel,
                  taxRate: item.taxRate,
                  taxReason: item.taxReason,
                })),
                pricesIncludeTax,
                // Without rates the host's figure is the only tax there is.
                taxAmountOverride: hostTax ?? (rated ? undefined : 0),
              })
            } catch (error) {
              // A discount is spread over the tax groups in proportion to their totals, which
              // cannot be done when a credit line makes a group's total negative.
              if (error instanceof RangeError && /negative total/.test(error.message)) {
                throw refusal('A discount cannot be combined with credit lines that make the total of a tax rate negative', {
                  path: 'discountAmount',
                })
              }
              // The inputs were checked above, so what is left is a total beyond the largest
              // amount: the tax pushed `amount` over it.
              if (error instanceof RangeError) {
                throw refusal(error.message, { path: 'amount' })
              }
              throw error
            }

            if (totals.amount < 0) {
              throw belowZero()
            }

            if (sentItems) {
              data.items = items
            }
            data.subtotal = totals.subtotal
            data.taxAmount = totals.taxAmount
            data.taxOverridden = rated && hostTax !== null
            data.taxBreakdown = totals.taxBreakdown
            data.amount = totals.amount
          }

          // Whether an update leaves everything the totals depend on as it is stored. That is
          // the case for a status change, for the payment hooks that mark an invoice paid,
          // and for a save from the admin panel that edits another field.
          const same = (left: unknown, right: unknown) => (left ?? null) === (right ?? null)
          const inputsUnchanged =
            !!stored &&
            !!sentItems &&
            Array.isArray(storedItems) &&
            sentItems.length === storedItems.length &&
            same(data.discountAmount, stored.discountAmount) &&
            same(data.taxAmount, stored.taxAmount) &&
            (data.pricesIncludeTax === true) === (stored.pricesIncludeTax === true) &&
            (data.taxOverridden === true) === (stored.taxOverridden === true) &&
            sentItems.every((raw, index) => {
              const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Invoice['items'][number]
              const storedItem = storedItems[index]
              return (
                same(item.id, storedItem.id) &&
                same(item.quantity, storedItem.quantity) &&
                same(item.unitAmount, storedItem.unitAmount) &&
                same(item.taxCategory, storedItem.taxCategory) &&
                same(item.taxRate, storedItem.taxRate)
              )
            })

          try {
            settleTotals()
          } catch (error) {
            // Versions up to 0.16.0 stored figures that are refused now: a fraction of a cent,
            // a negative tax amount. An invoice that has one cannot be calculated again, but
            // an update that changes none of those figures must not fail on them: a payment
            // that arrives for such an invoice still has to mark it paid. Its lines and totals
            // then stay exactly as they are stored. The first update that does change a
            // figure gets the refusal and has to correct the old value in the same request.
            if (!(error instanceof APIError) || !stored || !inputsUnchanged) {
              throw error
            }
            // The lines keep their stored figures and tax fields. What the request changed
            // of a line besides those (its description, a field the host added) is kept.
            data.items = sentItems
              ? sentItems.map((raw, index) => {
                  const storedItem = storedItems[index]
                  const { taxCategory, taxLabel, taxRate, taxReason, totalAmount } = storedItem
                  return { ...storedItem, ...(typeof raw === 'object' && raw !== null ? raw : {}), taxCategory, taxLabel, taxRate, taxReason, totalAmount }
                })
              : storedItems
            data.subtotal = stored.subtotal
            data.taxAmount = stored.taxAmount
            data.taxOverridden = stored.taxOverridden
            data.taxBreakdown = stored.taxBreakdown
            data.amount = stored.amount
          }
        },
      ] satisfies CollectionBeforeValidateHook<Invoice>[],
    },
    timestamps: true,
  }

  // Apply collection extension function if provided
  const collectionConfig = pluginConfig.collections?.invoices
  if (typeof collectionConfig === 'object' && collectionConfig.extend) {
    return collectionConfig.extend(baseConfig)
  }

  return baseConfig
}
