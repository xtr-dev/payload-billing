import { APIError } from 'payload'

import type { Invoice } from '../plugin/types/index'

/**
 * The most an invoice may hold to be rendered. See `InvoicePdfConfig['limits']` for what each
 * one counts.
 */
export interface InvoicePdfLimits {
  characters: number
  charactersPerText: number
  lines: number
}

/**
 * The limits of a host that set none.
 *
 * A render is synchronous CPU work on the server's one thread, and its time grows with the
 * content: about 3 seconds for a megabyte of text, about 0.4 seconds for a thousand short
 * lines, and much more than linear for one long text without spaces. These defaults keep the
 * largest invoice that is still rendered at about a second, and are far above what an invoice
 * for a person to read holds (a thousand lines is some thirty pages).
 */
const DEFAULT_LIMITS: InvoicePdfLimits = { characters: 200_000, charactersPerText: 20_000, lines: 1000 }

/** HTTP 422: the request is fine and the invoice exists, but this document cannot be made into a PDF. */
const UNPROCESSABLE = 422

/**
 * The error for an invoice that is not rendered because of what it holds. An `APIError` with a
 * 4xx status, so that the endpoint answers the client with the status and this message and
 * not with "Something went wrong", and so that code calling `renderInvoicePdf` can tell it
 * from a failure of the server by its `status`.
 */
function refuse(reason: string): never {
  throw new APIError(`This invoice cannot be rendered as a PDF: ${reason}`, UNPROCESSABLE)
}

/**
 * Checks the options that are handed to `Intl` and the limits, and throws an error that names
 * the option. Called when the plugin's configuration is read, so that a typing error stops
 * Payload at startup instead of failing every render later, and again for the overrides of a
 * single render.
 */
export const validateInvoicePdfOptions = (option: unknown): void => {
  if (typeof option !== 'object' || option === null) {
    return
  }
  const { limits, locale, timeZone } = option as { limits?: unknown; locale?: unknown; timeZone?: unknown }
  if (timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timeZone as string })
    } catch {
      throw new Error(`invoicePdf.timeZone: ${JSON.stringify(timeZone)} is not a time zone this runtime knows (use an IANA name such as "Europe/Amsterdam")`)
    }
  }
  if (locale !== undefined) {
    // `supportedLocalesOf` throws for a tag that is not well-formed and returns nothing for one
    // the runtime has no data for. `Intl` would format the latter in the server's own default
    // locale without a word, and an invoice would print in a format nobody chose.
    let known = false
    try {
      known = typeof locale === 'string' && Intl.NumberFormat.supportedLocalesOf(locale).length > 0
    } catch {
      known = false
    }
    if (!known) {
      throw new Error(`invoicePdf.locale: ${JSON.stringify(locale)} is not a locale this runtime knows (use a BCP 47 tag such as "nl-NL")`)
    }
  }
  if (limits !== undefined) {
    if (typeof limits !== 'object' || limits === null) {
      throw new Error('invoicePdf.limits has to be an object with lines, characters and charactersPerText')
    }
    for (const name of ['lines', 'characters', 'charactersPerText'] as const) {
      const value = (limits as Record<string, unknown>)[name]
      if (value !== undefined && !(typeof value === 'number' && Number.isInteger(value) && value >= 1)) {
        throw new Error(`invoicePdf.limits.${name} has to be a whole number of 1 or more, and is ${JSON.stringify(value)}`)
      }
    }
  }
}

/** The configured limits over the defaults. */
export const resolveLimits = (limits: Partial<InvoicePdfLimits> | undefined): InvoicePdfLimits => ({ ...DEFAULT_LIMITS, ...limits })

const isFigure = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isAbsent = (value: unknown): value is null | undefined => value === undefined || value === null
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Refuses the render when a text of the `notes` option is over the limit for one text. */
export const assertNotesWithinLimits = (notes: null | string, limits: InvoicePdfLimits): void => {
  if (notes !== null && notes.length > limits.charactersPerText) {
    refuse(
      `the text of the notes option has ${notes.length} characters, more than the ${limits.charactersPerText} that invoicePdf.limits.charactersPerText allows.`,
    )
  }
}

