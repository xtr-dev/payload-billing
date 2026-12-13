import type { PayloadRequest } from 'payload'

import type { BillingPluginConfig, InvoiceNumberConfig, InvoiceNumberSeriesArgs } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { nextSequenceValue } from './sequence'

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
    where: { number: { equals: number } },
  })

  return docs.length > 0
}

/** The placeholder a draft carries until it is finalized: `DRAFT-<unix ms>-<three digits>`. */
const DRAFT_PLACEHOLDER = /^DRAFT-\d+-\d{3}$/

/**
 * Tells whether `number` is the placeholder of a draft that has no number from the series yet
 * (`assign: 'finalize'`). A number a host wrote itself is never a placeholder, unless it has
 * exactly this form.
 */
export const isDraftPlaceholder = (number: unknown): boolean =>
  typeof number === 'string' && DRAFT_PLACEHOLDER.test(number)

/**
 * A placeholder for a draft. It is the timestamp number with another prefix: unique, so the
 * `number` field keeps its unique index and stays usable as the title in the admin panel, and
 * recognisable, so finalizing can tell it from a real number.
 */
export const generateDraftPlaceholder = (): string => generateInvoiceNumber().replace(/^INV-/, 'DRAFT-')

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
 * Throws on a time zone the runtime does not know, so that a typing error stops Payload at
 * startup and not the first invoice of the new year.
 */
export const resolveInvoiceNumbering = (option: BillingPluginConfig['invoiceNumbers']): InvoiceNumbering | null => {
  if (option === 'timestamp') {
    return null
  }
  const { assign = 'create', format, reset = 'yearly', series = 'invoice', startAt = 1, timeZone = 'UTC' } = option ?? {}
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
 *
 * @internal Exported for dev/invoice-number-series.spec.ts; not part of the package's API.
 */
export const yearInTimeZone = (date: Date, timeZone: string): number =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(date))

/**
 * How many numbers in a row may turn out to be in use before the create is refused. A number
 * from the series can only be taken by an invoice that was given it explicitly (or that an older
 * system left behind), and the counter steps over those. A long run of them means the series
 * starts inside a range that is already used, which `startAt` is for.
 *
 * @internal Exported for dev/invoice-number-series.spec.ts; not part of the package's API.
 */
export const INVOICE_NUMBER_SKIP_LIMIT = 50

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
 * one is tried, at most {@link INVOICE_NUMBER_SKIP_LIMIT} times. That is how an invoice created
 * with an explicit number in the series' own format stays out of the counter's way.
 */
export async function drawInvoiceNumber(
  req: PayloadRequest,
  { date, invoice, invoicesSlug, numbering, sequencesSlug }: DrawInvoiceNumberArgs,
): Promise<string> {
  const year = yearInTimeZone(date, numbering.timeZone)
  const seriesArgs = { date, invoice, year }
  const series = numbering.series(seriesArgs)
  const key = numbering.reset === 'yearly' ? `${series}:${year}` : series
  const startAt = numbering.startAt({ ...seriesArgs, series })

  let previous: string | undefined
  for (let attempt = 0; attempt < INVOICE_NUMBER_SKIP_LIMIT; attempt += 1) {
    const sequence = await nextSequenceValue(req, { collection: sequencesSlug, key, startAt })
    const number = await numbering.format({ ...seriesArgs, sequence, series })
    if (typeof number !== 'string' || number.trim() === '') {
      throw new Error('invoiceNumbers.format returned no number')
    }
    if (number === previous) {
      throw new Error(
        `invoiceNumbers.format returned "${number}" for two different sequence numbers; the number must contain the sequence`,
      )
    }
    if (!(await isInvoiceNumberTaken(req, invoicesSlug, number))) {
      return number
    }
    previous = number
  }
  throw new Error(
    `The last ${INVOICE_NUMBER_SKIP_LIMIT} numbers of invoice number series "${key}" (up to "${previous}") are all in use by ` +
      'existing invoices. Set invoiceNumbers.startAt to the first free sequence number of the series.',
  )
}
