import { APIError } from 'payload'

import type { Invoice } from '../plugin/types/index'

import type { LongestUnbroken } from './text'

import { countWords, LONGEST_UNBROKEN } from './text'

/**
 * The most an invoice may hold to be rendered. See `InvoicePdfConfig['limits']` for what each
 * one counts.
 */
export interface InvoicePdfLimits {
  characters: number
  charactersPerText: number
  lines: number
  words: number
  wordsPerText: number
}

/**
 * The limits of a host that set none.
 *
 * A render is synchronous CPU work on the server's one thread. Three things decide its time:
 * the number of lines (about 0.4 seconds for a thousand short ones), the amount of text, and
 * above all the number of pieces each single text is laid out in, with whose square the layout
 * time of that text grows (see `countWords`). `lines`, `characters` and `charactersPerText`
 * bound the first two. `words` and `wordsPerText` bound the third: without them 200,000
 * characters that are all line breaks or all ideographs pass the character limits and take ten
 * to twenty seconds, where the same number of characters in ordinary words takes under one.
 *
 * The word limits are set so that text in ordinary words is refused by the character limits
 * first: 20,000 characters of English are some 3,500 words. An invoice for a person to read is
 * far below all of them (a thousand lines are some thirty pages). docs/invoice-pdf.md has the
 * measured render times at these defaults.
 */
const DEFAULT_LIMITS: InvoicePdfLimits = { characters: 200_000, charactersPerText: 20_000, lines: 1000, words: 40_000, wordsPerText: 4000 }

/** The options of `invoicePdf.queue`, see `InvoicePdfConfig['queue']`. */
export interface InvoicePdfQueueOptions {
  concurrent: number
  perRequester: number
  waiting: number
}

/**
 * One render at a time, because renders do not run in parallel anyway: each is synchronous, so
 * two that are started together only take turns at pdfmake's few asynchronous steps, finish
 * together and hold twice the memory.
 *
 * One requester may hold two places, one render and one waiting: enough for a person who
 * opens a second invoice while the first is being made, and too few to keep others out. With
 * first come first served alone, twelve connections of one customer looping on their own
 * invoice held every place, and every other reader was answered 503 for as long as the loop
 * ran.
 *
 * Twenty endpoint requests may wait, so that ten requesters who each use their two places are
 * all served. With renders of 30 to 60 ms the last of them waits about a second; with the
 * largest invoices the limits allow it is some fifteen seconds, after which a client is better
 * told to come back.
 */
const DEFAULT_QUEUE: InvoicePdfQueueOptions = { concurrent: 1, perRequester: 2, waiting: 20 }

/** HTTP 422: the request is fine and the invoice exists, but this document cannot be made into a PDF. */
const UNPROCESSABLE = 422

/**
 * The error for an invoice that is not rendered because of what it holds. An `APIError` with a
 * 4xx status, so that the endpoint answers the client with the status and this message and
 * not with "Something went wrong", and so that code calling `renderInvoicePdf` can tell it
 * from a failure of the server by its `status`.
 */
export function refuse(reason: string): never {
  throw new APIError(`This invoice cannot be rendered as a PDF: ${reason}`, UNPROCESSABLE)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Throws an error naming the option when `value` is set and is not a whole number of at least `min`. */
const requireWholeOption = (option: string, value: unknown, min: number): void => {
  if (value !== undefined && !(typeof value === 'number' && Number.isInteger(value) && value >= min)) {
    throw new Error(`invoicePdf.${option} has to be a whole number of ${min} or more, and is ${JSON.stringify(value)}`)
  }
}

/** Throws an error naming the option when `value` has a key that is not one of `known`: a misspelt key would otherwise be ignored without a word. */
const requireKnownKeys = (option: string, value: Record<string, unknown>, known: readonly string[]): void => {
  const unknown = Object.keys(value).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    throw new Error(`invoicePdf.${option} has no option ${unknown.map((key) => JSON.stringify(key)).join(', ')}. Its options are ${known.join(', ')}`)
  }
}

/**
 * Checks the options whose mistakes would otherwise only show when a PDF is asked for, and
 * throws an error that names the option. Called when the plugin's configuration is read, so
 * that a typing error stops Payload at startup instead of failing every render later, and again
 * for the overrides of a single render.
 *
 * Checked: `timeZone` and `locale` (handed to `Intl`), `limits` and `queue` (numbers, and no
 * keys besides the known ones), `pageSize`, a `font` that no entry of `fonts` defines, and a
 * `seller.logo` given as text that is neither a `data:` URL nor an absolute path. A `seller`
 * that is a function is looked at when it has run, for each render.
 */
