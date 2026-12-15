import type { Payload, PayloadRequest } from 'payload'
import type { TDocumentDefinitions, TFontDictionary } from 'pdfmake/interfaces'

import { readFile } from 'node:fs/promises'
import { APIError, createLocalReq } from 'payload'

import type { HasGlyph } from './glyphs'
import type { RenderLane } from './queue'
import type {
  InvoicePdfConfig,
  InvoicePdfContext,
  InvoicePdfDocument,
  InvoicePdfFormat,
  InvoicePdfLabels,
  InvoicePdfSections,
  InvoicePdfTemplateArgs,
  InvoicePdfView,
} from './types'

import type { BillingPluginConfig } from '../plugin/config'

import { defaults } from '../plugin/config'
import { useBillingPlugin } from '../plugin/index'
import { extractSlug } from '../plugin/utils'
import {
  assertConfiguredTextWithinLimits,
  assertInvoiceRenderable,
  assertLogoForm,
  refuse,
  resolveLimits,
  resolveQueueOptions,
  validateInvoicePdfOptions,
} from './check'
import { canPrint, defaultFontCoverage, fontCoverage, printableText } from './glyphs'
import { resolveLabels } from './labels'
import { RenderQueue } from './queue'
import { registeredPdfMake } from './registry'
import { defaultInvoicePdfTemplate, footerLines, MOST_FOOTER_LINES, separateRemarks } from './template'
import { LONGEST_UNBROKEN_TIGHT } from './text'
import { buildInvoiceView, createFormat, printableView, sellerView, text } from './view'

/** The package the PDFs are rendered with: an optional peer dependency of the plugin. */
const PDF_PACKAGE = 'pdfmake'

/**
 * HTTP 501, "not implemented": what a server answers that was asked for a PDF and has no
 * pdfmake to make one with. It tells the client that the request was fine and that asking
 * again will not help, where a plain 500 would say "Something went wrong".
 */
const NOT_IMPLEMENTED = 501

/** The part of pdfmake's server build this file uses. */
interface PdfMake {
  createPdf: (definition: TDocumentDefinitions) => { getBuffer: () => Promise<Buffer>; getStream: () => Promise<unknown> }
  setFonts: (fonts: TFontDictionary) => void
  setLocalAccessPolicy: (allow: (path: string) => boolean) => void
  setUrlAccessPolicy: (allow: (url: string) => boolean) => void
}

/** True when the module loader says the package itself is not installed (and not one of its files or dependencies). */
const isMissingPackage = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false
  }
  const code = (error as { code?: unknown }).code
  return (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && error.message.includes(`'${PDF_PACKAGE}'`)
}

/**
 * What the standalone server of Next.js (`.next/standalone/server.js`) sets in the environment
 * before it starts. It is how the plugin knows that it runs from a build that holds only the
 * packages Next.js traced. The variable is internal to Next.js: when a version no longer sets
 * it, the hint below is left out and nothing else changes.
 */
const NEXT_STANDALONE_MARKER = '__NEXT_PRIVATE_STANDALONE_CONFIG'

/**
 * What an `import()` resolved to, without the wrapping that differs by who ran it. Node gives
 * a CommonJS package such as pdfmake as `{ default: module.exports }`. A bundler that handles
 * the import of an external package may give that same namespace, or `module.exports` itself.
 */
const moduleValue = <T>(imported: unknown): T =>
  (typeof imported === 'object' && imported !== null && 'default' in imported ? (imported as { default: unknown }).default : imported) as T

/**
 * Loads pdfmake and the Roboto font it ships, the first time a PDF is rendered.
 *
 * pdfmake is an optional peer dependency: a host that renders no PDFs installs nothing, and the
 * plugin's entry point must load without it. So it is imported here, lazily, and a host that
 * turned the feature on without installing the package is told which package to add: the error
 * is an `APIError` with status 501 and a public message, so the endpoint's client reads the
 * same sentence that is logged.
 *
 * The two comments in each `import()` keep bundlers from following it. Next.js would otherwise
 * bundle pdfmake into the server build, where it cannot find its font files any more (webpack
 * and Turbopack both, see test-runs/2026-12-13/billing-pdf/comparison.md), and Turbopack fails
 * the build of a host that has not installed the package at all. Left alone, the import is
 * resolved by Node at run time from the host's node_modules.
 *
 * That needs the package to be in node_modules at run time. A build that ships only traced
 * files (Next.js `output: 'standalone'`) does not see an import the bundler skipped, and with
 * Turbopack leaves pdfmake out. A host with such a build imports
 * `@xtr-dev/payload-billing/pdfmake`, which registers imports written without the comments;
 * those are used first when they are there.
 *
 * @internal Exported for the spec files and scripts/verify-packed-exports.sh; not part of the package's API.
 */
