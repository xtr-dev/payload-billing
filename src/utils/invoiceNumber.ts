import type { PayloadRequest } from 'payload'

import type { BillingPluginConfig, InvoiceNumberConfig, InvoiceNumberSeriesArgs } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { getTransactionID } from '@xtr-dev/payload-tx'

import { refusal } from './refusal'
import { ensureUniqueIndex, holdSequenceTurn, nextSequenceValue, raiseSequenceValue, runAfterRollback } from './sequence'

/**
 * How many numbers the invoices hook tries before it stores the invoice with the last one it
 * drew. A stored invoice with the drawn number needs another server to have drawn the same
 * three digits in the same millisecond; five in a row do not happen by chance, so reaching the
 * limit means something else is wrong, and the unique index on `number` then reports it.
 */
export const INVOICE_NUMBER_ATTEMPTS = 5

/**
 * The numbers this process generated for the millisecond in `issuedAt`. Invoices created at the
 * same moment by one server each look for a stored invoice with their number before any of them
 * is written, so that lookup cannot keep them apart; this memory can. It holds one millisecond's
 * worth of numbers and is emptied when the clock moves on.
 */
const issued = new Set<string>()
let issuedAt = 0

/** `INV-`, the time in milliseconds and three random digits, for example `INV-1797001548698-790`. */
const draw = (timestamp: number): string =>
  `INV-${timestamp}-${Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, '0')}`

/**
 * Generates a timestamp invoice number that this process has not handed out before. These are
 * the numbers of `invoiceNumbers: 'timestamp'`, and the base of a draft's placeholder.
 *
 * The number used to be `INV-` and the millisecond alone, so two invoices created within one
 * millisecond got the same number and the second failed on the unique index. Another server can
 * still generate the same number in the same millisecond (one chance in a thousand per pair);
 * `isInvoiceNumberTaken` and the unique index on the field deal with that.
 */
export const generateInvoiceNumber = (): string => {
  const timestamp = Date.now()
  if (timestamp !== issuedAt) {
    issued.clear()
    issuedAt = timestamp
  }

  let number = draw(timestamp)
  // A millisecond has a thousand numbers. When a burst has used a large part of them, drawing
  // at random stops being quick, so after twenty tries the digits are walked in order. When all
  // thousand are used the last one is returned again and the unique index refuses it.
  for (let attempt = 0; issued.has(number) && attempt < 1020; attempt += 1) {
    number =
      attempt < 20 ? draw(timestamp) : `INV-${timestamp}-${(attempt - 20).toString().padStart(3, '0')}`
  }

  issued.add(number)
  return number
}

/**
 * Tells whether a stored invoice already has this number. It reads inside the request's
 * transaction when there is one, so it sees what that transaction wrote, and it cannot see an
 * invoice that another transaction has not committed yet.
 *
 * Invoices in the trash count (a host can turn on Payload's `trash` for the collection): they
 * keep their number, and the unique index on `number` covers them like any other invoice.
 */
export const isInvoiceNumberTaken = async (
  req: PayloadRequest,
  invoicesSlug: string,
  number: string,
): Promise<boolean> => {
  const { docs } = await req.payload.find({
    collection: invoicesSlug as never,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    trash: true,
    where: { number: { equals: number } },
  })

  return docs.length > 0
}

/** The placeholder a draft carries until it is finalized: `DRAFT-<unix ms>-<three digits>`. */
const DRAFT_PLACEHOLDER = /^DRAFT-\d+-\d{3}$/

/**
 * The mark a draft carries in place of its placeholder while a request is giving it its
 * number: `ISSUING-<unix ms>-<three digits>`. The milliseconds say when the request started.
 */
const FINALIZE_CLAIM = /^ISSUING-(\d+)-\d{3}$/

/**
 * How long a finalize claim counts, in milliseconds. A request holds its claim for one draw
 * from the series, which takes milliseconds; only a server that stopped between its claim and
 * its number leaves one behind (on a database without transactions; with transactions the
 * claim is undone with the request). After this long the draft counts as unclaimed again.
 * Clocks of servers that differ by less than this do not matter.
 */
const FINALIZE_CLAIM_LIFETIME_MS = 60_000

/**
 * Tells whether `number` stands for "no number from the series yet": the placeholder of a
 * draft (`assign: 'finalize'`), or the claim of a request that is finalizing it right now. A
 * number a host wrote itself is never one, unless it has exactly one of these forms.
 */
export const isDraftPlaceholder = (number: unknown): boolean =>
  typeof number === 'string' && (DRAFT_PLACEHOLDER.test(number) || FINALIZE_CLAIM.test(number))