export const validateInvoicePdfOptions = (option: unknown): void => {
  if (!isRecord(option)) {
    return
  }
  const { font, fonts, limits, locale, pageSize, queue, seller, timeZone } = option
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
    if (!isRecord(limits)) {
      throw new Error('invoicePdf.limits has to be an object with lines, characters, charactersPerText, words and wordsPerText')
    }
    requireKnownKeys('limits', limits, Object.keys(DEFAULT_LIMITS))
    for (const name of Object.keys(DEFAULT_LIMITS)) {
      requireWholeOption(`limits.${name}`, limits[name], 1)
    }
  }
  if (queue !== undefined) {
    if (!isRecord(queue)) {
      throw new Error('invoicePdf.queue has to be an object with concurrent, waiting and perRequester')
    }
    requireKnownKeys('queue', queue, Object.keys(DEFAULT_QUEUE))
    requireWholeOption('queue.concurrent', queue.concurrent, 1)
    requireWholeOption('queue.perRequester', queue.perRequester, 1)
    requireWholeOption('queue.waiting', queue.waiting, 0)
  }
  if (pageSize !== undefined && pageSize !== 'A4' && pageSize !== 'LETTER') {
    throw new Error(`invoicePdf.pageSize has to be "A4" or "LETTER", and is ${JSON.stringify(pageSize)}`)
  }
  // Roboto comes with pdfmake; any other family has to be in `fonts`.
  if (font !== undefined && font !== 'Roboto' && !(typeof font === 'string' && isRecord(fonts) && Object.prototype.hasOwnProperty.call(fonts, font))) {
    throw new Error(`invoicePdf.font: ${JSON.stringify(font)} is not a font family of invoicePdf.fonts (only "Roboto" needs no entry there)`)
  }
  if (isRecord(seller) && typeof seller.logo === 'string' && seller.logo !== '') {
    assertLogoForm(seller.logo)
  }
}

/**
 * Throws when `logo` is in none of the two forms the renderer takes: a `data:` URL of a
 * base64-encoded PNG or JPEG, or an absolute path. Whether a path names a readable image is
 * found out when it is read, for each render.
 *
 * Only an absolute path is taken: a relative one would depend on the directory the server was
 * started in, and a `file:` or web URL is not a path. Anything else that starts with `data:`
 * would be taken by the PDF library for the name of a file and opened, past the rule that the
 * renderer reads font files only.
 */
export const assertLogoForm = (logo: string): void => {
  if (logo.startsWith('data:')) {
    if (!/^data:image\/(?:png|jpe?g);base64,/.test(logo)) {
      throw new Error('invoicePdf.seller.logo: a data: URL has to be a base64-encoded PNG or JPEG (data:image/png;base64,...).')
    }
    return
  }
  // An absolute path on POSIX (`/app/logo.png`) or Windows (`C:\app\logo.png`, `\\server\share`). Written out
  // here, without `node:path`, because this file is also loaded by the plugin's main entry.
  if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(logo)) {
    throw new Error('invoicePdf.seller.logo has to be a data: URL or the absolute path of a PNG or JPEG file; a relative path or a URL was given.')
  }
}

/** The configured limits over the defaults. */
export const resolveLimits = (limits: Partial<InvoicePdfLimits> | undefined): InvoicePdfLimits => ({ ...DEFAULT_LIMITS, ...limits })

/** The configured queue options over the defaults. */
export const resolveQueueOptions = (queue: Partial<InvoicePdfQueueOptions> | undefined): InvoicePdfQueueOptions => ({ ...DEFAULT_QUEUE, ...queue })

/**
 * Holds one text to the two limits for a single text and returns how many characters and words
 * it counts for. `name` is how the refusal names the text: a quoted field path for a field of
 * the invoice, a description for a text of the configuration.
 */
const measureText = (name: string, value: string, limits: InvoicePdfLimits, longestUnbroken: number): { characters: number; words: number } => {
  if (value.length > limits.charactersPerText) {
    refuse(`${name} has ${value.length} characters, more than the ${limits.charactersPerText} that invoicePdf.limits.charactersPerText allows.`)
  }
  const words = countWords(value, longestUnbroken)
  if (words > limits.wordsPerText) {
    refuse(
      `${name} is laid out in ${words} words, more than the ${limits.wordsPerText} that invoicePdf.limits.wordsPerText allows. ` +
        `A word is a run of letters and digits with the punctuation around it; a line break, a symbol or ideograph, and each character of a run of more than ${longestUnbroken} without a space, or of as many spaces, count as one each.`,
    )
  }
  return { characters: value.length, words }
}

