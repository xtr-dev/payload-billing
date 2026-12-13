import type { Payload, PayloadRequest } from 'payload'
import type { TDocumentDefinitions, TFontDictionary } from 'pdfmake/interfaces'

import { createLocalReq } from 'payload'

import type { Invoice } from '../plugin/types/index'
import type { InvoicePdfConfig, InvoicePdfContext, InvoicePdfSections, InvoicePdfTemplateArgs, InvoiceSeller } from './types'

import type { BillingPluginConfig } from '../plugin/config'

import { defaults } from '../plugin/config'
import { useBillingPlugin } from '../plugin/index'
import { extractSlug } from '../plugin/utils'
import { resolveLabels } from './labels'
import { defaultInvoicePdfTemplate } from './template'
import { buildInvoiceView, createFormat } from './view'

/** The package the PDFs are rendered with: an optional peer dependency of the plugin. */
const PDF_PACKAGE = 'pdfmake'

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
 * turned the feature on without installing the package is told which package to add.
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
      throw new Error(
        `Invoice PDFs need the "${PDF_PACKAGE}" package, which is not installed. ` +
          `Add it to your project's dependencies, for example with "pnpm add ${PDF_PACKAGE}".`,
      )
    }
    throw error
  }
}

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
 * plus the logo paths the `seller` option named (`allowedPaths`), and it may fetch no URL at all:
 * a document definition can name files and URLs, and part of it comes from host hooks working
 * with stored data.
 */
const instances = new Map<string, { allowedPaths: Set<string>; pdfmake: PdfMake }>()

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
  const allowedPaths = new Set<string>()
  const pdfmake = new shared.constructor()
  pdfmake.setFonts(fonts)
  pdfmake.setUrlAccessPolicy(() => false)
  pdfmake.setLocalAccessPolicy((path) => fontFiles.has(path) || allowedPaths.has(path) || STANDARD_FONT.test(path))
  const instance = { allowedPaths, pdfmake }
  instances.set(key, instance)
  return instance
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
  /** Options that replace those of the plugin's `invoicePdf` for this render, for example another locale. */
  overrides?: Partial<InvoicePdfConfig>
  /** The user for the access check when `overrideAccess` is `false`. Defaults to `req.user`. */
  user?: PayloadRequest['user']
} & ({ id: number | string; invoice?: never } | { id?: never; invoice: Invoice }) &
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
 * Throws when the plugin's `invoicePdf` option is not set, when `pdfmake` is not installed
 * (naming the package), and whatever the read of the invoice throws: `NotFound` for an id
 * that does not exist or that the user may not read, `Forbidden` for a user who may read no
 * invoices at all.
 */
export async function renderInvoicePdf(args: RenderInvoicePdfArgs): Promise<Buffer> {
  const payload = args.payload ?? args.req!.payload
  const pluginConfig = useBillingPlugin(payload)?.config
  if (!pluginConfig) {
    throw new Error('Billing plugin not initialized. Make sure billingPlugin is configured and Payload has finished initializing.')
  }
  if (!pluginConfig.invoicePdf) {
    throw new Error('Invoice PDFs are off. Set the invoicePdf option of billingPlugin to turn them on.')
  }
  const options: InvoicePdfConfig = { ...invoicePdfOptions(pluginConfig), ...args.overrides }
  const req = args.req ?? (await createLocalReq({ user: args.user ?? undefined }, payload))

  const invoice =
    args.invoice ??
    ((await payload.findByID({
      id: args.id,
      collection: extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection),
      depth: 0,
      overrideAccess: args.overrideAccess ?? true,
      req,
      user: args.user ?? req.user,
    })) as unknown as Invoice)

  const context: InvoicePdfContext = { invoice, payload, req }
  const numbering = pluginConfig.invoiceNumbers
  const timeZone = options.timeZone ?? (typeof numbering === 'object' ? numbering.timeZone : undefined) ?? 'UTC'
  const format = createFormat(invoice.currency, options.locale ?? 'en', timeZone)
  const seller: InvoiceSeller = (await resolve(options.seller, context)) ?? { name: '' }
  // The invoice's own text for the customer wins; the option is the text for invoices without one.
  const customerNotes = typeof invoice.customerNotes === 'string' && invoice.customerNotes.trim() !== '' ? invoice.customerNotes : null
  const view = buildInvoiceView({ format, invoice, notes: customerNotes ?? (await resolve(options.notes, context)) ?? null, seller })

  const templateArgs: InvoicePdfTemplateArgs = {
    format,
    labels: resolveLabels(options.labels),
    options: {
      colors: { accent: '#0f172a', line: '#e2e8f0', muted: '#64748b', text: '#1e293b', ...options.colors },
      font: options.font ?? 'Roboto',
      footer: (await resolve(options.footer, context)) ?? null,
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

  const { allowedPaths, pdfmake } = await pdfMakeFor(options.fonts)
  // The logo is the one file besides the fonts that the configuration names. A `data:` URL
  // needs no permission; a path is added to what this instance may read, and stays there,
  // since it comes from the host's own `seller` option.
  const logoPath = seller.logo && !seller.logo.startsWith('data:') ? seller.logo : undefined
  if (logoPath) {
    allowedPaths.add(logoPath)
  }
  // pdfmake changes the definition it renders (strings become objects), so a definition is
  // rendered once and never kept.
  return await pdfmake.createPdf(definition).getBuffer()
}

/**
 * The file name of an invoice's PDF, without a path and safe to put in a header: the
 * `filename` option's result or `invoice-<number>`, with every character outside letters,
 * digits, dot, dash and underscore replaced, and `.pdf` appended.
 */
export const invoicePdfFilename = (options: InvoicePdfConfig, context: InvoicePdfContext): string => {
  const name = options.filename?.(context) ?? `invoice-${context.invoice.number}`
  return `${name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'invoice'}.pdf`
}