export const loadPdfMake = async (): Promise<{ pdfmake: { constructor: new () => PdfMake }; roboto: TFontDictionary }> => {
  try {
    const registered = registeredPdfMake()
    const pdfmake = registered ? await registered.pdfmake() : await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ 'pdfmake')
    const roboto = registered ? await registered.roboto() : await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ 'pdfmake/fonts/Roboto.js')
    return { pdfmake: moduleValue(pdfmake), roboto: moduleValue(roboto) }
  } catch (error) {
    if (isMissingPackage(error)) {
      throw new APIError(
        `Invoice PDFs need the "${PDF_PACKAGE}" package, which is not installed. ` +
          `Add it to your project's dependencies, for example with "pnpm add ${PDF_PACKAGE}".` +
          // A project that has the package and still gets here was built without it.
          (process.env[NEXT_STANDALONE_MARKER] === undefined
            ? ''
            : ' This server runs from Next.js standalone output, which holds only the packages the build traced: ' +
              `if ${PDF_PACKAGE} is in your dependencies, import "@xtr-dev/payload-billing/pdfmake" in your Payload config ` +
              `and add ${PDF_PACKAGE} to serverExternalPackages, see "Deployment" in docs/invoice-pdf.md.`),
        NOT_IMPLEMENTED,
        null,
        true,
      )
    }
    throw error
  }
}

/** The font family pdfmake ships, used when the `font` option names no other. */
const DEFAULT_FONT = 'Roboto'

/**
 * The longest file name the download gets, without `.pdf`. An invoice number has no length
 * limit of its own and the name travels in a response header, where proxies and browsers
 * refuse or cut very long values; 100 characters is more than a number or a name needs.
 */
const MAX_FILENAME_LENGTH = 100

/** The names of the 14 fonts every PDF reader has built in; pdfmake asks the access policy about them like files. */
const STANDARD_FONT = /^(?:Courier|Helvetica|Times|Symbol|ZapfDingbats)(?:-[A-Za-z]+)?$/

/**
 * One pdfmake instance per set of fonts, kept for the life of the process.
 *
 * The package exports a single shared instance, and fonts and access policies are set on the
 * instance. A host that uses pdfmake for documents of its own would find its fonts replaced and
 * its policies tightened if the plugin configured that shared instance, so the plugin makes an
 * instance for itself from the same class.
 *
 * The instance may read the font files it was configured with and nothing else from the disk,
 * and it may fetch no URL at all: a document definition can name files and URLs, and part of
 * it comes from host hooks working with stored data. The seller's logo is not read by pdfmake
 * either (see `embedLogo`), so no render widens what another render may read.
 */
const instances = new Map<string, Renderer>()

/** A pdfmake instance, and per font family which characters it can print, asked of the font the first time a document uses the family. */
interface Renderer {
  coverage: Map<string, Promise<HasGlyph>>
  pdfmake: PdfMake
  /** The files of the font that pdfmake ships, as the package named them. */
  shippedFontFiles: ReadonlySet<string>
}

/**
 * The error to throw in place of `error` when a render failed because a font file that pdfmake
 * ships is not on the disk; `null` for every other failure.
 *
 * pdfmake reads a font when a document first uses it, so this shows at the first render and
 * not when the package is loaded. It happens in a server that was built without the files: a
 * bundler compiled pdfmake into the server bundle, where the package's own directory is no
 * longer a real path, or a build that copies only traced files (Next.js `output: 'standalone'`)
 * took the package's code and left its fonts. Node's error names a path and nothing else, so
 * the cause and the setting that fixes it are said here.
 *
 * @internal Exported for dev/invoice-pdf-loader.spec.ts; not part of the package's API.
 */
