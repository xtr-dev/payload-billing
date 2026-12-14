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
 *
 * Dates are then also written in the Gregorian calendar. Some locales count years in a calendar
 * of their own (`fa-IR` writes 2026 as 1405, `th-TH` as 2569), and with Latin digits such a
 * year reads as a mistake next to an invoice number that holds 2026. A host that sets a font
 * of its own gets the locale's calendar with the locale's digits, and can still ask for the
 * Gregorian one in the locale tag (`fa-IR-u-ca-gregory`).
 *
 * `canPrint` says whether the document's font has a glyph for every character of a text. Two
 * things are written another way when it says no, because a character without a glyph would be
 * replaced by a placeholder and the date or the currency would be lost:
 *
 * - a date whose month name the font cannot print is written in numbers, in the locale's
 *   order: `2026/12/14` for `fa-IR` and `ja-JP` with the default font, which has Latin, Greek
 *   and Cyrillic letters only;
 * - an amount whose currency symbol the font cannot print is written with the currency's
 *   code: `THB 1,234.56` where the locale would write the baht sign.
 */
export const createFormat = (
  currency: string,
  locale: string,
  timeZone: string,
  latinDigits: boolean,
  canPrint: (text: string) => boolean = () => true,
): InvoicePdfFormat => {
  const digits = fractionDigits(currency)
  const numberingSystem = latinDigits ? { numberingSystem: 'latn' } : {}
  const money = new Intl.NumberFormat(locale, { ...numberingSystem, currency, style: 'currency' })
  const moneyWithCode = new Intl.NumberFormat(locale, { ...numberingSystem, currency, currencyDisplay: 'code', style: 'currency' })
  const plain = new Intl.NumberFormat(locale, { ...numberingSystem, maximumFractionDigits: 4 })
  const calendar = latinDigits ? { calendar: 'gregory' } : {}
  const date = new Intl.DateTimeFormat(locale, { ...numberingSystem, ...calendar, dateStyle: 'medium', timeZone })
  const numericDate = new Intl.DateTimeFormat(locale, { ...numberingSystem, ...calendar, day: '2-digit', month: '2-digit', timeZone, year: 'numeric' })
  const formatDate = (value: Date): string => {
    const text = printable(date.format(value))
    // The marks that set the direction of the text (U+200E, U+200F, U+061C) have no glyph either.
    return canPrint(text) ? text : numericDate.format(value).replace(/\p{Cf}/gu, '')
  }
  return {
    date: (value) => (value ? formatDate(value) : ''),
    label: (template, values) =>
      template.replace(/\{(\w+)\}/g, (placeholder, key: string) =>
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : placeholder,
      ),
    money: (amount) => {
      // A decimal in text is formatted digit for digit; a number would be rounded to a double first.
      const decimal = toDecimalText(amount, digits) as unknown as number
      const text = printable(money.format(decimal))
      return canPrint(text) ? text : printable(moneyWithCode.format(decimal))
    },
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
    // `null` is an invoice without a tax figure, as versions up to 0.16.0 could store one: no tax row is printed.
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

/**
 * The view with every text passed through `print`, which replaces the characters the document's
 * font cannot print (see `printableText`). Applied to the view, and not inside the template,
 * so that a template of the host gets the same texts. `view.invoice`, the stored document, is
 * left as it is: it is there to be read, not printed. The seller's logo is an image, not text.
 */
export const printableView = (view: InvoicePdfView, print: (value: string) => string): InvoicePdfView => {
  const optional = (value: null | string): null | string => (value === null ? null : print(value))
  const { bank, logo, ...sellerTexts } = view.seller
  const texts = <T extends Record<string, string | string[] | undefined>>(fields: T): T =>
    Object.fromEntries(
      Object.entries(fields).map(([name, value]) => [name, Array.isArray(value) ? value.map(print) : typeof value === 'string' ? print(value) : value]),
    ) as T
  return {
    ...view,
    customer: {
      address: view.customer.address.map(print),
      company: optional(view.customer.company),
      email: optional(view.customer.email),
      name: optional(view.customer.name),
      phone: optional(view.customer.phone),
      taxId: optional(view.customer.taxId),
    },
    lines: view.lines.map((line) => ({ ...line, description: print(line.description), taxLabel: optional(line.taxLabel) })),
    notes: optional(view.notes),
    number: print(view.number),
    seller: { ...texts(sellerTexts), ...(bank ? { bank: texts(bank) } : {}), ...(logo ? { logo } : {}) },
    taxBreakdown: view.taxBreakdown.map((row) => ({ ...row, label: print(row.label), reason: optional(row.reason) })),
    taxReasons: view.taxReasons.map(print),
  }
}
