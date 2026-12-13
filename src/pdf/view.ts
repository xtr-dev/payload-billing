import type { Invoice } from '../plugin/types/index'
import type { InvoicePdfFormat, InvoicePdfTaxRow, InvoicePdfView, InvoiceSeller } from './types'

/**
 * How many decimals the currency's amounts have: 2 for EUR, 0 for JPY, 3 for KWD. The plugin
 * stores amounts in the smallest unit, so this is where the decimal separator goes. Asked of
 * `Intl`, which carries the ISO 4217 table.
 */
const fractionDigits = (currency: string): number =>
  new Intl.NumberFormat('en', { currency, style: 'currency' }).resolvedOptions().maximumFractionDigits ?? 2

/**
 * An amount in the smallest unit as a decimal in text: 123456 with two decimals is `1234.56`.
 * It is put together from the digits, never divided, so no amount picks up a floating point
 * error on its way to the page.
 */
const toDecimalText = (amount: number, digits: number): string => {
  const negative = amount < 0
  const text = BigInt(Math.round(Math.abs(amount))).toString().padStart(digits + 1, '0')
  const whole = text.slice(0, text.length - digits)
  return `${negative ? '-' : ''}${whole}${digits > 0 ? `.${text.slice(-digits)}` : ''}`
}

/**
 * Replaces the narrow no-break space (U+202F) with the ordinary no-break space (U+00A0).
 * `Intl` groups digits with the narrow one in some locales (French, for one), and the font the
 * template uses by default has no glyph for it: it would print as an empty box.
 */
const printable = (text: string): string => text.split('\u202F').join('\u00A0')

/** The formatters for one invoice: its currency, the configured locale and time zone. */
export const createFormat = (currency: string, locale: string, timeZone: string): InvoicePdfFormat => {
  const digits = fractionDigits(currency)
  const money = new Intl.NumberFormat(locale, { currency, style: 'currency' })
  const plain = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 })
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone })
  return {
    date: (value) => (value ? printable(date.format(value)) : ''),
    label: (template, values) =>
      template.replace(/\{(\w+)\}/g, (placeholder, key: string) =>
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : placeholder,
      ),
    // A decimal in text is formatted digit for digit; a number would be rounded to a double first.
    money: (amount) => printable(money.format(toDecimalText(amount, digits) as unknown as number)),
    number: (value) => printable(plain.format(value)),
  }
}

const toDate = (value: null | string | undefined): Date | null => {
  if (!value) {
    return null
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const text = (value: null | string | undefined): null | string => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

interface BuildViewArgs {
  format: InvoicePdfFormat
  invoice: Invoice
  notes: null | string
  seller: InvoiceSeller
}

/** Reduces a stored invoice to what a template prints. See {@link InvoicePdfView}. */
export const buildInvoiceView = ({ format, invoice, notes, seller }: BuildViewArgs): InvoicePdfView => {
  const address = invoice.billingAddress ?? {}
  const rateLabel = (label: null | string | undefined, rate: number) => text(label) ?? `${format.number(rate)}%`

  const taxBreakdown: InvoicePdfTaxRow[] = (invoice.taxBreakdown ?? []).map((row) => ({
    label: rateLabel(row.label, row.rate),
    netAmount: row.netAmount,
    rate: row.rate,
    reason: text(row.reason),
    taxAmount: row.taxAmount,
    taxCategory: text(row.taxCategory),
  }))

  return {
    amount: invoice.amount ?? 0,
    currency: invoice.currency,
    customer: {
      address: [
        text(address.line1),
        text(address.line2),
        [text(address.postalCode), text(address.city)].filter(Boolean).join(' ') || null,
        text(address.state),
        text(address.country),
      ].filter((line): line is string => line !== null),
      company: text(invoice.customerInfo?.company),
      email: text(invoice.customerInfo?.email),
      name: text(invoice.customerInfo?.name),
      phone: text(invoice.customerInfo?.phone),
      taxId: text(invoice.customerInfo?.taxId),
    },
    discountAmount: invoice.discountAmount ?? 0,
    dueDate: toDate(invoice.dueDate),
    invoice,
    issueDate: toDate(invoice.issuedAt) ?? toDate(invoice.createdAt),
    lines: (invoice.items ?? []).map((item) => ({
      description: item.description,
      quantity: item.quantity,
      taxLabel: typeof item.taxRate === 'number' ? rateLabel(item.taxLabel, item.taxRate) : null,
      taxRate: typeof item.taxRate === 'number' ? item.taxRate : null,
      totalAmount: item.totalAmount ?? item.quantity * item.unitAmount,
      unitAmount: item.unitAmount,
    })),
    notes,
    number: invoice.number,
    paidAt: toDate(invoice.paidAt),
    pricesIncludeTax: invoice.pricesIncludeTax === true,
    seller,
    status: invoice.status,
    subtotal: invoice.subtotal ?? 0,
    taxAmount: invoice.taxAmount ?? 0,
    taxBreakdown,
    taxReasons: [...new Set(taxBreakdown.flatMap((row) => (row.reason ? [row.reason] : [])))],
  }
}