export const shippedFontMissing = (error: unknown, shippedFontFiles: ReadonlySet<string>): Error | null => {
  const { code, path } = (error ?? {}) as { code?: unknown; path?: unknown }
  if (code !== 'ENOENT' || typeof path !== 'string' || !shippedFontFiles.has(path)) {
    return null
  }
  return new Error(
    `Invoice PDFs: a font file that ${PDF_PACKAGE} ships is not on the disk (${path}). ` +
      `The build of this server left it out, or compiled ${PDF_PACKAGE} into the server bundle. ` +
      `With Next.js, add ${PDF_PACKAGE} to serverExternalPackages and its fonts to outputFileTracingIncludes, see "Deployment" in docs/invoice-pdf.md.`,
  )
}

const rendererFor = async (extraFonts: TFontDictionary | undefined): Promise<Renderer> => {
  const key = JSON.stringify(extraFonts ?? {})
  const existing = instances.get(key)
  if (existing) {
    return existing
  }
  const { pdfmake: shared, roboto } = await loadPdfMake()
  const fonts: TFontDictionary = { ...roboto, ...extraFonts }
  const filesOf = (dictionary: TFontDictionary): Set<string> =>
    new Set(Object.values(dictionary).flatMap((family) => Object.values(family).filter((file): file is string => typeof file === 'string')))
  const fontFiles = filesOf(fonts)
  const pdfmake = new shared.constructor()
  pdfmake.setFonts(fonts)
  pdfmake.setUrlAccessPolicy(() => false)
  pdfmake.setLocalAccessPolicy((file) => fontFiles.has(file) || STANDARD_FONT.test(file))
  const renderer: Renderer = { coverage: new Map(), pdfmake, shippedFontFiles: filesOf(roboto) }
  instances.set(key, renderer)
  return renderer
}

/**
 * Which characters the font family of a document can print, see `fontCoverage`. When the font
 * cannot be asked, the default font is taken to have what Roboto is known to have, and a font
 * of the host to have everything: its texts are then printed as they are, as the host set
 * them up.
 */
const glyphsOf = (renderer: Renderer, family: string): Promise<HasGlyph> => {
  let coverage = renderer.coverage.get(family)
  if (!coverage) {
    coverage = fontCoverage(renderer.pdfmake, family).then((has) => has ?? (family === DEFAULT_FONT ? defaultFontCoverage : () => true))
    renderer.coverage.set(family, coverage)
  }
  return coverage
}

/** The formatters with every result passed through `print`, which replaces what the font cannot print. */
const printableFormat = (format: InvoicePdfFormat, print: (value: string) => string): InvoicePdfFormat => ({
  date: (value) => print(format.date(value)),
  label: (template, values) => print(format.label(template, values)),
  money: (amount) => print(format.money(amount)),
  number: (value) => print(format.number(value)),
})

/** The labels with each passed through `print`. */
const printableLabels = (labels: InvoicePdfLabels, print: (value: string) => string): InvoicePdfLabels => {
  const each = <T extends object>(texts: T): T =>
    Object.fromEntries(Object.entries(texts).map(([name, value]): [string, unknown] => [name, typeof value === 'string' ? print(value) : value])) as T
  return { ...each(labels), statuses: each(labels.statuses) }
}

/**
 * The seller's logo as a `data:` URL, whatever form the option gave it in.
 *
 * A `data:` URL of a base64-encoded PNG or JPEG is passed on. A path is read here and turned
 * into one, for two reasons. The renderer then needs no permission to read the file, and a
 * permission given to the shared pdfmake instance would also hold for every other document
 * rendered at that moment or later: with a `seller` function that takes the path from stored
 * data, one invoice could embed the logo file of another. And what is read is checked to be a
 * PNG or JPEG before it goes anywhere, so naming another file as logo shows nothing of it,
 * not even in an error.
 *
 * Only an absolute path is taken. A relative one would depend on the directory the server
 * was started in, and a `file:` or web URL is not a path.
 */
