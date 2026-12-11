import type { Invoice } from '../plugin/types/invoices'
import type { Payment } from '../plugin/types/payments'

/** The fields of a payment that decide whether it settles an invoice. */
type SettlingPayment = Pick<Payment, 'amount' | 'currency' | 'id'>

/**
 * The fields of an invoice a payment is measured against. Currency is optional here, although
 * the collection requires it, because the document comes from the database and may have been
 * written by an older version or by a host that changed the collection.
 */
type SettledInvoice = { currency?: null | string } & Pick<Invoice, 'amount' | 'id'>

/** A currency code as it is compared: surrounding spaces and letter case carry no meaning. */
const normalizeCurrency = (currency: null | string | undefined): string =>
  typeof currency === 'string' ? currency.trim().toUpperCase() : ''

/** An amount the comparison can use: a real number, not a missing or unparsable value. */
const isAmount = (amount: unknown): amount is number => typeof amount === 'number' && Number.isFinite(amount)

/**
 * Decides whether a succeeded payment settles the invoice it is linked to. Returns null when
 * it does, and otherwise the sentence to log, which names both documents with their amounts
 * and currencies so the mismatch can be traced from the log alone.
 *
 * A payment settles an invoice when it is in the invoice's currency and its amount is at least
 * the invoice's `amount`. Every place that marks an invoice paid because of a payment asks this
 * function, so the rule cannot differ between the collection hook and the provider webhooks.
 *
 * - The plugin never derives a payment's amount from its invoice: the host creates both and
 *   links them. Without this check a checkout bug, or a payment linked to the wrong invoice,
 *   closed an invoice of 100 EUR with a payment of 1 cent in USD.
 * - `invoice.amount` is the invoice's total (subtotal − discount + tax), the figure a host is
 *   told to charge. Comparing with the subtotal would let a payment that leaves the tax unpaid
 *   close the invoice.
 * - `payment.amount` is what the payment was created for. Refunds are not subtracted: they are
 *   separate documents and change the payment's status, not its amount, so a payment that is
 *   refunded later still counts for what was collected.
 * - A payment for more than the invoice settles it. An invoice links one payment and there are
 *   no partial payments, so a payment for less never does, however many of them succeed.
 * - Currency codes are compared without regard to case. Both collections upper-case the code
 *   when a document is created but store an updated code as given, so `eur` and `EUR` can meet.
 * - An amount or currency that is missing on either side counts as a mismatch: an invoice
 *   cannot be shown to be covered by a comparison with a value that is not there.
 */
export function invoiceSettlementMismatch(payment: SettlingPayment, invoice: SettledInvoice): null | string {
  const paymentCurrency = normalizeCurrency(payment.currency)
  const invoiceCurrency = normalizeCurrency(invoice.currency)

  const covered =
    isAmount(payment.amount) &&
    isAmount(invoice.amount) &&
    paymentCurrency !== '' &&
    paymentCurrency === invoiceCurrency &&
    payment.amount >= invoice.amount

  if (covered) {return null}

  // The stored values, not the normalized ones, so the log shows what is in the database
  const describe = (amount: unknown, currency: null | string | undefined) =>
    `${isAmount(amount) ? amount : 'no amount'} ${currency || 'no currency'}`

  return (
    `Payment ${payment.id} (${describe(payment.amount, payment.currency)}) succeeded, but does not cover its invoice ` +
    `${invoice.id} (${describe(invoice.amount, invoice.currency)}); the invoice was not marked paid`
  )
}