/**
 * Tells whether `number` is the claim of a request that is finalizing the invoice at this
 * moment. A claim older than {@link FINALIZE_CLAIM_LIFETIME_MS} is not: its request is gone.
 */
export const isLiveFinalizeClaim = (number: unknown, now = Date.now()): boolean => {
  const claimedAt = typeof number === 'string' ? FINALIZE_CLAIM.exec(number)?.[1] : undefined
  return claimedAt !== undefined && now - Number(claimedAt) < FINALIZE_CLAIM_LIFETIME_MS
}

/**
 * A placeholder for a draft. It is the timestamp number with another prefix: unique, so the
 * `number` field keeps its unique index and stays usable as the title in the admin panel, and
 * recognisable, so finalizing can tell it from a real number.
 */
export const generateDraftPlaceholder = (): string => generateInvoiceNumber().replace(/^INV-/, 'DRAFT-')

/** The mark of a request that starts finalizing a draft now, see {@link isLiveFinalizeClaim}. */
export const generateFinalizeClaim = (): string => generateInvoiceNumber().replace(/^INV-/, 'ISSUING-')

/**
 * Prepares a request that is going to draw an invoice number, before its transaction has run
 * anything: makes sure the database refuses two invoices with one number (see
 * `ensureUniqueIndex`: on MongoDB that index may still be missing after a start), and on
 * MongoDB with transactions takes the request's turn in the queue (see `holdSequenceTurn`).
 * On other databases it returns at once.
 *
 * The turn has to be taken before the transaction's first operation. A request that reads or
 * writes first and lines up later can be ended with a write conflict when another request
 * commits a number in between, so every operation of the plugin that may end in an invoice
 * being numbered calls this at its start: creating or finalizing an invoice, and marking a
 * payment as succeeded, which settles (and with `assign: 'finalize'` issues) its invoice.
 */
export const lineUpForInvoiceNumber = async (req: PayloadRequest, invoicesSlug: string, sequencesSlug: string): Promise<void> => {
  await ensureUniqueIndex(req.payload, invoicesSlug, 'number')
  await holdSequenceTurn(req, sequencesSlug, 'invoice-numbers')
}

/** `invoiceNumbers` with every default filled in. */
export interface InvoiceNumbering {
  assign: 'create' | 'finalize'
  format: NonNullable<InvoiceNumberConfig['format']>
  reset: 'never' | 'yearly'
  series: (args: InvoiceNumberSeriesArgs) => string
  startAt: (args: { series: string } & InvoiceNumberSeriesArgs) => number
  timeZone: string
}

/**
 * Fills in the defaults of the `invoiceNumbers` option. Returns `null` for `'timestamp'`: the
 * numbers of 0.16 and older, which use no counter.
 *
 * Throws on a value that cannot work (an unknown time zone, a misspelled `assign` or `reset`,
 * a `startAt` that is not a whole number), so that a typing error stops Payload at startup. A
 * misspelled choice would otherwise be read as the default, and a wrong time zone would only
 * show on the first invoice of the new year.
 */
export const resolveInvoiceNumbering = (option: BillingPluginConfig['invoiceNumbers']): InvoiceNumbering | null => {
  if (option === 'timestamp') {
    return null
  }
  if (option !== undefined && (option === null || typeof option !== 'object' || Array.isArray(option))) {
    throw new Error(`invoiceNumbers: expected 'timestamp' or an object of options, got ${JSON.stringify(option)}`)
  }
  const { assign = 'create', format, reset = 'yearly', series = 'invoice', startAt = 1, timeZone = 'UTC' } = option ?? {}
  const shown = (value: unknown) => (typeof value === 'function' ? 'a function' : JSON.stringify(value))
  if (assign !== 'create' && assign !== 'finalize') {
    throw new Error(`invoiceNumbers.assign: expected 'create' or 'finalize', got ${shown(assign)}`)
  }
  if (reset !== 'yearly' && reset !== 'never') {
    throw new Error(`invoiceNumbers.reset: expected 'yearly' or 'never', got ${shown(reset)}`)
  }
  if (format !== undefined && typeof format !== 'function') {
    throw new Error(`invoiceNumbers.format: expected a function, got ${shown(format)}`)
  }
  if (typeof series !== 'function' && (typeof series !== 'string' || series.trim() === '')) {
    throw new Error(`invoiceNumbers.series: expected a name or a function, got ${shown(series)}`)
  }
  if (typeof startAt !== 'function' && (!Number.isSafeInteger(startAt) || startAt < 0)) {
    throw new Error(`invoiceNumbers.startAt: expected a whole number of 0 or more, or a function, got ${shown(startAt)}`)
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone })
  } catch {
    throw new Error(`invoiceNumbers.timeZone: "${timeZone}" is not a time zone this runtime knows (use an IANA name such as "Europe/Amsterdam")`)
  }
  return {
    assign,
    format:
      format ??
      (({ sequence, year }) => {
        const padded = String(sequence).padStart(4, '0')
        return reset === 'yearly' ? `INV-${year}-${padded}` : `INV-${padded}`
      }),
    reset,
    series: typeof series === 'function' ? series : () => series,
    startAt: typeof startAt === 'function' ? startAt : () => startAt,
    timeZone,
  }
}

