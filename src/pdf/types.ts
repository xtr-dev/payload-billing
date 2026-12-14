import type { Payload, PayloadRequest } from 'payload'
// Types only: `pdfmake` is an optional peer dependency and must never be imported for its
// code from a file the main entry loads. Its types come from `@types/pdfmake`.
import type { ContentColumns, ContentStack, ContentTable, TDocumentDefinitions, TFontDictionary } from 'pdfmake/interfaces'

import type { Invoice } from '../plugin/types/index'

/** Who issues the invoices: the block a PDF prints opposite the customer. */
export interface InvoiceSeller {
  /** Address lines, printed one below the other: street, postal code and city, country. */
  address?: string[]
  /** Bank details for customers who pay by transfer. */
  bank?: {
    /** The name the account is held in, when it differs from `name`. */
    accountHolder?: string
    bic?: string
    iban?: string
    /** The bank's name. */
    name?: string
  }
  email?: string
  /**
   * The logo, printed above the seller's name: a `data:` URL (PNG or JPEG) or the absolute path
   * of a PNG or JPEG file on the server. A relative path, a `file:` URL and a web URL are
   * refused. It is scaled to fit 140 × 60 points.
   *
   * A file is read by the plugin for each render and handed to templates and hooks as a
   * `data:` URL, so `view.seller.logo` is never a path.
   */
  logo?: string
  /** The legal name. */
  name: string
  phone?: string
  /** Company registration number (chamber of commerce, companies house). */
  registrationNumber?: string
  /** Tax or VAT identification number. */
  taxId?: string
  website?: string
}

/**
 * The texts of the default template. Override any of them through `invoicePdf.labels` to
 * translate the invoice without replacing the template. `{…}` marks a value the template
 * fills in.
 */
export interface InvoicePdfLabels {
  bankAccountHolder: string
  bankName: string
  bic: string
  billTo: string
  /** The customer's tax id in the "bill to" block. */
  customerTaxId: string
  description: string
  discount: string
  dueDate: string
  iban: string
  /** Line under the total when the prices include tax. */
  includesTax: string
  /** The document's title. */
  invoice: string
  issueDate: string
  lineTotal: string
  number: string
  /** `{page}` and `{pages}`. */
  page: string
  /** `{date}`. Printed as the status of an invoice whose status is `paid` and that has a `paidAt`. */
  paidOn: string
  quantity: string
  registrationNumber: string
  /** The seller's tax id. */
  sellerTaxId: string
  status: string
  statuses: Record<Invoice['status'], string>
  subtotal: string
  /** The subtotal's label on an invoice whose prices include tax: its subtotal is a sum of prices with tax in them. */
  subtotalIncludingTax: string
  /** The single tax row of an invoice without a breakdown, and the tax column of the lines. */
  tax: string
  /** A breakdown row: `{label}` is the rate's label, `{net}` the amount it applies to. */
  taxOn: string
  total: string
  unitPrice: string
}

/** One line of the invoice, as the template prints it. */
export interface InvoicePdfLine {
  description: string
  quantity: number
  /** What the line's tax column says: the rate's label, or the rate with a percent sign. `null` without a rate. */
  taxLabel: null | string
  taxRate: null | number
  /** In the currency's smallest unit. */
  totalAmount: number
  unitAmount: number
}

/** One tax rate of the invoice, as the template prints it. */
export interface InvoicePdfTaxRow {
  /** The rate's label, or the rate with a percent sign. */
  label: string
  netAmount: number
  rate: number
  /** Why no tax is charged, when the rate's category says so. */
  reason: null | string
  taxAmount: number
  taxCategory: null | string
}

/**
 * An invoice as the template sees it: the stored document reduced to what an invoice prints,
 * with every optional field settled. Templates and hooks read this and not the raw document,
 * so a new field of the collection reaches them as a new property here and nothing else moves.
 * The raw document is there too, as `invoice`, for fields of your own.
 */
