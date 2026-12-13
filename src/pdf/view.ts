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

/**
 * The formatters for one invoice: its currency, the configured locale and time zone.
 *
 * With `latinDigits`, numbers and dates are written with the digits 0 to 9 whatever the locale
 * (`ar-EG` and `fa-IR` have digits of their own). The renderer asks for that when the document
 * is set in the default font, which has no other digits: every amount would print as a row of
 * empty boxes.
 */
export const createFormat = (currency: string, locale: string, timeZone: string, latinDigits: boolean): InvoicePdfFormat => {
  const digits = fractionDigits(currency)
  const numberingSystem = latinDigits ? { numberingSystem: 'latn' } : {}
  const money = new Intl.NumberFormat(locale, { ...numberingSystem, currency, style: 'currency' })
  const plain = new Intl.NumberFormat(locale, { ...numberingSystem, maximumFractionDigits: 4 })
  const date = new Intl.DateTimeFormat(locale, { ...numberingSystem, dateStyle: 'medium', timeZone })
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

/**
 * A value of the document or the configuration as text to print: the trimmed string, or `null`
 * for an empty one and for anything that is not a string. pdfmake takes objects in place of
 * text as instructions (an image, a link, a QR code, a table), so nothing but a string may
 * travel from stored data into the document definition.
 */
export const text = (value: unknown): null | string => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

/**
 * The seller as the template prints it: every field a string or left out. The `seller` option
 * can be a function of the host that builds the block from stored data, and the template puts
 * these values into the document as they are.
 */
export const sellerView = (seller: InvoiceSeller | undefined): InvoiceSeller => {
  const source: Partial<InvoiceSeller> = typeof seller === 'object' && seller !== null ? seller : {}
  const bank: NonNullable<InvoiceSeller['bank']> = typeof source.bank === 'object' && source.bank !== null ? source.bank : {}
  const optional = <T extends string>(fields: Partial<Record<T, unknown>>, names: T[]): Partial<Record<T, string>> =>
    Object.fromEntries(names.flatMap((name) => (text(fields[name]) === null ? [] : [[name, text(fields[name])]]))) as Partial<Record<T, string>>
  const bankFields = optional(bank, ['accountHolder', 'bic', 'iban', 'name'])
  return {
    ...optional(source, ['email', 'logo', 'phone', 'registrationNumber', 'taxId', 'website']),
    ...(Array.isArray(source.address) ? { address: source.address.filter((line): line is string => text(line) !== null) } : {}),
    ...(Object.keys(bankFields).length > 0 ? { bank: bankFields } : {}),
    name: text(source.name) ?? '',
  }
}

interface BuildViewArgs {
  format: InvoicePdfFormat
  invoice: Invoice
  notes: null | string
  seller: InvoiceSeller
}

/** Reduces a stored invoice to what a template prints. See {@link InvoicePdfView}. */
export const buildInvoiceView = ({ format, invoice, notes, seller }: BuildViewArgs): InvoicePdfView => {
  const address = typeof invoice.billingAddress === 'object' && invoice.billingAddress !== null ? invoice.billingAddress : {}
  const customerInfo = typeof invoice.customerInfo === 'object' && invoice.customerInfo !== null ? invoice.customerInfo : {}
  const lines = Array.isArray(invoice.items) ? invoice.items : []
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
      company: text(customerInfo.company),
      email: text(customerInfo.email),
      name: text(customerInfo.name),
      phone: text(customerInfo.phone),
      taxId: text(customerInfo.taxId),
    },
    discountAmount: invoice.discountAmount ?? 0,
    dueDate: toDate(invoice.dueDate),
    invoice,
    issueDate: toDate(invoice.issuedAt) ?? toDate(invoice.createdAt),
    lines: lines.map((item) => ({
      // Always a string: an object here would be taken by pdfmake as a node of the document.
      description: typeof item.description === 'string' ? item.description : '',
      quantity: item.quantity,
      taxLabel: typeof item.taxRate === 'number' ? rateLabel(item.taxLabel, item.taxRate) : null,
      taxRate: typeof item.taxRate === 'number' ? item.taxRate : null,
      totalAmount: item.totalAmount ?? item.quantity * item.unitAmount,
      unitAmount: item.unitAmount,
    })),
    notes,
    number: typeof invoice.number === 'string' ? invoice.number : '',
    paidAt: toDate(invoice.paidAt),
    pricesIncludeTax: invoice.pricesIncludeTax === true,
    seller,
    status: invoice.status,
    subtotal: invoice.subtotal ?? 0,
    taxAmount: invoice.taxAmount ?? 0,
    taxBreakdown,
    // An invoice whose tax total was set by the host has no breakdown, but its lines still
    // carry the reason of their category, and the sentence is what such an invoice has to say.
    taxReasons: [
      ...new Set(
        taxBreakdown.length > 0
          ? taxBreakdown.flatMap((row) => (row.reason ? [row.reason] : []))
          : lines.flatMap((item) => (text(item.taxReason) === null ? [] : [text(item.taxReason) as string])),
      ),
    ],
  }
}