const embedLogo = async (logo: string | undefined): Promise<string | undefined> => {
  if (!logo) {
    return undefined
  }
  // Checked here too, and not only at startup: a `seller` function gives its logo per render.
  assertLogoForm(logo)
  if (logo.startsWith('data:')) {
    return logo
  }
  let file: Buffer
  try {
    file = await readFile(logo)
  } catch (error) {
    throw new Error(`invoicePdf.seller.logo: the file could not be read (${(error as { code?: string }).code ?? 'unknown error'}).`)
  }
  // The first bytes every PNG and every JPEG file starts with.
  const type = file.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    ? 'image/png'
    : file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
      ? 'image/jpeg'
      : null
  if (!type) {
    throw new Error('invoicePdf.seller.logo: the file is not a PNG or JPEG file.')
  }
  return `data:${type};base64,${file.toString('base64')}`
}

/**
 * The plugin's `invoicePdf` option in its precise type; an empty object for `true` and for an
 * option that is not set. The plugin config types the option as any object, to keep pdfmake's
 * types out of the main entry point (see `InvoicePdfOption`), so this is where it is read as
 * what `defineInvoicePdf` accepted.
 */
export const invoicePdfOptions = (pluginConfig: BillingPluginConfig): InvoicePdfConfig =>
  typeof pluginConfig.invoicePdf === 'object' ? (pluginConfig.invoicePdf as InvoicePdfConfig) : {}

/**
 * The render queue of each plugin configuration, made when its first PDF is rendered. Keyed by
 * the configuration object, which lives as long as its Payload instance, so that the queue of
 * an instance that is gone can be collected with it.
 */
const queues = new WeakMap<object, RenderQueue>()

/**
 * The queue that the renders of this plugin configuration go through, see {@link RenderQueue}.
 * It is set up from the plugin's `invoicePdf.queue`; the overrides of a single render cannot
 * change it, because it is shared by all renders.
 */
export const renderQueueFor = (pluginConfig: BillingPluginConfig): RenderQueue => {
  let queue = queues.get(pluginConfig)
  if (!queue) {
    queue = new RenderQueue(resolveQueueOptions(invoicePdfOptions(pluginConfig).queue))
    queues.set(pluginConfig, queue)
  }
  return queue
}

/** Rounding slack, in points, when widths that pdfmake calculated are compared. */
const WIDTH_SLACK = 0.5

/** Something that pdfmake laid out wider than the room it had. */
interface Overflow {
  available: number
  needed: number
  /** The node of the document definition: a table, a row of columns, or a text that is kept on one line. */
  node: unknown
  what: 'a row of columns' | 'a table' | 'a text that is printed on one line'
}

/**
 * Looks at a document definition after pdfmake has laid it out, and returns the first table or
 * row of columns that came out wider than the room it had, or text that must stay on one line
 * and is wider than its column; `null` when everything fits. In each of those cases something
 * is printed outside its place: over its neighbour, in the margin or past the edge of the
 * paper, where an amount shows without its last digits or not at all.
 *
 * The default template breaks long words so that this does not happen (see `breakable`), but it
 * cannot know the width of a text before the renderer has measured it in the font. What is left
 * are documents such as one with figures of twenty digits in every column next to wide words,
 * or a column that a hook added. Those are caught here, after the fact, from the widths pdfmake
 * leaves on the definition it rendered (`_calcWidth`, `_maxWidth`, `_offsets`). They are
 * internal to pdfmake: when a version no longer sets them, the part of the check that needs
 * them finds nothing to compare and passes.
 */
