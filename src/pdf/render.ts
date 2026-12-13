import type { Payload, PayloadRequest } from 'payload'
import type { TDocumentDefinitions, TFontDictionary } from 'pdfmake/interfaces'

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { APIError, createLocalReq } from 'payload'

import type { InvoicePdfConfig, InvoicePdfContext, InvoicePdfDocument, InvoicePdfSections, InvoicePdfTemplateArgs } from './types'

import type { BillingPluginConfig } from '../plugin/config'

import { defaults } from '../plugin/config'
import { useBillingPlugin } from '../plugin/index'
import { extractSlug } from '../plugin/utils'
import { assertInvoiceRenderable, assertNotesWithinLimits, resolveLimits, validateInvoicePdfOptions } from './check'
import { resolveLabels } from './labels'
import { defaultInvoicePdfTemplate } from './template'
import { buildInvoiceView, createFormat, sellerView, text } from './view'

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
  createPdf: (definition: TDocumentDefinitions) => { getBuffer: () => Promise<Buffer> }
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
 * @internal Exported for dev/invoice-pdf.spec.ts and scripts/verify-packed-exports.sh; not part of the package's API.
 */
export const loadPdfMake = async (): Promise<{ pdfmake: { constructor: new () => PdfMake }; roboto: TFontDictionary }> => {
  try {
    const pdfmake = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ 'pdfmake')) as unknown as {
      default: { constructor: new () => PdfMake }
    }
    const roboto = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ 'pdfmake/fonts/Roboto.js')) as unknown as {
      default: TFontDictionary
    }
    return { pdfmake: pdfmake.default, roboto: roboto.default }
  } catch (error) {
    if (isMissingPackage(error)) {
      throw new APIError(
        `Invoice PDFs need the "${PDF_PACKAGE}" package, which is not installed. ` +
          `Add it to your project's dependencies, for example with "pnpm add ${PDF_PACKAGE}".`,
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
const instances = new Map<string, PdfMake>()

const pdfMakeFor = async (extraFonts: TFontDictionary | undefined) => {
  const key = JSON.stringify(extraFonts ?? {})
  const existing = instances.get(key)
  if (existing) {
    return existing
  }
  const { pdfmake: shared, roboto } = await loadPdfMake()
  const fonts: TFontDictionary = { ...roboto, ...extraFonts }
  const fontFiles = new Set(
    Object.values(fonts).flatMap((family) => Object.values(family).filter((file): file is string => typeof file === 'string')),
  )
  const pdfmake = new shared.constructor()
  pdfmake.setFonts(fonts)
  pdfmake.setUrlAccessPolicy(() => false)
  pdfmake.setLocalAccessPolicy((file) => fontFiles.has(file) || STANDARD_FONT.test(file))
  instances.set(key, pdfmake)
  return pdfmake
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
  if (logo.startsWith('data:')) {
    // Anything else that starts with `data:` is taken by the PDF library for the name of a
    // file and opened, past the rule that the renderer reads font files only.
    if (!/^data:image\/(?:png|jpe?g);base64,/.test(logo)) {
      throw new Error('invoicePdf.seller.logo: a data: URL has to be a base64-encoded PNG or JPEG (data:image/png;base64,...).')
    }
    return logo
  }
  if (!path.isAbsolute(logo)) {
    throw new Error('invoicePdf.seller.logo has to be a data: URL or the absolute path of a PNG or JPEG file; a relative path or a URL was given.')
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
 *   one `Intl` knows, or the invoice is over the `limits` option. It is thrown before any
 *   option function, template or hook has run.
 *
 * A render is synchronous CPU work: nothing else is served by this Node.js process while it
 * runs. See the `limits` option.
 */
export async function renderInvoicePdf(args: RenderInvoicePdfArgs): Promise<Buffer> {
  const payload = args.payload ?? (args.req as PayloadRequest).payload
  const pluginConfig = useBillingPlugin(payload)?.config
  if (!pluginConfig) {
    throw new Error('Billing plugin not initialized. Make sure billingPlugin is configured and Payload has finished initializing.')
  }
  if (!pluginConfig.invoicePdf) {
    throw new Error('Invoice PDFs are off. Set the invoicePdf option of billingPlugin to turn them on.')
  }
  // The plugin's own options were checked when Payload started; those of this call are checked here.
  validateInvoicePdfOptions(args.overrides)
  const options: InvoicePdfConfig = { ...invoicePdfOptions(pluginConfig), ...args.overrides }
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
  // The default font has the digits 0 to 9 only, so a locale with other digits is printed with those.
  const format = createFormat(invoice.currency, options.locale ?? 'en', timeZone, font === DEFAULT_FONT)
  const configuredSeller = sellerView(await resolve(options.seller, context))
  const logo = await embedLogo(configuredSeller.logo)
  const seller = logo ? { ...configuredSeller, logo } : configuredSeller

  // Which text goes under the totals. `notes` in the overrides of this call is a text chosen
  // for this one render, so it is printed. Otherwise the invoice's own text for the customer
  // wins, and the plugin's `notes` option is the text for invoices without one.
  const customerNotes = text(invoice.customerNotes)
  const overrideNotes = args.overrides?.notes === undefined ? null : text(await resolve(args.overrides.notes, context))
  const notes = overrideNotes ?? customerNotes ?? text(await resolve(options.notes, context))
  if (notes !== customerNotes) {
    assertNotesWithinLimits(notes, limits)
  }
  const view = buildInvoiceView({ format, invoice, notes, seller })

  const templateArgs: InvoicePdfTemplateArgs = {
    format,
    labels: resolveLabels(options.labels),
    options: {
      colors: { accent: '#0f172a', line: '#e2e8f0', muted: '#64748b', text: '#1e293b', ...options.colors },
      font,
      footer: text(await resolve(options.footer, context)),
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

  const pdfmake = await pdfMakeFor(options.fonts)
  // pdfmake changes the definition it renders (strings become objects), so a definition is
  // rendered once and never kept.
  return await pdfmake.createPdf(definition).getBuffer()
}

/**
 * The file name of an invoice's PDF, without a path and safe to put in a header: the
 * `filename` option's result or `invoice-<number>` (also when the option returns something
 * that is not a string), with every character outside letters, digits, dot, dash and
 * underscore replaced, cut to `MAX_FILENAME_LENGTH` characters, and `.pdf` appended.
 */
export const invoicePdfFilename = (options: InvoicePdfConfig, context: InvoicePdfContext): string => {
  const fromOption: unknown = options.filename?.(context)
  const number: unknown = context.invoice.number
  const name = typeof fromOption === 'string' ? fromOption : typeof number === 'string' ? `invoice-${number}` : 'invoice'
  const safe = name
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_FILENAME_LENGTH)
    .replace(/-+$/, '')
  return `${safe || 'invoice'}.pdf`
}