/**
 * Decides whether a document can be rendered as an invoice, and throws a 422 `APIError` that
 * names the reason when it cannot. It runs before any option function, template or hook.
 *
 * The document is not trusted to be a complete invoice. It can come from a read with
 * field-level access, which leaves out what the reader may not see; from a caller of
 * `renderInvoicePdf` who built it; or from a database row written by an older version or an
 * import. Three things are checked:
 *
 * - The fields the lines table and the totals are made of are present and of the right type.
 *   A missing figure must never be printed as `0.00`, nor missing lines as an empty table:
 *   the invoice would look complete and be wrong. Fields of optional blocks (customer, address, notes, dates) may be missing; those
 *   blocks are then left out.
 * - The currency is one `Intl.NumberFormat` can format.
 * - The number of lines and the amount of text are within the limits, because rendering is
 *   synchronous and its cost grows with both.
 */
export function assertInvoiceRenderable(document: unknown, limits: InvoicePdfLimits): asserts document is Invoice {
  if (!isRecord(document)) {
    return refuse('the invoice is not a document.')
  }
  /** For a field of the wrong type or a field that is not there; the two cannot be told apart for a reader with restricted access. */
  function missing(field: string, kind: string): never {
    return refuse(
      `"${field}" is missing or is not ${kind}. The PDF needs this field; a field that the requesting user may not read is left out of the document.`,
    )
  }

  if (typeof document.number !== 'string' || document.number.trim() === '') {
    missing('number', 'a text')
  }
  if (typeof document.currency !== 'string') {
    missing('currency', 'a text')
  }
  for (const field of ['subtotal', 'taxAmount', 'amount']) {
    if (!isFigure(document[field])) {
      missing(field, 'a number')
    }
  }
  if (!isAbsent(document.discountAmount) && !isFigure(document.discountAmount)) {
    missing('discountAmount', 'a number')
  }
  const { items } = document
  // An empty list counts as missing: the collection stores no invoice without a line, and a
  // read by someone who may not see the lines gives an empty list for them.
  if (!Array.isArray(items) || items.length === 0) {
    return missing('items', 'a list of at least one line')
  }
  // Before the lines are looked at one by one: an invoice over this limit costs no more than its count.
  if (items.length > limits.lines) {
    refuse(`it has ${items.length} lines, more than the ${limits.lines} that invoicePdf.limits.lines allows.`)
  }

  let characters = 0
  /** Counts a text of the document towards the total and holds it to the limit for one text. Values that are not text are not printed. */
  const count = (field: string, value: unknown) => {
    if (typeof value !== 'string') {
      return
    }
    if (value.length > limits.charactersPerText) {
      refuse(`"${field}" has ${value.length} characters, more than the ${limits.charactersPerText} that invoicePdf.limits.charactersPerText allows.`)
    }
    characters += value.length
  }

  items.forEach((item: unknown, index) => {
    const line = isRecord(item) ? item : {}
    if (typeof line.description !== 'string') {
      missing(`items.${index}.description`, 'a text')
    }
    for (const field of ['quantity', 'unitAmount']) {
      if (!isFigure(line[field])) {
        missing(`items.${index}.${field}`, 'a number')
      }
    }
    if (!isAbsent(line.totalAmount) && !isFigure(line.totalAmount)) {
      missing(`items.${index}.totalAmount`, 'a number')
    }
    for (const field of ['description', 'taxLabel', 'taxReason']) {
      count(`items.${index}.${field}`, line[field])
    }
  })

  if (!isAbsent(document.taxBreakdown)) {
    if (!Array.isArray(document.taxBreakdown)) {
      return missing('taxBreakdown', 'a list')
    }
    document.taxBreakdown.forEach((row: unknown, index) => {
      const rate = isRecord(row) ? row : {}
      for (const field of ['rate', 'netAmount', 'taxAmount']) {
        if (!isFigure(rate[field])) {
          missing(`taxBreakdown.${index}.${field}`, 'a number')
        }
      }
      count(`taxBreakdown.${index}.label`, rate.label)
      count(`taxBreakdown.${index}.reason`, rate.reason)
    })
  }

  count('number', document.number)
  count('customerNotes', document.customerNotes)
  for (const group of ['customerInfo', 'billingAddress']) {
    const fields = document[group]
    if (isRecord(fields)) {
      for (const [name, value] of Object.entries(fields)) {
        count(`${group}.${name}`, value)
      }
    }
  }
  if (characters > limits.characters) {
    refuse(`its texts have ${characters} characters together, more than the ${limits.characters} that invoicePdf.limits.characters allows.`)
  }

  try {
    new Intl.NumberFormat('en', { currency: document.currency, style: 'currency' })
  } catch {
    // Only the start of the stored value is echoed, so that a long text in this field does not
    // travel into the message.
    refuse(`"currency" is ${JSON.stringify(document.currency.slice(0, 12))}, which is not a currency code that Intl.NumberFormat knows.`)
  }
}
