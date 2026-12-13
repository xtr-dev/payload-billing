import type { Content, ContentColumns, ContentStack, ContentTable, CustomTableLayout, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces'

import type { InvoicePdfSections, InvoicePdfTemplateArgs } from './types'

/** The page margins in points: left, top, right, bottom. The bottom one leaves room for the footer. */
const PAGE_MARGINS: [number, number, number, number] = [40, 40, 40, 60]

/**
 * The default invoice template: a pdfmake document definition for one invoice, and its named
 * parts for hooks to change.
 *
 * Top to bottom: the title opposite the seller; the customer opposite the invoice's number and
 * dates; the lines; the totals with a row per tax rate; then the reasons for a zero rate, the
 * notes and the bank details. The lines table repeats its header on every page and never
 * splits a row; the totals stay together on one page. Every page has the footer text and
 * "Page 1 of 2".
 *
 * The function only builds plain objects and imports nothing of pdfmake at run time, so a
 * template of your own can call it and change the result.
 */
export const defaultInvoicePdfTemplate = ({
  format,
  labels,
  options,
  view,
}: InvoicePdfTemplateArgs): { definition: TDocumentDefinitions; sections: InvoicePdfSections } => {
  const { colors } = options
  const { seller } = view
  const muted = (text: string): Content => ({ color: colors.muted, text })
  // Amounts, dates and rates are never broken over two lines: a column sized to its content
  // would otherwise be squeezed by the description next to it.
  const right = (text: string, extra: Record<string, unknown> = {}): TableCell => ({ alignment: 'right', noWrap: true, text, ...extra })
  /** A "label value" line; the label is muted so the value stands out. */
  const pair = (label: string, value: string): Content => ({ text: [{ color: colors.muted, text: `${label} ` }, value] })

  const sellerLines: Content[] = [
    ...(seller.logo ? [{ alignment: 'right' as const, fit: [140, 60] as [number, number], image: seller.logo, margin: [0, 0, 0, 8] as [number, number, number, number] }] : []),
    ...(seller.name ? [{ bold: true, text: seller.name }] : []),
    ...(seller.address ?? []),
    ...(seller.email ? [seller.email] : []),
    ...(seller.phone ? [seller.phone] : []),
    ...(seller.website ? [seller.website] : []),
    ...(seller.registrationNumber ? [pair(labels.registrationNumber, seller.registrationNumber)] : []),
    ...(seller.taxId ? [pair(labels.sellerTaxId, seller.taxId)] : []),
  ]

  const header: ContentColumns = {
    columns: [
      { color: colors.accent, bold: true, fontSize: 22, text: labels.invoice, width: '*' },
      { alignment: 'right', stack: sellerLines, width: 'auto' },
    ],
    margin: [0, 0, 0, 24],
  }

  const { customer } = view
  // "Paid on" is for a paid invoice only. A void or uncollectible invoice can have a `paidAt`
  // too (the collection keeps it when a paid invoice is closed), and must print its status.
  const status: unknown =
    view.status === 'paid' && view.paidAt ? format.label(labels.paidOn, { date: format.date(view.paidAt) }) : labels.statuses[view.status]
  const details: ContentColumns = {
    columns: [
      {
        stack: [
          muted(labels.billTo),
          ...(customer.company ? [{ bold: true, text: customer.company }] : []),
          ...(customer.name ? [customer.company ? customer.name : { bold: true, text: customer.name }] : []),
          ...customer.address,
          ...(customer.taxId ? [pair(labels.customerTaxId, customer.taxId)] : []),
        ],
        width: '*',
      },
      {
        layout: 'noBorders',
        table: {
          body: [
            [muted(labels.number), right(view.number, { bold: true })],
            [muted(labels.issueDate), right(format.date(view.issueDate))],
            ...(view.dueDate ? [[muted(labels.dueDate), right(format.date(view.dueDate))]] : []),
            // Left out for a status without a label: one a reader may not see, or one that is not a status.
            ...(typeof status === 'string' ? [[muted(labels.status), right(status)]] : []),
          ],
          widths: ['auto', 'auto'],
        },
        width: 'auto',
      },
    ],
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
          line.description,
          right(format.number(line.quantity)),
          right(format.money(line.unitAmount)),
          ...(showTaxColumn ? [right(line.taxLabel ?? '')] : []),
          right(format.money(line.totalAmount)),
        ]),
      ],
      // A row is never split over two pages, and the header row is repeated on each.
      dontBreakRows: true,
      headerRows: 1,
      widths: ['*', 'auto', 'auto', ...(showTaxColumn ? ['auto'] : []), 'auto'],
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
    { bold: true, color: colors.accent, fontSize: 11, text: labels.total },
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
    // The totals are not left behind on a page of their own half, nor split.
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
  const remarks: ContentStack = {
    margin: [0, 24, 0, 0],
    stack: [
      ...view.taxReasons.map((reason) => paragraph(reason)),
      ...(view.notes ? [paragraph(view.notes)] : []),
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
        { text: options.footer ?? '', width: '*' },
        { alignment: 'right', text: format.label(labels.page, { page: currentPage, pages: pageCount }), width: 'auto' },
      ],
      fontSize: 8,
      margin: [PAGE_MARGINS[0], 24, PAGE_MARGINS[2], 0],
    }),
    info: { title: `${labels.invoice} ${view.number}` },
    pageMargins: PAGE_MARGINS,
    pageSize: options.pageSize,
  }

  // The totals table is wrapped in columns above; the wrapper holds a copy with a width, so
  // the section handed to hooks has to be that copy for their changes to reach the page.
  const totalsInPage = ((definition.content as Content[])[3] as ContentColumns).columns[1] as ContentTable
  return { definition, sections: { details, header, lines, remarks, totals: totalsInPage } }
}