/**
 * The calendar year `date` falls in for someone in `timeZone`. An invoice issued at 23:30 UTC on
 * 31 December belongs to the new year in Amsterdam (00:30 there) and to the old one in UTC, so
 * which series it joins depends on this.
 */
export const yearInTimeZone = (date: Date, timeZone: string): number =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(date))

/**
 * How far ahead of the clock a date of issue from a caller may lie, in milliseconds. A day,
 * because the admin panel's date field stores the chosen day at noon in the browser's time
 * zone: "today", picked in the morning or from a time zone ahead of the server, lies hours in
 * the future. Anything later is an invoice issued on a day that has not come.
 */
const ISSUED_AT_TOLERANCE_MS = 24 * 60 * 60_000

/**
 * Checks a date of issue that came from a caller of the API (not from the host's own code)
 * against what such a caller may choose, and throws a 400 on `issuedAt` otherwise.
 *
 * The date of issue decides which series an invoice joins. Without a limit, anyone who may
 * create invoices could take next year's first number today, and a typing error in a year
 * would start a series of its own. So a caller's date has to lie in the current calendar year
 * (when the series start again each year) and not after today. The host's own code, which
 * calls the Local API with `overrideAccess` on, is not limited: that is how invoices of
 * earlier years are imported.
 */
export const assertIssuableDate = (date: Date, numbering: InvoiceNumbering, now = new Date()): void => {
  if (date.getTime() > now.getTime() + ISSUED_AT_TOLERANCE_MS) {
    throw refusal('The date of issue cannot be later than today', { path: 'issuedAt' })
  }
  if (numbering.reset === 'yearly' && yearInTimeZone(date, numbering.timeZone) !== yearInTimeZone(now, numbering.timeZone)) {
    throw refusal(
      `The date of issue must be in the current year (${yearInTimeZone(now, numbering.timeZone)}): it decides which number series the invoice joins`,
      { path: 'issuedAt' },
    )
  }
}

/**
 * How many numbers in a row one request steps over when they turn out to be in use, before it
 * stops. A number from the series can only be taken by an invoice that was given it explicitly
 * (or that an older system left behind), and the counter steps over those. A run of this
 * length costs a few dozen lookups, which a request can afford; the limit is there for what
 * has no end, such as a `format` that returns the same few numbers for every sequence. Once a
 * request has passed this many it is refused, the steps it took are kept, and the next
 * request continues from there.
 *
 */
const INVOICE_NUMBER_SKIP_LIMIT = 10_000

/**
 * The step limit in use. An object, so that the tests can lower it for a describe block and
 * reach the refusal without storing ten thousand invoices first.
 *
 * @internal Exported for dev/invoice-number-integrity.spec.ts; not part of the package's API.
 */
export const invoiceNumberSteps = { limit: INVOICE_NUMBER_SKIP_LIMIT }

/**
 * How many of the following numbers are looked up at once after one was found in use: a
 * hundred after the first, and more after each run that filled its lookup, because numbers in
 * use tend to come in long runs (an import, or the invoices an older version numbered).
 */
const SKIP_LOOKAHEAD = 100
const SKIP_LOOKAHEAD_MAX = 1000

interface DrawInvoiceNumberArgs {
  /** The invoice's date of issue; decides the year and with it the series. */
  date: Date
  /** The invoice as it is about to be stored; handed to the host's `format` and `series`. */
  invoice: Partial<Invoice>
  invoicesSlug: string
  numbering: InvoiceNumbering
  sequencesSlug: string
}

/**
 * Draws the next number of the invoice's series, inside the request's transaction when it has
 * one (see `nextSequenceValue` for what that means per database).
 *
 * A number that a stored invoice already has is stepped over: the counter moves on and the next
 * one is tried. That is how an invoice created with an explicit number in the series' own
 * format stays out of the counter's way. The steps are stored with the invoice, so the next
 * create starts after them.
 *
 * After {@link INVOICE_NUMBER_SKIP_LIMIT} steps or more the request is refused with a 409. Its
 * transaction is rolled back, and the counter with it (also the counter's creation, when this
 * was the first draw of the series), so the steps are written again on their own before the
 * refusal reaches the caller: every request makes progress, and the next one continues after
 * the numbers this one looked at.
 */