const findOverflow = (content: unknown): null | Overflow => {
  const number = (value: unknown): null | number => (typeof value === 'number' && Number.isFinite(value) ? value : null)

  const walk = (node: unknown, available: number): null | Overflow => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = walk(child, available)
        if (found) {
          return found
        }
      }
      return null
    }
    if (typeof node !== 'object' || node === null) {
      return null
    }
    const item = node as Record<string, unknown>
    const margin = Array.isArray(item._margin) ? item._margin : []
    const inner = available - (number(margin[0]) ?? 0) - (number(margin[2]) ?? 0)

    if (Array.isArray(item.columns)) {
      const columns = item.columns as Record<string, unknown>[]
      const widths = columns.map((column) => number(column?._calcWidth))
      if (!widths.every((width): width is number => width !== null)) {
        return null
      }
      const total = widths.reduce((sum, width) => sum + width, 0) + (number(item._gap) ?? 0) * Math.max(0, widths.length - 1)
      if (total > inner + WIDTH_SLACK) {
        return { available: inner, needed: total, node, what: 'a row of columns' }
      }
      for (const [index, column] of columns.entries()) {
        const found = walk(column, widths[index])
        if (found) {
          return found
        }
      }
      return null
    }
    if (typeof item.table === 'object' && item.table !== null) {
      const table = item.table as { body?: unknown[][]; widths?: Record<string, unknown>[] }
      const widths = Array.isArray(table.widths) ? table.widths.map((column) => number(column?._calcWidth)) : []
      if (widths.length === 0 || !widths.every((width): width is number => width !== null)) {
        return null
      }
      const offsets = number((item._offsets as { total?: unknown } | undefined)?.total) ?? 0
      const total = widths.reduce((sum, width) => sum + width, 0) + offsets
      if (total > inner + WIDTH_SLACK) {
        return { available: inner, needed: total, node, what: 'a table' }
      }
      for (const row of table.body ?? []) {
        for (const [index, cell] of row.entries()) {
          // A cell that spans columns has the room of all of them; its own table check above covers the sum.
          const spans = typeof cell === 'object' && cell !== null && (number((cell as { colSpan?: unknown }).colSpan) ?? 1) > 1
          const found = !spans && index < widths.length ? walk(cell, widths[index]) : null
          if (found) {
            return found
          }
        }
      }
      return null
    }
    if (Array.isArray(item.stack)) {
      return walk(item.stack, inner)
    }
    if (item.text !== undefined && item.noWrap === true) {
      const width = number(item._maxWidth)
      if (width !== null && width > inner + WIDTH_SLACK) {
        return { available: inner, needed: width, node, what: 'a text that is printed on one line' }
      }
    }
    return null
  }

  // The room between the page's margins, which pdfmake notes on every node it placed.
  const first = Array.isArray(content) ? (content as { positions?: { pageInnerWidth?: unknown }[] }[]).find((node) => node?.positions?.[0]) : undefined
  const pageInnerWidth = number(first?.positions?.[0]?.pageInnerWidth)
  return pageInnerWidth === null ? null : walk(content, pageInnerWidth)
}

/**
 * The reason of the refusal for something that is still wider than its room after the compact
 * layout broke every long word: which part of the invoice it is, and which fields hold what
 * cannot be made narrower. In the compact layout only figures, dates and the headings of the
 * lines table are kept on one line, so those are what is named. A part that is none of the
 * template's own (a table that a hook added) is named by its kind.
 */
const overflowReason = (overflow: Overflow, sections: Partial<InvoicePdfSections>, view: InvoicePdfView, format: InvoicePdfFormat): string => {
  const room = `needs ${Math.ceil(overflow.needed)} points where ${Math.floor(overflow.available)} are available, also with every long word broken`
  /** The index of the entry whose printed text is the longest. */
  const widest = <T>(entries: T[], printed: (entry: T) => string): number =>
    entries.reduce((best, entry, index) => (printed(entry).length > printed(entries[best]).length ? index : best), 0)

  if (overflow.node === sections.lines) {
    const quantity = widest(view.lines, (line) => format.number(line.quantity))
    const unitAmount = widest(view.lines, (line) => format.money(line.unitAmount))
    const totalAmount = widest(view.lines, (line) => format.money(line.totalAmount))
    return (
      `the lines of the invoice would be wider than the page: their table ${room}. ` +
      'Quantities, unit prices and amounts are printed whole, on one line each; ' +
      `the longest are "items.${quantity}.quantity", "items.${unitAmount}.unitAmount" and "items.${totalAmount}.totalAmount". ` +
      'The headings of the columns (invoicePdf.labels) are printed on one line too.'
    )
  }
  if (overflow.node === sections.totals) {
    const row = view.taxBreakdown.length > 0 ? widest(view.taxBreakdown, (rate) => format.money(rate.taxAmount)) : null
    return (
      `the totals of the invoice would be wider than their place: their table ${room}. ` +
      `Amounts are printed whole, on one line each: "subtotal", "taxAmount", "amount"${row === null ? '' : ` and "taxBreakdown.${row}.taxAmount"`}.`
    )
  }
  const details = sections.details
  if (details && (overflow.node === details || details.columns.includes(overflow.node as never))) {
    return `the customer and the invoice's number and dates would be wider than the page: together they ${room.replace('needs', 'need')}. The dates and the labels next to them (invoicePdf.labels) are printed on one line each.`
  }
  if (overflow.node === sections.header) {
    return `the title and the seller's details would be wider than the page: together they ${room.replace('needs', 'need')}.`
  }
  return `the document would be wider than the page: ${overflow.what} ${room}. A word or a figure in it is too long to be printed next to the others.`
}