/**
 * Refuses the render when a text that comes from the configuration (the `notes` option, a value
 * of `seller`, the `footer`) is over a limit for one text. These texts can be built by a function
 * of the host from stored data, so they are held to the same limits as the invoice's own.
 */
export const assertConfiguredTextWithinLimits = (
  name: string,
  value: null | string | undefined,
  limits: InvoicePdfLimits,
  unbroken: LongestUnbroken = LONGEST_UNBROKEN,
): void => {
  if (typeof value === 'string') {
    measureText(name, value, limits, unbroken.text)
  }
}

/** How a value that is not what the PDF needs is named in a refusal: its kind, never its content. */
const kindOf = (value: unknown): string => {
  if (typeof value === 'number') {
    return Number.isNaN(value) ? 'NaN (not a number)' : String(value)
  }
  if (Array.isArray(value)) {
    return 'a list'
  }
  return typeof value === 'string' ? 'a text' : typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

/**
 * Decides whether a document can be rendered as an invoice, and throws a 422 `APIError` that
 * names the reason when it cannot. It runs before any option function, template or hook.
 *
 * The document is not trusted to be a complete invoice. It can come from a read with
 * field-level access, which leaves out what the reader may not see; from a caller of
 * `renderInvoicePdf` who built it; or from a database row written by an older version or an
 * import. Four things are checked:
 *
 * - The fields the lines table and the totals are made of are present and of the right type.
 *   A missing figure must never be printed as `0.00`, nor missing lines as an empty table:
 *   the invoice would look complete and be wrong. Fields of optional blocks (customer, address,
 *   notes, dates) may be missing; those blocks are then left out.
 * - Every amount is a whole number of the currency's smallest unit. Versions up to 0.16.0
 *   stored fractions (a unit amount of 33.4 cents). A PDF can only print whole cents, and
 *   rounding each figure on its own prints lines and totals that do not add up, so such an
 *   invoice is refused instead.
 * - The currency is one `Intl.NumberFormat` can format.
 * - The number of lines, the amount of text and the number of words are within the limits,
 *   because rendering is synchronous and its cost grows with them.
 *
 * The refusal says what is wrong with the field without guessing why. Only a field that is not
 * there at all gets the remark about read access, because leaving a field out is what Payload
 * does for a reader who may not see it; a stored `null` or `NaN` is in the document for every
 * reader and comes from the database.
 *
 * `unbroken` is the length of the runs the template keeps whole, which decides how many words
 * a text counts for. The renderer passes the shorter lengths of the compact layout before it
 * lays an invoice out that way, so that the second attempt is held to the same limits.
 */
export function assertInvoiceRenderable(document: unknown, limits: InvoicePdfLimits, unbroken: LongestUnbroken = LONGEST_UNBROKEN): asserts document is Invoice {
  if (!isRecord(document)) {
    return refuse('the invoice is not a document.')
  }
  /** For a field that is not there, is empty, or holds something else than `expected`. */
  function unusable(field: string, value: unknown, expected: string): never {
    if (value === undefined) {
      return refuse(`"${field}" is missing. The PDF needs this field; a field that the requesting user may not read is left out of the document.`)
    }
    if (value === null) {
      return refuse(`"${field}" is empty (null) in the stored invoice. The PDF needs this field.`)
    }
    return refuse(`"${field}" is ${kindOf(value)}, and the PDF needs ${expected} there.`)
  }
  /** An amount in the currency's smallest unit: a whole number that JavaScript holds exactly. */
  const requireAmount = (field: string, value: unknown): void => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      unusable(field, value, 'a number')
    }
    if (!Number.isSafeInteger(value)) {
      refuse(
        `"${field}" is ${value}, which is not a whole number of the currency's smallest unit. ` +
          'A PDF prints whole units only, and figures that are each rounded on their own do not add up. ' +
          'Versions of the plugin up to 0.16.0 stored such figures; correct the invoice to get its PDF.',
      )
    }
  }

  if (typeof document.number !== 'string') {
    unusable('number', document.number, 'a text')
  }
  if (document.number.trim() === '') {
    refuse('"number" is empty. The PDF needs the invoice number.')
  }
  if (typeof document.currency !== 'string') {
    unusable('currency', document.currency, 'a text')
  }
  requireAmount('subtotal', document.subtotal)
  // A stored `null` is how versions up to 0.16.0 kept an invoice that was created or updated
  // with `taxAmount: null`: an invoice without a tax figure, whose `amount` holds no tax. It
  // is printed as that, without a tax row. A `taxAmount` that is not there at all is refused
  // like any other missing figure, because it is then hidden from the reader.
  if (document.taxAmount !== null) {
    requireAmount('taxAmount', document.taxAmount)
  }
  requireAmount('amount', document.amount)
  if (document.discountAmount !== undefined && document.discountAmount !== null) {
    requireAmount('discountAmount', document.discountAmount)
  }
  const { items } = document
  // An empty list counts as missing: the collection stores no invoice without a line, and a
  // read by someone who may not see the lines gives an empty list for them.
  if (!Array.isArray(items) || items.length === 0) {
    return Array.isArray(items) || items === undefined
      ? refuse('"items" is missing or empty. The PDF needs at least one line; lines that the requesting user may not read are left out of the document.')
      : unusable('items', items, 'a list of lines')
  }
  // Before the lines are looked at one by one: an invoice over this limit costs no more than its count.
  if (items.length > limits.lines) {
    refuse(`it has ${items.length} lines, more than the ${limits.lines} that invoicePdf.limits.lines allows.`)
  }

  let characters = 0
  let words = 0
  /** Counts a text of the document towards the totals and holds it to the limits for one text. Values that are not text are not printed. */
  const count = (field: string, value: unknown, longestUnbroken: number = unbroken.text) => {
    if (typeof value !== 'string') {
      return
    }
    const measured = measureText(`"${field}"`, value, limits, longestUnbroken)
    characters += measured.characters
    words += measured.words
  }

  items.forEach((item: unknown, index) => {
    const line = isRecord(item) ? item : {}
    if (typeof line.description !== 'string') {
      unusable(`items.${index}.description`, line.description, 'a text')
    }
    const { quantity } = line
    if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
      unusable(`items.${index}.quantity`, quantity, 'a number')
    }
    // The quantity column prints up to four decimals; a quantity with more would be printed rounded.
    if (Number(quantity.toFixed(4)) !== quantity) {
      refuse(`"items.${index}.quantity" is ${quantity}, which has more than the four decimals a PDF prints.`)
    }
    requireAmount(`items.${index}.unitAmount`, line.unitAmount)
    if (line.totalAmount !== undefined && line.totalAmount !== null) {
      requireAmount(`items.${index}.totalAmount`, line.totalAmount)
    } else {
      // Without a stored total the template prints quantity × unit amount, which has to be a whole amount too.
      requireAmount(`items.${index}.totalAmount (quantity × unitAmount)`, quantity * (line.unitAmount as number))
    }
    count(`items.${index}.description`, line.description)
    count(`items.${index}.taxLabel`, line.taxLabel, unbroken.taxLabel)
    count(`items.${index}.taxReason`, line.taxReason)
  })

  if (document.taxBreakdown !== undefined && document.taxBreakdown !== null) {
    if (!Array.isArray(document.taxBreakdown)) {
      return unusable('taxBreakdown', document.taxBreakdown, 'a list')
    }
    // The plugin stores one row per tax category of the lines, so never more rows than lines.
    // A document handed to the function is held to that, or its rows would be work without a limit.
    if (document.taxBreakdown.length > limits.lines) {
      refuse(`its tax breakdown has ${document.taxBreakdown.length} rows, more than the ${limits.lines} that invoicePdf.limits.lines allows.`)
    }
    document.taxBreakdown.forEach((row: unknown, index) => {
      const rate = isRecord(row) ? row : {}
      if (typeof rate.rate !== 'number' || !Number.isFinite(rate.rate)) {
        unusable(`taxBreakdown.${index}.rate`, rate.rate, 'a number')
      }
      requireAmount(`taxBreakdown.${index}.netAmount`, rate.netAmount)
      requireAmount(`taxBreakdown.${index}.taxAmount`, rate.taxAmount)
      count(`taxBreakdown.${index}.label`, rate.label, unbroken.taxLabel)
      count(`taxBreakdown.${index}.reason`, rate.reason)
    })
  }

  count('number', document.number, unbroken.number)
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
  if (words > limits.words) {
    refuse(
      `its texts are laid out in ${words} words together, more than the ${limits.words} that invoicePdf.limits.words allows. ` +
        'A word is a run of letters and digits with the punctuation around it; a line break, a symbol or ideograph, and each character of a long run without a space, or of spaces, count as one each.',
    )
  }

  try {
    new Intl.NumberFormat('en', { currency: document.currency, style: 'currency' })
  } catch {
    // Only the start of the stored value is echoed, so that a long text in this field does not
    // travel into the message.
    refuse(`"currency" is ${JSON.stringify(document.currency.slice(0, 12))}, which is not a currency code that Intl.NumberFormat knows.`)
  }
}