export async function drawInvoiceNumber(
  req: PayloadRequest,
  { date, invoice, invoicesSlug, numbering, sequencesSlug }: DrawInvoiceNumberArgs,
): Promise<string> {
  const { payload } = req
  const year = yearInTimeZone(date, numbering.timeZone)
  const seriesArgs = { date, invoice, year }
  const series = numbering.series(seriesArgs)
  if (typeof series !== 'string' || series.trim() === '') {
    throw new Error('invoiceNumbers.series returned no name')
  }
  const key = numbering.reset === 'yearly' ? `${series}:${year}` : series
  const startAt = numbering.startAt({ ...seriesArgs, series })

  const numberOf = async (sequence: number): Promise<string> => {
    const number = await numbering.format({ ...seriesArgs, sequence, series })
    if (typeof number !== 'string' || number.trim() === '') {
      throw new Error('invoiceNumbers.format returned no number')
    }
    return number
  }

  const inUse: string[] = []
  // The lowest sequence the next draw may return: `startAt`, and later the first sequence
  // after the numbers found in use.
  let floor = startAt
  let lastSequence = startAt
  let lookahead = SKIP_LOOKAHEAD
  while (inUse.length < invoiceNumberSteps.limit) {
    const sequence = await nextSequenceValue(req, { collection: sequencesSlug, key, startAt: floor })
    const number = await numberOf(sequence)
    if (!(await isInvoiceNumberTaken(req, invoicesSlug, number))) {
      return number
    }

    // The number is in use. Explicit numbers tend to come in runs (an import), so the numbers
    // that follow are looked up together, and the counter then jumps over the whole run in
    // one step instead of asking the database twice per number.
    const ahead: string[] = []
    for (let offset = 1; offset <= lookahead; offset += 1) {
      ahead.push(await numberOf(sequence + offset))
    }
    if (ahead[0] === number) {
      throw new Error(
        `invoiceNumbers.format returned "${number}" for two different sequence numbers; the number must contain the sequence`,
      )
    }
    const { docs } = await payload.find({
      collection: invoicesSlug as never,
      depth: 0,
      limit: lookahead,
      overrideAccess: true,
      pagination: false,
      req,
      select: { number: true } as never,
      trash: true,
      where: { number: { in: ahead } },
    })
    const stored = new Set((docs as { number?: unknown }[]).map((doc) => doc.number))
    let run = 0
    while (run < ahead.length && stored.has(ahead[run])) {
      run += 1
    }
    inUse.push(number, ...ahead.slice(0, run))
    lastSequence = sequence + run
    floor = lastSequence + 1
    if (run === ahead.length) {
      lookahead = Math.min(lookahead * 2, SKIP_LOOKAHEAD_MAX)
    }
  }

  /**
   * Stores the steps outside of the request's transaction. The numbers are looked up once more
   * there: the request saw them inside its transaction, which also shows invoices that the
   * same transaction created and that are gone with it. Only when every one of them is still
   * stored does the counter move, so no number that is free is ever stepped over.
   */
  const keepSteps = async () => {
    try {
      // Counted in parts: a database limits how many values one statement can carry.
      let stored = 0
      for (let from = 0; from < inUse.length; from += SKIP_LOOKAHEAD_MAX) {
        const { totalDocs } = await payload.count({
          collection: invoicesSlug as never,
          overrideAccess: true,
          trash: true,
          where: { number: { in: inUse.slice(from, from + SKIP_LOOKAHEAD_MAX) } },
        })
        stored += totalDocs
      }
      if (stored === inUse.length) {
        await raiseSequenceValue(payload, { collection: sequencesSlug, key, value: lastSequence })
      }
    } catch (error) {
      payload.logger.error(`Could not move number series "${key}" past ${inUse.length} numbers in use: ${String(error)}`)
    }
  }
  const transactionID = await getTransactionID(payload, req)
  if (transactionID !== undefined) {
    // This request is refused below, which rolls its transaction back. The steps are stored
    // after that and before the refusal reaches the caller, so a request that follows the 409
    // finds the series moved.
    runAfterRollback(payload, transactionID, keepSteps)
  } else {
    // Without a transaction the draws above are stored already. What is missing is the run
    // that the last lookup found, which only the next draw would have stepped over.
    await keepSteps()
  }
  throw refusal(
    `The next ${inUse.length} numbers of invoice number series "${key}" (up to "${inUse[inUse.length - 1]}") are in use by ` +
      'existing invoices. The series has been moved past them; send the request again. To move a series further at once, ' +
      'raise invoiceNumbers.startAt to its first free sequence number.',
    { status: 409 },
  )
}