export interface InvoicePdfView {
  /** What the customer pays, in the currency's smallest unit. */
  amount: number
  currency: string
  customer: {
    /** The billing address as lines: street lines, postal code and city, state, country. */
    address: string[]
    company: null | string
    email: null | string
    name: null | string
    phone: null | string
    taxId: null | string
  }
  discountAmount: number
  dueDate: Date | null
  /** The stored invoice. */
  invoice: Invoice
  /** The date of issue: `issuedAt`, or `createdAt` for an invoice from before that field existed. */
  issueDate: Date | null
  lines: InvoicePdfLine[]
  /**
   * Text printed under the totals: the `notes` of this render's `overrides` when there are
   * any, else the invoice's `customerNotes`, else the `notes` option. The invoice's `notes`
   * field is internal and is not printed.
   */
  notes: null | string
  number: string
  paidAt: Date | null
  pricesIncludeTax: boolean
  seller: InvoiceSeller
  status: Invoice['status']
  subtotal: number
  taxAmount: number
  /** Net and tax per rate. Empty for an invoice without rates and for one with a tax total of the host's. */
  taxBreakdown: InvoicePdfTaxRow[]
  /**
   * The distinct reasons why no tax is charged, in order: the sentences an invoice at 0% has to
   * carry. From the breakdown, or from the lines' `taxReason` for an invoice without one (a tax
   * total of the host's replaces the breakdown and leaves the reasons on the lines).
   */
  taxReasons: string[]
}

/** Formatters for the invoice's currency, locale and time zone. */
export interface InvoicePdfFormat {
  /** A date in the invoice's locale and time zone; an empty string for `null`. */
  date: (value: Date | null) => string
  /** Fills the `{…}` places of a label. */
  label: (template: string, values: Record<string, number | string>) => string
  /** An amount in the currency's smallest unit, as text with the currency (`€ 1.234,56`). */
  money: (amount: number) => string
  /** A quantity or rate in the invoice's locale. */
  number: (value: number) => string
}

/**
 * The named parts of the default template's definition. They are the same objects that sit in
 * `definition.content`, so a hook that changes one changes the document.
 */
export interface InvoicePdfSections {
  /** Customer block on the left, invoice number and dates on the right. */
  details: ContentColumns
  /** Title on the left, seller block on the right. */
  header: ContentColumns
  /**
   * The lines table. `table.body[0]` is the header row; `table.body[i + 1]` is `view.lines[i]`.
   * Add a column by adding a width to `table.widths` and a cell to every row.
   */
  lines: ContentTable
  /** Notes, tax reasons and bank details under the totals. Push your own paragraphs here. */
  remarks: ContentStack
  /**
   * The totals table: two cells per row, label and amount. The last row is the total, unless
   * the prices include tax, in which case the tax rows follow it.
   */
  totals: ContentTable
}

/**
 * An invoice document as `renderInvoicePdf` takes it: the plugin's own `Invoice`, the `Invoice`
 * of a host's generated types (where `number` and other fields are optional), or a document
 * read with `select` or field-level access. The type asks for little because the function
 * checks the document itself and refuses one without the fields the PDF needs.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- An index signature of `any` is what lets an interface from generated types be assigned here; `unknown` would refuse it.
export type InvoicePdfDocument = { [field: string]: any; id: number | string }

/** What a template function receives. */
export interface InvoicePdfTemplateArgs {
  format: InvoicePdfFormat
  labels: InvoicePdfLabels
  /** The options of `invoicePdf` that concern the look, with their defaults filled in. */
  options: {
    colors: Required<NonNullable<InvoicePdfConfig['colors']>>
    /**
     * `true` on the second attempt at an invoice that the default template could not fit on the
     * page: its figures are so long or its words so wide that the columns need more than the
     * page's width. The default template then breaks every run of more than six characters and
     * wraps the texts it otherwise keeps on one line. Not set on the first attempt.
     */
    compact?: boolean
    font: string
    footer: null | string
    pageSize: 'A4' | 'LETTER'
  }
  payload: Payload
  req: PayloadRequest
  view: InvoicePdfView
}

/** A template: builds the pdfmake document definition for one invoice. */
export type InvoicePdfTemplate = (args: InvoicePdfTemplateArgs) => Promise<TDocumentDefinitions> | TDocumentDefinitions

