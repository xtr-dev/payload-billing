import type { Invoice } from '../plugin/types/invoices'
import type { Payment } from '../plugin/types/payments'

import { retryTransient } from './transientError'

/** The fields of a payment that decide whether it settles an invoice. */
type SettlingPayment = Pick<Payment, 'amount' | 'currency' | 'id'>

/**
 * The fields of an invoice a payment is measured against. Currency is optional here, although
 * the collection requires it, because the document comes from the database and may have been
 * written by an older version or by a host that changed the collection.
 */
type SettledInvoice = { currency?: null | string } & Pick<Invoice, 'amount' | 'id'>

/** The fields that additionally decide what a covering payment changes on its invoice. */
type InvoiceToSettle = { paidAt?: null | string; payment?: Invoice['payment']; status?: Invoice['status'] | null } & SettledInvoice

/** Statuses a host gives an invoice to close it without payment. */
const CLOSED_STATUSES: Array<Invoice['status']> = ['void', 'uncollectible']

/** What a succeeded payment means for its invoice, see {@link settleInvoice}. */
export type InvoiceSettlement = {
  /** The fields to write to the invoice, or null when the invoice is left as it is. */
  data: { paidAt?: string; payment: Payment['id']; status?: 'paid' } | null
  /**
   * The id of the payment the invoice already records as the one that paid it, when this payment
   * is a second one that succeeded for the same invoice; null otherwise. The customer has then
   * paid twice, which is what the host's `onDuplicatePayment` callback is told about.
   */
  duplicateOf: null | Payment['id']
  /** The sentence to log as a warning, or null when nothing is out of the ordinary. */
  warning: null | string
}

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
 *
 * @internal Exported for dev/invoice-settlement.spec.ts; not part of the package's API.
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

/**
 * Decides what a payment that has succeeded changes on the invoice it is linked to. Every place
 * that updates an invoice because of a payment asks this function (the payments collection
 * hook, and the step the provider webhooks and the test provider take after a status write), so
 * the outcome does not depend on the route by which the success arrived.
 *
 * - A payment that does not cover the invoice changes nothing (see
 *   {@link invoiceSettlementMismatch}).
 * - An invoice that is `void` or `uncollectible` keeps its status. A host closed it on purpose,
 *   and a late payment (the customer still had the checkout open) is no reason to reopen it
 *   behind the host's back. The money did arrive though, so the invoice records it in `payment`
 *   and `paidAt`, with a warning. A closed invoice with a payment is what a host looks for to
 *   decide between refunding the payment and changing the status.
 * - Any other invoice becomes `paid` and points at the payment.
 * - An invoice records one payment. Once it records a payment that paid (it is `paid`, or closed
 *   with a `paidAt`), a second payment that succeeds for it is a double payment: the invoice is
 *   left as it is, the warning names both payments, and `duplicateOf` holds the payment the
 *   invoice records, so the second can be refunded. An invoice
 *   that is still open may point at a payment that was started and never paid; that pointer is
 *   replaced by the payment that does pay. When the open invoice has a `paidAt` (it was reopened
 *   after recording a payment), the replacement is logged as well.
 * - Applying the same payment twice changes nothing the second time, so a webhook that is
 *   delivered again, or a hook followed by the webhook's own step, writes the invoice once.
 */
