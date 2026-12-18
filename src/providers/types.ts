import type { Payment } from '../plugin/types/payments'
import type { Refund } from '../plugin/types/refunds'
import type { Config, Payload } from 'payload'
import type { BillingPluginConfig } from '../plugin/config'

export type InitPayment = (payload: Payload, payment: Partial<Payment>) => Promise<Partial<Payment>> | Partial<Payment>

/**
 * What the core asks a provider to refund.
 */
export type ProviderRefundRequest = {
  /** The payment being refunded (its `providerId` is the provider's payment id). */
  payment: Payment
  /** Amount in cents. Always set by the core: a full refund is resolved to the remaining amount first. */
  amount: number
  /** ISO 4217 code, always the payment's currency. */
  currency: string
  description?: string | null
  reason?: Refund['reason']
  metadata?: Refund['metadata']
  /**
   * Stable per refund document. Providers MUST make a repeated call with the same key
   * return the same refund instead of creating a second one (Mollie: `Idempotency-Key`).
   */
  idempotencyKey: string
}

/**
 * A refund as the provider reports it, already mapped onto our refund statuses.
 */
export type ProviderRefund = {
  /** The provider's refund id (Mollie `re_…`). */
  providerId: string
  status: Refund['status']
  amount: number
  currency: string
  /** Why the provider failed or canceled the refund, when it says. */
  failureReason?: string | null
  /** Echo of the idempotency key stored on the refund at the provider, when the provider keeps it. */
  idempotencyKey?: string | null
  providerData?: ProviderData<unknown>
}

export type PaymentProvider = {
  /**
   * The value stored in a payment's `provider` field. The plugin adds it to the options of that
   * field, so on Postgres a new key is a new value of the field's enum type (a schema change).
   */
  key: string
  /** How the provider is shown in the admin panel's provider select. Defaults to `key`. */
  label?: string
  onConfig?: (config: Config, pluginConfig: BillingPluginConfig) => void
  onInit?: (payload: Payload) => Promise<void> | void
  initPayment: InitPayment
  /**
   * Whether the provider handles `payment.recurring`: a `first` payment that saves the
   * customer's payment method, and a `renewal` that charges it without the customer. A
   * payment with `recurring.mode` for a provider without this is refused with a 400. The
   * provider fills in `recurring.customerId` and `recurring.mandateId` when a first payment
   * succeeds.
   */
  supportsRecurring?: boolean
  /**
   * Send a refund to the provider. Optional: for payments of a provider without it, a refund
   * can only be stored as a record (with the provider's refund id, or marked `manual`);
   * `refundPayment` and creating a refund for the plugin to send are refused.
   */
  refundPayment?: (payload: Payload, request: ProviderRefundRequest) => Promise<ProviderRefund>
  /**
   * List the provider's current refunds for a payment, for polling and for webhooks that
   * only tell us "something changed on this payment".
   */
  fetchRefunds?: (payload: Payload, payment: Payment) => Promise<ProviderRefund[]>
  /**
   * Fetch the payment's current state from the provider and apply it the same way the
   * provider's webhook does (status update, invoice, refunds). Returns whether the payment
   * document was updated. Called by `syncPaymentFromProvider` and by `expirePendingPayments`.
   *
   * Return true also when the status that was stored equals the one the payment had. The expiry
   * sweep reads false as "the provider's answer could not be stored" and then leaves the payment
   * alone until its next run, so a provider that answers false for an unchanged payment would
   * keep its payments from ever being expired.
   */
  syncPayment?: (payload: Payload, pluginConfig: BillingPluginConfig, payment: Payment) => Promise<boolean>
  /**
   * Whether the payment is authorised at the provider and waits for the host to capture it: the
   * amount is held on the customer's payment method and no money has moved yet. Such a payment
   * is `pending` like one the customer has not paid, and `expirePendingPayments` asks this to
   * tell the two apart: it does not cancel a payment this answers true for. Called with the
   * payment as stored after `syncPayment`, so it can read what the sync left in `providerData`
   * and needs no provider call. Without it, every payment that is still `pending` after the
   * sync counts as unpaid.
   */
  isAwaitingCapture?: (payment: Payment) => boolean
}

/**
 * Type-safe provider data wrapper
 */
export type ProviderData<T = unknown> = {
  raw: T
  timestamp: string
  provider: string
}
