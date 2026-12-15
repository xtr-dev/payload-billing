import type { Content, ContentColumns, ContentStack, ContentTable, ContentText, CustomTableLayout, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces'

import type { InvoicePdfSections, InvoicePdfTemplateArgs } from './types'

import { breakable, LONGEST_UNBROKEN, LONGEST_UNBROKEN_TIGHT } from './text'

/** The page margins in points: left, top, right, bottom. The bottom one leaves room for a footer of up to three lines. */
const PAGE_MARGINS: [number, number, number, number] = [40, 40, 40, 60]

/** The font size of the footer, and the height of one of its lines, in points. */
const FOOTER_FONT_SIZE = 8
const FOOTER_LINE_HEIGHT = 12

/** The width in points between the left and right margins of the narrower of the two page sizes, A4. */
const INNER_WIDTH = 515

/**
 * A text of up to this many characters in a cell that sizes its column (a date, a status, a
 * short tax label, an invoice number) is kept on one line, so that the column is as wide as the
 * text. A longer one is wrapped, or the column would take the room of the others.
 */
const LONGEST_ON_ONE_LINE = 24

/**
 * The widths in points of the two columns that are sized to their content while it is short and
 * get a set width once it is long enough to be wrapped: the values next to "Invoice number",
 * and the tax labels of the lines. Sized to its content, a column with one long text would take
 * nearly all the room and squeeze the customer's address or the descriptions next to it into a
 * few characters per line.
 */
const WRAPPED_DETAILS_WIDTH = 150
const WRAPPED_TAX_LABEL_WIDTH = 80
/** The same two widths in the compact layout, where the room is needed for the figures. */
const COMPACT_DETAILS_WIDTH = 110
const COMPACT_TAX_LABEL_WIDTH = 60

/** The room in points between two blocks that stand side by side: title and seller, customer and invoice details. */
const BLOCK_GAP = 16

/**
 * How many lines a footer text takes, estimated: each of its own lines at least one, and one
 * more for every stretch of characters that fills the footer's width at 0.6 of the font size
 * per character, which is more than the average letter of body text takes.
 */
export const footerLines = (footer: null | string): number =>
  (footer ?? '')
    .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
    .reduce((lines, line) => lines + Math.max(1, Math.ceil((line.length * FOOTER_FONT_SIZE * 0.6) / (INNER_WIDTH - 60))), 0)

/**
 * The bottom margin for a footer text: the usual one, or more when the text needs more than
 * three lines, so that a long footer is printed whole instead of running off the page's edge.
 */
const bottomMarginFor = (footer: null | string): number =>
  Math.max(PAGE_MARGINS[3], 24 + footerLines(footer) * FOOTER_LINE_HEIGHT + 12)

/**
 * The most lines a footer may take: as many as leave half of the shorter page size, Letter
 * (792 points high), to the invoice. The bottom margin grows with the footer, and a footer
 * that leaves no room for content makes the renderer give up with an error of its own.
 */
export const MOST_FOOTER_LINES = Math.floor((792 / 2 - 24 - 12) / FOOTER_LINE_HEIGHT)

/**
 * The default invoice template: a pdfmake document definition for one invoice, and its named
 * parts for hooks to change.
 *
 * Top to bottom: the title opposite the seller; the customer opposite the invoice's number and
 * dates; the lines; the totals with a row per tax rate; then the reasons for a zero rate, the
 * notes and the bank details. The lines table repeats its header on every page and keeps a
 * row on one page; the totals stay together on one page. pdfmake gives up on either when the
 * row or the totals are taller than a page, and then splits them. Every page has the footer
 * text and "Page 1 of 2".
 *
 * No text can widen its column past the page. Amounts, quantities and dates are printed on one
 * line and size their columns; every other text is wrapped, and a run of characters without a
 * space that is longer than `LONGEST_UNBROKEN` allows (a URL, a key, a very long number) may be
 * broken after any character, see `breakable`. Without that, the renderer makes a column as
 * wide as its longest word and pushes the columns to its right off the paper.
 *
 * The function only builds plain objects and imports nothing of pdfmake at run time, so a
 * template of your own can call it and change the result.
 */
/**
 * Gives the remarks under the totals their space above, when there are any. Called after the
 * `beforeRender` hooks, which may add the only remark.
 *
 * The space is not part of the template itself because a margin that does not fit at the foot
 * of a page starts a new one, also around a block that is empty. An invoice without notes, tax
 * reasons or bank details whose totals ended near the bottom margin then got a last page with
 * nothing on it but its page number. A margin that a hook set is kept.
 */
export const separateRemarks = (remarks: ContentStack | undefined): void => {
  if (remarks && remarks.stack.length > 0 && remarks.margin === undefined) {
    remarks.margin = [0, 24, 0, 0]
  }
}

export const defaultInvoicePdfTemplate = ({
  format,
  labels,
  options,
  view,
}: InvoicePdfTemplateArgs): { definition: TDocumentDefinitions; sections: InvoicePdfSections } => {
  const { colors } = options
  const { seller } = view
  /**
   * The compact layout is the second attempt at an invoice whose columns did not fit next to
   * each other: runs of more than a few characters may be broken, and the texts that are
   * otherwise kept on one line (number, status, tax labels and their labels) are wrapped.
   * What stays on one line are the figures, the dates and the headings of the lines table.
   */
  const compact = options.compact === true
  const longestUnbroken = compact ? LONGEST_UNBROKEN_TIGHT : LONGEST_UNBROKEN
  /** Whether a text in a cell that sizes its column is too long to be kept on one line. */
  const isLong = (text: string): boolean => text.length > (compact ? longestUnbroken.text : LONGEST_ON_ONE_LINE)
  /**
   * A running text: wrapped between words, and inside a run without a space that is longer than
   * `longest` characters. A text without such a run stays the plain string it was.
   */
  const prose = (text: string, longest: number = longestUnbroken.text): Content => {
    const pieces = breakable(text, longest)
    return typeof pieces === 'string' ? pieces : { text: pieces }
  }
  /** The same with a style. */
  const styled = (text: string, style: Record<string, unknown>, longest: number = longestUnbroken.text): Content => ({ ...style, text: breakable(text, longest) })
  /** A label of the template, in the muted colour. Labels stand in narrow cells, so a long word in one is broken early. */
  const muted = (text: string): Content => styled(text, { color: colors.muted }, longestUnbroken.taxLabel)
  // Amounts, quantities and dates are never broken over two lines: a column sized to its
  // content would otherwise be squeezed by the description next to it.
  const right = (text: string, extra: Record<string, unknown> = {}): TableCell => ({ alignment: 'right', noWrap: true, text, ...extra })
  /**
   * A right-aligned text that is not a figure: an invoice number, a status, a tax label. On one
   * line while it is short, like a figure; wrapped when it is longer, with runs of more than
   * `longest` characters broken, so that it cannot push its neighbours off the page.
   */
  const rightText = (text: string, longest: number, extra: Record<string, unknown> = {}): TableCell =>
    isLong(text) ? { alignment: 'right', text: breakable(text, longest), ...extra } : right(text, extra)
  /** A label in a cell that sizes its column: on one line while it is short, so that a long value next to it does not squeeze it. */
  const mutedLabel = (text: string): TableCell =>
    isLong(text) ? (muted(text) as TableCell) : { color: colors.muted, noWrap: true, text }
  /** A "label value" line; the label is muted so the value stands out. */
  const pair = (label: string, value: string): Content => {
    const pieces = breakable(value, longestUnbroken.text)
    return { text: [{ color: colors.muted, text: `${label} ` }, ...(typeof pieces === 'string' ? [pieces] : pieces)] }
  }

  const sellerLines: Content[] = [
    ...(seller.logo ? [{ alignment: 'right' as const, fit: [140, 60] as [number, number], image: seller.logo, margin: [0, 0, 0, 8] as [number, number, number, number] }] : []),
    ...(seller.name ? [styled(seller.name, { bold: true })] : []),
    ...(seller.address ?? []).map((line) => prose(line)),
    ...(seller.email ? [prose(seller.email)] : []),
    ...(seller.phone ? [prose(seller.phone)] : []),
    ...(seller.website ? [prose(seller.website)] : []),
    ...(seller.registrationNumber ? [pair(labels.registrationNumber, seller.registrationNumber)] : []),
    ...(seller.taxId ? [pair(labels.sellerTaxId, seller.taxId)] : []),
  ]

  const header: ContentColumns = {
    columns: [
      // The title is set large, so a long word in it is broken sooner than one in body text.
      { color: colors.accent, bold: true, fontSize: 22, text: breakable(labels.invoice, longestUnbroken.taxLabel), width: '*' },
      { alignment: 'right', stack: sellerLines, width: 'auto' },
    ],
    // Room between the two blocks for when a long text makes one reach the other.
    columnGap: BLOCK_GAP,
    margin: [0, 0, 0, 24],
  }

  const { customer } = view
  // "Paid on" is for a paid invoice only. A void or uncollectible invoice can have a `paidAt`
  // too (the collection keeps it when a paid invoice is closed), and must print its status.
  const status: unknown =
    view.status === 'paid' && view.paidAt ? format.label(labels.paidOn, { date: format.date(view.paidAt) }) : labels.statuses[view.status]
  const statusText = typeof status === 'string' ? status : ''
  const details: ContentColumns = {
    columns: [
      {
        stack: [
          muted(labels.billTo),
          ...(customer.company ? [styled(customer.company, { bold: true })] : []),
          ...(customer.name ? [customer.company ? prose(customer.name) : styled(customer.name, { bold: true })] : []),
          ...customer.address.map((line) => prose(line)),
          ...(customer.email ? [prose(customer.email)] : []),
          ...(customer.taxId ? [pair(labels.customerTaxId, customer.taxId)] : []),
        ],
        width: '*',
      },
      {
        layout: 'noBorders',
        table: {
          body: [
            // A number of ordinary length stays on one line; a longer one is broken, after any character
            // when it has no spaces, and is still printed whole.
            [mutedLabel(labels.number), rightText(view.number, longestUnbroken.number, { bold: true })],
            [mutedLabel(labels.issueDate), right(format.date(view.issueDate))],
            ...(view.dueDate ? [[mutedLabel(labels.dueDate), right(format.date(view.dueDate))]] : []),
            // Left out for a status without a label: one a reader may not see, or one that is not a status.
            ...(typeof status === 'string' ? [[mutedLabel(labels.status), rightText(status, longestUnbroken.taxLabel)]] : []),
          ],
          widths: ['auto', isLong(view.number) || isLong(statusText) ? (compact ? COMPACT_DETAILS_WIDTH : WRAPPED_DETAILS_WIDTH) : 'auto'],
        },
        width: 'auto',
      },
    ],
    columnGap: BLOCK_GAP,
    margin: [0, 0, 0, 24],
  }

  // The tax column only appears on an invoice whose lines say something about tax.
  const showTaxColumn = view.lines.some((line) => line.taxLabel !== null)
  const head = (text: string, alignRight = false): TableCell => ({
    alignment: alignRight ? 'right' : 'left',
    bold: true,
    color: colors.muted,
    fontSize: 8,
    noWrap: true,
    text,
  })
  /** Thin rules between rows and a stronger one under the header; no vertical lines. */
  const linesLayout: CustomTableLayout = {
    hLineColor: (index) => (index === 1 ? colors.accent : colors.line),
    hLineWidth: (index) => (index === 0 ? 0 : index === 1 ? 1 : 0.5),
    paddingBottom: () => 6,
    paddingLeft: (index) => (index === 0 ? 0 : 6),
    paddingRight: (index, node) => (index === (node.table.widths?.length ?? 0) - 1 ? 0 : 6),
    paddingTop: () => 6,
    vLineWidth: () => 0,
  }
  const lines: ContentTable = {
    layout: linesLayout,
    table: {
      body: [
        [
          head(labels.description),
          head(labels.quantity, true),
          head(labels.unitPrice, true),
          ...(showTaxColumn ? [head(labels.tax, true)] : []),
          head(labels.lineTotal, true),
        ],
        ...view.lines.map((line) => [
          prose(line.description),
          right(format.number(line.quantity)),
          right(format.money(line.unitAmount)),
          ...(showTaxColumn ? [rightText(line.taxLabel ?? '', longestUnbroken.taxLabel)] : []),
          right(format.money(line.totalAmount)),
        ]),
      ],
      // A row is not split over two pages unless it is taller than one, and the header row is repeated on each.
      dontBreakRows: true,
      headerRows: 1,
      widths: [
        '*',
        'auto',
        'auto',
        ...(showTaxColumn ? [view.lines.some((line) => isLong(line.taxLabel ?? '')) ? (compact ? COMPACT_TAX_LABEL_WIDTH : WRAPPED_TAX_LABEL_WIDTH) : 'auto'] : []),
        'auto',
      ],
    },
  }

  const taxRows = view.taxBreakdown.map((row): TableCell[] => [
    muted(format.label(view.pricesIncludeTax ? labels.includesTax : labels.taxOn, { label: row.label, net: format.money(row.netAmount) })),
    right(format.money(row.taxAmount), view.pricesIncludeTax ? { color: colors.muted } : {}),
  ])
  // An invoice without a breakdown shows its tax as one figure, when it has any.
  const singleTaxRow: TableCell[][] =
    view.taxBreakdown.length === 0 && view.taxAmount !== 0 ? [[muted(labels.tax), right(format.money(view.taxAmount))]] : []
  const totalRow: TableCell[] = [
    styled(labels.total, { bold: true, color: colors.accent, fontSize: 11 }, longestUnbroken.taxLabel),
    right(format.money(view.amount), { bold: true, color: colors.accent, fontSize: 11 }),
  ]
  const totals: ContentTable = {
    layout: 'noBorders',
    margin: [0, 12, 0, 0],
    table: {
      body: [
        // With prices that include tax the subtotal is a sum of such prices, and its label says so.
        [muted(view.pricesIncludeTax ? labels.subtotalIncludingTax : labels.subtotal), right(format.money(view.subtotal))],
        ...(view.discountAmount > 0 ? [[muted(labels.discount), right(format.money(-view.discountAmount))]] : []),
        // Tax on top of the prices comes before the total; tax inside the prices is stated after it.
        ...(view.pricesIncludeTax ? [totalRow, ...taxRows, ...singleTaxRow] : [...taxRows, ...singleTaxRow, totalRow]),
      ],
      widths: ['*', 'auto'],
    },
    // The totals are not left behind on a page of their own half, nor split while they fit on one page.
    unbreakable: true,
  }

  const bank = seller.bank
  const bankLines: Content[] = bank
    ? [
        ...(bank.iban ? [pair(labels.iban, bank.iban)] : []),
        ...(bank.bic ? [pair(labels.bic, bank.bic)] : []),
        ...(bank.name ? [pair(labels.bankName, bank.name)] : []),
        ...(bank.accountHolder ? [pair(labels.bankAccountHolder, bank.accountHolder)] : []),
      ]
    : []
  const paragraph = (content: Content): Content => ({ margin: [0, 0, 0, 10], stack: [content] })
  // Without a margin of its own: the space above the remarks is added by `separateRemarks`
  // once it is known whether there are any.
  const remarks: ContentStack = {
    stack: [
      ...view.taxReasons.map((reason) => paragraph(prose(reason))),
      ...(view.notes ? [paragraph(prose(view.notes))] : []),
      ...(bankLines.length > 0 ? [paragraph({ stack: bankLines })] : []),
    ],
  }

  const definition: TDocumentDefinitions = {
    content: [
      header,
      details,
      lines,
      // The totals take the right-hand 45% of the page, under the amounts column.
      { columns: [{ text: '', width: '*' }, { ...totals, width: '45%' }] },
      remarks,
    ],
    defaultStyle: { color: colors.text, font: options.font, fontSize: 9, lineHeight: 1.25 },
    footer: (currentPage, pageCount) => ({
      color: colors.muted,
      columns: [
        { text: breakable(options.footer ?? '', longestUnbroken.text), width: '*' },
        { ...(rightText(format.label(labels.page, { page: currentPage, pages: pageCount }), longestUnbroken.taxLabel) as ContentText), width: 'auto' },
      ],
      columnGap: BLOCK_GAP,
      fontSize: FOOTER_FONT_SIZE,
      margin: [PAGE_MARGINS[0], 24, PAGE_MARGINS[2], 0],
    }),
    info: { title: `${labels.invoice} ${view.number}` },
    pageMargins: [PAGE_MARGINS[0], PAGE_MARGINS[1], PAGE_MARGINS[2], bottomMarginFor(options.footer)],
    pageSize: options.pageSize,
  }

  // The totals table is wrapped in columns above; the wrapper holds a copy with a width, so
  // the section handed to hooks has to be that copy for their changes to reach the page.
  const totalsInPage = ((definition.content as Content[])[3] as ContentColumns).columns[1] as ContentTable
  return { definition, sections: { details, header, lines, remarks, totals: totalsInPage } }
}