export function settleInvoice(payment: SettlingPayment, invoice: InvoiceToSettle, now: Date = new Date()): InvoiceSettlement {
  const mismatch = invoiceSettlementMismatch(payment, invoice)
  if (mismatch) {
    return { data: null, duplicateOf: null, warning: mismatch }
  }

  const recorded =
    typeof invoice.payment === 'object' && invoice.payment !== null ? invoice.payment.id : invoice.payment
  const hasRecorded = recorded !== null && recorded !== undefined
  const recordsThis = hasRecorded && String(recorded) === String(payment.id)
  const recordsOther = hasRecorded && !recordsThis
  const subject = `Payment ${payment.id} (${payment.amount} ${payment.currency}) succeeded for invoice ${invoice.id}`

  if (invoice.status && CLOSED_STATUSES.includes(invoice.status)) {
    if (recordsThis && invoice.paidAt) {
      return { data: null, duplicateOf: null, warning: null }
    }
    if (recordsOther && invoice.paidAt) {
      return {
        data: null,
        duplicateOf: recorded,
        warning: `${subject}, which is ${invoice.status} and already records payment ${recorded}; the invoice was left as it is`,
      }
    }
    return {
      data: { paidAt: now.toISOString(), payment: payment.id },
      duplicateOf: null,
      warning:
        `${subject}, which is ${invoice.status}; the invoice keeps that status, and its payment and paidAt record the money. ` +
        'Refund the payment or change the status of the invoice',
    }
  }

  if (invoice.status === 'paid') {
    if (recordsThis) {
      return { data: null, duplicateOf: null, warning: null }
    }
    if (recordsOther) {
      return {
        data: null,
        duplicateOf: recorded,
        warning: `${subject}, which is already paid by payment ${recorded}; the invoice was left as it is`,
      }
    }
    // Marked paid by hand, without a payment: the payment that arrives for it is recorded
    return { data: { payment: payment.id, status: 'paid' }, duplicateOf: null, warning: null }
  }

  if (recordsOther) {
    return {
      // A new paid date: the one the invoice may have belongs to the payment being replaced
      data: { paidAt: now.toISOString(), payment: payment.id, status: 'paid' },
      duplicateOf: null,
      warning: invoice.paidAt
        ? `${subject}, which recorded payment ${recorded} before; the invoice is now paid by payment ${payment.id}`
        : null,
    }
  }
  return { data: { payment: payment.id, status: 'paid' }, duplicateOf: null, warning: null }
}

/** Marks the refusal of a status change that rests on a status the invoice no longer has. */
export const STALE_INVOICE_STATUS = 'billingStaleInvoiceStatus'

/**
 * Whether an error is the refusal of an invoice update because the invoice's status was
 * changed by another request since this one read it.
 */
const isStaleInvoiceStatus = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as Record<string, unknown>)[STALE_INVOICE_STATUS] === true

/**
 * How often a payment's invoice is read again and settled when another request changed the
 * invoice's status in between. Each attempt reads what that request stored, so a further one
 * is only needed when yet another request got in between.
 */
const SETTLE_ATTEMPTS = 5

/**
 * Where a settlement runs, which decides whether it can be run again after a refusal:
 *
 * - `'own'`: it begins and ends its own transaction (or the database has none). Run again
 *   after a stale status, and after a write conflict on MongoDB.
 * - `'none'`: inside a request on a database without transactions. Run again after a stale
 *   status; there is no transaction that the refusal could have ended.
 * - `'callers'`: inside the transaction of the request that calls it. Never run again: Payload
 *   ends a request's transaction when an operation in it fails, so a second attempt would
 *   write outside of it while the caller's own write had been rolled back. The error goes to
 *   the caller, whose request fails as a whole.
 */
type SettlementTransaction = 'callers' | 'none' | 'own'

/**
 * Runs `settle`, which reads a payment's invoice and updates it, again when the update was
 * refused because another request changed the invoice's status between that read and the
 * update (a form that sets a draft to open while the payment arrives). The provider's word
 * that the payment was collected counts whatever the form did, so the invoice is read again
 * and settled as it is now, instead of leaving a paid payment on an invoice that is not.
 */
export async function settleAgainWhenStale(settle: () => Promise<void>, transaction: SettlementTransaction): Promise<void> {
  if (transaction === 'callers') {
    await settle()
    return
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      await (transaction === 'own' ? retryTransient(settle) : settle())
      return
    } catch (error) {
      if (!isStaleInvoiceStatus(error) || attempt >= SETTLE_ATTEMPTS) {
        throw error
      }
    }
  }
}