/** Which invoice to render, and for whom. */
export type RenderInvoicePdfArgs = {
  /**
   * With `id`: whether to skip the invoices collection's read access. `true` by default, like
   * the Local API; pass `false` with `user` (or a `req` that has one) to render only what that
   * user may read.
   */
  overrideAccess?: boolean
  /**
   * Options that replace those of the plugin's `invoicePdf` for this render, for example another
   * locale. An option given here replaces the plugin's option of that name as a whole (`labels`
   * and `hooks` are not merged). `notes` given here is printed in place of the invoice's
   * `customerNotes`.
   */
  overrides?: Partial<InvoicePdfConfig>
  /** The user for the access check when `overrideAccess` is `false`. Defaults to `req.user`. */
  user?: PayloadRequest['user']
} & ({ id: number | string; invoice?: never } | { id?: never; invoice: InvoicePdfDocument }) &
  ({ payload: Payload; req?: PayloadRequest } | { payload?: Payload; req: PayloadRequest })

const resolve = async <T>(value: ((context: InvoicePdfContext) => Promise<T> | T) | T | undefined, context: InvoicePdfContext): Promise<T | undefined> =>
  typeof value === 'function' ? await (value as (context: InvoicePdfContext) => Promise<T> | T)(context) : value

/**
 * Renders an invoice as a PDF and returns the file's bytes.
 *
 * Pass the invoice's `id`, or the `invoice` document when you have it (depth 0 is enough).
 * Pass `req` when there is one, so the document is read in the request's transaction and the
 * hooks and option functions see the request's user and locale; with only `payload`, a request
 * without a user is made for them.
 *
 * **No access control by default.** Like the Local API, this function reads the invoice with
 * `overrideAccess: true` unless told otherwise, also when it is given a `user` or a `req` that
 * has one. In a route that serves the PDF to its caller, pass `overrideAccess: false`:
 *
 * ```typescript
 * const pdf = await renderInvoicePdf({ req, id, overrideAccess: false })
 * ```
 *
 * A document passed as `invoice` is rendered as it is; whoever read it decided who may see it.
 *
 * Throws:
 * - when the plugin's `invoicePdf` option is not set;
 * - an `APIError` with status 501 when `pdfmake` is not installed (naming the package);
 * - whatever the read of the invoice throws: `NotFound` for an id that does not exist, that
 *   the user may not read or that is in the trash, `Forbidden` for a user who may read no
 *   invoices at all;
 * - an `APIError` with status 422 for an invoice that cannot be rendered: a field the PDF
 *   needs (`number`, `currency`, `items` with `description`, `quantity` and `unitAmount`,
 *   `subtotal`, `taxAmount`, `amount`) is missing or of the wrong type, the currency is not
 *   one `Intl` knows, an amount is not a whole number, or the invoice is over the `limits`
 *   option. It is thrown before any option function, template or hook has run. Two refusals
 *   come later, because they can only be known then: a text of the `notes`, `seller` or
 *   `footer` option over the limits for one text, and a document that turned out wider than
 *   the page when it was laid out.
 *
 * A render is synchronous CPU work: nothing else is served by this Node.js process while it
 * runs. See the `limits` option. Renders go through a queue, one at a time by default (the
 * `queue` option), so a call waits while other PDFs are rendered.
 */
export function renderInvoicePdf(args: RenderInvoicePdfArgs): Promise<Buffer> {
  return renderInvoicePdfInLane(args, 'host')
}

/**
 * {@link renderInvoicePdf} for a caller that says which lane of the queue its render waits in:
 * the endpoint's requests in one, the calls of host code in the other, see `RenderQueue`.
 *
 * For the plugin's own endpoint; not part of the package's API.
 */
