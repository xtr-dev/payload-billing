import type { InvoicePdfConfig, InvoicePdfLabels } from './types'

/** The English texts of the default invoice template. */
export const DEFAULT_INVOICE_PDF_LABELS: InvoicePdfLabels = {
  bankAccountHolder: 'Account holder',
  bankName: 'Bank',
  bic: 'BIC',
  billTo: 'Bill to',
  customerTaxId: 'Tax ID',
  description: 'Description',
  discount: 'Discount',
  dueDate: 'Due date',
  iban: 'IBAN',
  includesTax: 'Includes {label} on {net}',
  invoice: 'Invoice',
  issueDate: 'Invoice date',
  lineTotal: 'Amount',
  number: 'Invoice number',
  page: 'Page {page} of {pages}',
  paidOn: 'Paid on {date}',
  quantity: 'Qty',
  registrationNumber: 'Registration no.',
  sellerTaxId: 'Tax ID',
  status: 'Status',
  statuses: {
    draft: 'Draft',
    open: 'Open',
    paid: 'Paid',
    uncollectible: 'Uncollectible',
    void: 'Void',
  },
  subtotal: 'Subtotal',
  subtotalIncludingTax: 'Subtotal incl. tax',
  tax: 'Tax',
  taxOn: '{label} on {net}',
  total: 'Total',
  unitPrice: 'Unit price',
}

/** The default labels with the host's overrides laid over them. */
export const resolveLabels = (overrides: InvoicePdfConfig['labels']): InvoicePdfLabels => ({
  ...DEFAULT_INVOICE_PDF_LABELS,
  ...overrides,
  statuses: { ...DEFAULT_INVOICE_PDF_LABELS.statuses, ...overrides?.statuses },
})