/** What a `beforeRender` hook receives. */
export interface InvoicePdfBeforeRenderArgs extends InvoicePdfTemplateArgs {
  /** The document definition so far. Change it in place, or return a new one. */
  definition: TDocumentDefinitions
  /** The stored invoice, the same object as `view.invoice`. */
  invoice: Invoice
  /**
   * The named parts of the default template. Empty when `template` replaced the default
   * template, which has parts of its own.
   */
  sections: Partial<InvoicePdfSections>
}

/**
 * Changes the document before it is rendered. Return the definition to use, or nothing to keep
 * the one that was passed (changed in place or not).
 */
export type InvoicePdfBeforeRenderHook = (
  args: InvoicePdfBeforeRenderArgs,
) => Promise<TDocumentDefinitions | void> | TDocumentDefinitions | void

/** What the functions of the `invoicePdf` option that depend on the invoice are called with. */
export interface InvoicePdfContext {
  invoice: Invoice
  payload: Payload
  req: PayloadRequest
}

/** The plugin's `invoicePdf` option. */
export interface InvoicePdfConfig {
  /** Colours of the default template, as CSS hex values. */
  colors?: {
    /** The title, the table header's line and the total. Default `#0f172a`. */
    accent?: string
    /** Rules between table rows. Default `#e2e8f0`. */
    line?: string
    /** Labels and the footer. Default `#64748b`. */
    muted?: string
    /** Body text. Default `#1e293b`. */
    text?: string
  }
  /**
   * `GET /api/<invoices slug>/:id/pdf`, which answers with the PDF for whoever may read the
   * invoice. Default `true`; `false` leaves only `renderInvoicePdf`.
   */
  endpoint?: boolean
  /**
   * The download's file name, without `.pdf`. Default: `invoice-<number>`, which is also used
   * when the function returns something else than a string. Characters that cannot be in a
   * file name are replaced, and the name is cut to 100 characters. The function may be async.
   */
  filename?: (context: InvoicePdfContext) => Promise<string> | string
  /**
   * The font family of the document. Default `Roboto`, which pdfmake ships: Latin, Greek and
   * Cyrillic. For another script, add a family to `fonts` and name it here.
   *
   * A character the font has no glyph for is printed as the replacement character `�` (a
   * question mark when the font lacks that too): the missing glyph itself is drawn wider than
   * it is measured, over the text or figure next to it.
   */
  font?: string
  /**
   * Font families besides Roboto, in pdfmake's form: per family the absolute paths of the
   * TTF files for `normal`, `bold`, `italics` and `bolditalics`.
   */
  fonts?: TFontDictionary
  /**
   * Text at the bottom of every page, next to the page number. The bottom margin of the default
   * template grows with it, up to 30 lines; a longer footer is refused with a 422.
   */
  footer?: ((context: InvoicePdfContext) => Promise<string> | string) | string
  hooks?: {
    /**
     * Called in order with the document definition, after the template built it and before it
     * is rendered. See {@link InvoicePdfBeforeRenderHook}.
     *
     * The hooks run a second time for an invoice that did not fit the page at first and is
     * laid out again in the compact form (`options.compact` is then `true`), each time on a
     * definition that the template built anew.
     */
    beforeRender?: InvoicePdfBeforeRenderHook[]
  }
  /** Texts of the default template, merged over the English defaults. */
  labels?: { statuses?: Partial<InvoicePdfLabels['statuses']> } & Partial<Omit<InvoicePdfLabels, 'statuses'>>
  /**
   * The most an invoice may hold to be rendered. An invoice over a limit is not rendered: the
   * endpoint answers 422 and `renderInvoicePdf` throws an `APIError` with that status, before
   * any option function, template or hook runs. A render is synchronous CPU work that blocks
   * the server for as long as it takes, and its time grows with the content; the limits bound
   * it. The totals count the stored invoice. The limits for one text also hold for each text
   * of the `notes`, `seller` and `footer` options. What a template or a hook adds is not
   * counted.
   */
  limits?: {
    /**
     * Characters of all texts of the invoice together: number, customer and address fields,
     * the lines' descriptions, tax labels and reasons, and `customerNotes`. Default 200,000.
     */
    characters?: number
    /** Characters of any one of those texts, and of each text of the `notes`, `seller` and `footer` options. Default 20,000. */
    charactersPerText?: number
    /** Lines (`items`). Default 1000. */
    lines?: number
    /**
     * Words of all texts of the invoice together. Default 40,000.
     *
     * A word is a piece the renderer places on its own: a run of letters and digits. A line
     * break counts as one, and so does every character that is neither a letter, a digit nor
     * white space: a punctuation mark, a symbol, a Chinese, Japanese or Korean character. A run
     * of more than 30 characters without a space (16 in a tax label, 24 in the invoice number)
     * counts once per character, because it is printed broken wherever its column ends. So
     * does a run of more than 30 spaces. A no-break space is not a space in this sense: words
     * joined by no-break spaces are one run, and when that run is too long it is broken at the
     * no-break spaces, each of which then counts as a word too.
     *
     * The layout time of one text grows with the square of its words, which is why characters
     * alone do not bound a render: 20,000 line breaks cost hundreds of times what 20,000
     * characters of prose cost.
     */
    words?: number
    /** Words of any one text, counted as for `words`. Default 4000; 20,000 characters of English are some 3,500. */
    wordsPerText?: number
  }
  /**
   * BCP 47 locale for amounts, numbers and dates. Default `en`. Checked when Payload starts.
   *
   * With the default font, digits are always printed as Latin digits (0 to 9), also for a
   * locale with digits of its own such as `ar-EG` or `fa-IR`: Roboto has no other digits. Set
   * `font` to a font of your own to get the locale's digits.
   */
  locale?: string
  /**
   * Text printed under the totals of an invoice that has no `customerNotes` of its own:
   * payment terms, a thank-you. The invoice's `notes` field holds internal notes and is not
   * printed; return it from here if yours are meant for the
   * customer.
   *
   * In the `overrides` of one `renderInvoicePdf` call it is the text for that render and is
   * printed in place of the invoice's `customerNotes`.
   */
  notes?: ((context: InvoicePdfContext) => null | Promise<null | string | undefined> | string | undefined) | string
  /** Default `A4`. */
  pageSize?: 'A4' | 'LETTER'
  /**
   * How many PDFs this server process renders at the same time, how many requests may wait,
   * and how many of those places one requester may take. A render is synchronous, so renders
   * that are started together do not run in parallel: they finish together, late, and hold
   * their memory together. The queue starts them one after the other and lets the process
   * serve its other requests in between.
   *
   * Set on the plugin only; in the `overrides` of one render it has no effect.
   */
  queue?: {
    /** Renders at the same time. Default 1. More than 1 gains nothing on one thread unless your hooks or template wait for something. */
    concurrent?: number
    /**
     * Places in the queue that the endpoint requests of one requester may hold at a time,
     * rendering or waiting. Default 2: one render and one waiting. A requester is a logged-in
     * user (or API key); all requests without a user count as one requester. A request over
     * this number is answered 503 with a `Retry-After` header, while other requesters are
     * still served. Requests of one requester for the same document are answered from one
     * render and take one place together.
     *
     * Raise it when one user fetches PDFs for many people, for example a storefront server
     * that calls the endpoint with one API key.
     */
    perRequester?: number
    /**
     * Requests to the endpoint that may wait for a render, besides the ones being rendered.
     * Default 20, which with the default `perRequester` serves ten requesters at once. A
     * request that finds them all taken is answered 503 with a `Retry-After` header.
     * `renderInvoicePdf` calls of your own code wait their turn without this limit.
     */
    waiting?: number
  }
  /**
   * Who issues the invoices. An object, or a function for details kept elsewhere (a Payload
   * global, a tenant document). Without it the invoice has no seller block.
   */
  seller?: ((context: InvoicePdfContext) => InvoiceSeller | Promise<InvoiceSeller>) | InvoiceSeller
  /**
   * Replaces the default template. Receives the invoice view and returns a pdfmake document
   * definition. `labels`, `colors`, `pageSize` and `footer` are passed along for the template
   * to use or ignore; the `beforeRender` hooks still run on the result.
   */
  template?: InvoicePdfTemplate
  /**
   * IANA time zone in which the invoice date, due date and paid date are printed. Default:
   * `invoiceNumbers.timeZone`, or `UTC`. Checked when Payload starts.
   */
  timeZone?: string
}