export async function renderInvoicePdfInLane(args: RenderInvoicePdfArgs, lane: RenderLane): Promise<Buffer> {
  const payload = args.payload ?? (args.req as PayloadRequest).payload
  const pluginConfig = useBillingPlugin(payload)?.config
  if (!pluginConfig) {
    throw new Error('Billing plugin not initialized. Make sure billingPlugin is configured and Payload has finished initializing.')
  }
  if (!pluginConfig.invoicePdf) {
    throw new Error('Invoice PDFs are off. Set the invoicePdf option of billingPlugin to turn them on.')
  }
  const options: InvoicePdfConfig = { ...invoicePdfOptions(pluginConfig), ...args.overrides }
  // The plugin's own options were checked when Payload started. With overrides the options of
  // this call are checked as they are used, together: a `font` given here may be defined by the
  // plugin's `fonts`.
  if (args.overrides) {
    validateInvoicePdfOptions(options)
  }
  const limits = resolveLimits(options.limits)
  const req = args.req ?? (await createLocalReq({ user: args.user ?? undefined }, payload))

  const invoice: unknown =
    args.invoice ??
    (await payload.findByID({
      id: args.id,
      collection: extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection),
      depth: 0,
      overrideAccess: args.overrideAccess ?? true,
      req,
      user: args.user ?? req.user,
    }))
  // Refuses an incomplete or oversized invoice before anything is done with it.
  assertInvoiceRenderable(invoice, limits)

  const context: InvoicePdfContext = { invoice, payload, req }
  const numbering = pluginConfig.invoiceNumbers
  const timeZone = options.timeZone ?? (typeof numbering === 'object' ? numbering.timeZone : undefined) ?? 'UTC'
  const font = options.font ?? DEFAULT_FONT
  const renderer = await rendererFor(options.fonts)
  // What the font cannot print is replaced in every text before it is laid out, see `printableText`.
  const has = await glyphsOf(renderer, font)
  const print = (value: string): string => printableText(value, has)
  // The default font has the digits 0 to 9 only, so a locale with other digits is printed with those.
  const format = printableFormat(
    createFormat(invoice.currency, options.locale ?? 'en', timeZone, font === DEFAULT_FONT, (value) => canPrint(value, has)),
    print,
  )
  const configuredSeller = sellerView(await resolve(options.seller, context))
  // What the host configures is text of the document like the invoice's own, and a function may
  // have built it from stored data: each text is held to the limits for one text.
  const { bank: sellerBank, logo: _logo, ...sellerTexts } = configuredSeller
  const configuredTexts: [name: string, value: null | string | undefined][] = []
  for (const [field, value] of Object.entries({ ...sellerTexts, ...Object.fromEntries(Object.entries(sellerBank ?? {}).map(([name, text]) => [`bank.${name}`, text])) })) {
    for (const line of Array.isArray(value) ? value : [value]) {
      configuredTexts.push([`the seller option's "${field}"`, line])
    }
  }
  const logo = await embedLogo(configuredSeller.logo)
  const seller = logo ? { ...configuredSeller, logo } : configuredSeller

  // Which text goes under the totals. `notes` in the overrides of this call is a text chosen
  // for this one render, so it is printed. Otherwise the invoice's own text for the customer
  // wins, and the plugin's `notes` option is the text for invoices without one.
  const customerNotes = text(invoice.customerNotes)
  const overrideNotes = args.overrides?.notes === undefined ? null : text(await resolve(args.overrides.notes, context))
  const notes = overrideNotes ?? customerNotes ?? text(await resolve(options.notes, context))
  if (notes !== customerNotes) {
    configuredTexts.push(['the text of the notes option', notes])
  }
  const footer = text(await resolve(options.footer, context))
  configuredTexts.push(['the text of the footer option', footer])
  for (const [name, value] of configuredTexts) {
    assertConfiguredTextWithinLimits(name, value, limits)
  }
  // The default template makes the bottom margin as high as the footer needs. A footer that
  // takes most of the page leaves no room for the invoice, which pdfmake answers with an
  // error of its own ("Content cannot fit on a page").
  if (!options.template && footerLines(footer) > MOST_FOOTER_LINES) {
    refuse(`the text of the footer option needs some ${footerLines(footer)} lines at the foot of every page, and the default template prints at most ${MOST_FOOTER_LINES}.`)
  }
  const view = printableView(buildInvoiceView({ format, invoice, notes, seller }), print)
  const labels = printableLabels(resolveLabels(options.labels), print)

  /** Builds the document definition: the template, then the hooks. `compact` asks the default template for its narrow layout. */
  const build = async (compact: boolean): Promise<{ definition: TDocumentDefinitions; sections: Partial<InvoicePdfSections> }> => {
    const templateArgs: InvoicePdfTemplateArgs = {
      format,
      labels,
      options: {
        colors: { accent: '#0f172a', line: '#e2e8f0', muted: '#64748b', text: '#1e293b', ...options.colors },
        ...(compact ? { compact } : {}),
        font,
        footer: footer === null ? null : print(footer),
        pageSize: options.pageSize ?? 'A4',
      },
      payload,
      req,
      view,
    }
    let definition: TDocumentDefinitions
    let sections: Partial<InvoicePdfSections> = {}
    if (options.template) {
      definition = await options.template(templateArgs)
    } else {
      ;({ definition, sections } = defaultInvoicePdfTemplate(templateArgs))
    }
    for (const hook of options.hooks?.beforeRender ?? []) {
      definition = (await hook({ ...templateArgs, definition, invoice, sections })) ?? definition
    }
    // After the hooks, which may have added the first remark. A template of the host has no sections.
    separateRemarks(sections.remarks)
    return { definition, sections }
  }
  // pdfmake changes the definition it renders (strings become objects), so a definition is
  // rendered once and never kept. The render itself, the synchronous part, waits for its turn.
  const queue = renderQueueFor(pluginConfig)
  const render = (definition: TDocumentDefinitions): Promise<Buffer> =>
    queue
      .run(() => renderer.pdfmake.createPdf(definition).getBuffer(), lane)
      .catch((error: unknown) => {
        throw shippedFontMissing(error, renderer.shippedFontFiles) ?? error
      })

  const first = await build(false)
  const pdf = await render(first.definition)
  // A template of the host lays out its own document; only the default one promises that
  // nothing leaves the page, also after the host's hooks changed it.
  if (options.template || !findOverflow(first.definition.content)) {
    return pdf
  }
  // The columns did not fit next to each other: a long figure next to wide words, in most
  // cases. The compact layout breaks words much sooner, which fits nearly every such invoice.
  // It lays a text out in more pieces, so the invoice is first held to the limits as they
  // count for that layout; without that, the second attempt could take many times the first.
  try {
    assertInvoiceRenderable(invoice, limits, LONGEST_UNBROKEN_TIGHT)
    for (const [name, value] of configuredTexts) {
      assertConfiguredTextWithinLimits(name, value, limits, LONGEST_UNBROKEN_TIGHT)
    }
  } catch {
    const overflow = findOverflow(first.definition.content)!
    refuse(
      `the document would be wider than the page: ${overflow.what} needs ${Math.ceil(overflow.needed)} points where ${Math.floor(overflow.available)} are available. ` +
        'A word or a figure in it is too long to be printed next to the others, and the invoice has too much text to be laid out with its words broken shorter (invoicePdf.limits.words and wordsPerText).',
    )
  }
  const second = await build(true)
  const compactPdf = await render(second.definition)
  const overflow = findOverflow(second.definition.content)
  if (overflow) {
    refuse(overflowReason(overflow, second.sections, view, format))
  }
  return compactPdf
}

/**
 * The file name of an invoice's PDF, without a path and safe to put in a header: the
 * `filename` option's result or `invoice-<number>` (also when the option returns something
 * that is not a string), with every character outside letters, digits, dot, dash and
 * underscore replaced, cut to `MAX_FILENAME_LENGTH` characters, and `.pdf` appended. The
 * option may be an async function, like the other option functions.
 */
export const invoicePdfFilename = async (options: InvoicePdfConfig, context: InvoicePdfContext): Promise<string> => {
  const fromOption: unknown = await options.filename?.(context)
  const number: unknown = context.invoice.number
  const name = typeof fromOption === 'string' ? fromOption : typeof number === 'string' ? `invoice-${number}` : 'invoice'
  const safe = name
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_FILENAME_LENGTH)
    .replace(/-+$/, '')
  return `${safe || 'invoice'}.pdf`
}
