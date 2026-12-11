import type { CollectionConfig } from 'payload'
import type { BillingCollectionAccess } from '../collections/access'
import type { FieldsOverride } from './utils'
import type { PendingPaymentExpiryConfig, RefundJobsConfig } from './jobs'
import type { Payload, PayloadRequest } from 'payload'
import type { Invoice, Payment, PaymentProvider, Refund } from './types/index'

export const defaults = {
  paymentsCollection: 'payments',
  invoicesCollection: 'invoices',
  refundsCollection: 'refunds',
  customerRelationSlug: 'customer'
}

// Re-export the actual test provider config instead of duplicating
export type { TestProviderConfig as AdvancedTestProviderConfig } from '../providers/test'

/** What a {@link CustomerInfoExtractor} returns: the customer fields an invoice keeps a copy of. */
export interface ExtractedCustomerInfo {
  name: string
  email: string
  phone?: string
  company?: string
  taxId?: string
  billingAddress?: {
    line1: string
    line2?: string
    city: string
    state?: string
    postalCode: string
    country: string
  }
}

/**
 * Maps a customer document to the customer fields of an invoice. May return a promise, for an
 * extractor that has to look something up first (an address kept in another collection, a tax
 * id from an external service); the invoice waits for it.
 */
export interface CustomerInfoExtractor {
  (customer: any): ExtractedCustomerInfo | Promise<ExtractedCustomerInfo>
}

// Collection configuration type
export type CollectionExtension =
  | string
  | {
      /** Defaults to the collection's default slug. */
      slug?: string
      /**
       * Per-operation access for REST, GraphQL and the admin panel. Defaults to admin-collection
       * users only (`req.user.collection === payload.config.admin.user`); an override replaces just
       * the operation it names. Set this if customers sign up in your admin users collection.
       */
      access?: BillingCollectionAccess
      extend?: (config: CollectionConfig) => CollectionConfig
    }

/**
 * Arguments passed to the refund lifecycle hooks.
 */
export interface RefundHookArgs {
  /** The refund after the change (providerId, status and failureReason are up to date). */
  refund: Refund
  /** The refund's status before this change; `null` when the refund was just created. */
  previousStatus: Refund['status'] | null
  /** The refunded payment (depth 0), or `null` if it could not be loaded. */
  payment: Payment | null
  payload: Payload
  req: PayloadRequest
}

export type RefundHook = (args: RefundHookArgs) => Promise<void> | void

/**
 * Arguments passed to the `onDuplicatePayment` hook.
 */
export interface DuplicatePaymentHookArgs {
  /** The payment that just succeeded for an invoice another payment had already paid. */
  payment: Payment
  /**
   * The payment the invoice records as the one that paid it (depth 0), or `null` if it could not
   * be loaded. Look at its `status` before refunding `payment`: it may have been refunded since.
   */
  paidBy: Payment | null
  /** The invoice both payments are linked to (depth 0). It was left as it is. */
  invoice: Invoice
  payload: Payload
  /**
   * The request that stored the payment's `succeeded` status. That status is committed when the
   * hook runs, so `req` carries no transaction: what the hook writes stands on its own.
   */
  req: PayloadRequest
}

export type DuplicatePaymentHook = (args: DuplicatePaymentHookArgs) => Promise<void> | void

// Plugin configuration
export interface BillingPluginConfig {
  collections?: {
    invoices?: CollectionExtension
    payments?: CollectionExtension
    refunds?: CollectionExtension
  }
  customerInfoExtractor?: CustomerInfoExtractor // Callback to extract customer info from relationship
  customerRelationSlug?: string // Customer collection slug for relationship
  disabled?: boolean
  /**
   * Callbacks for events the plugin detects. Each runs once per event (a repeated webhook for
   * the same status does not call it again) and a thrown error is logged, not propagated, so a
   * failing email can never roll back a refund or a payment's status.
   */
  hooks?: {
    /**
     * A payment succeeded for an invoice that already records another payment as the one that
     * paid it: the customer paid twice. The plugin leaves the invoice as it is, keeps the second
     * payment `succeeded` and refunds nothing; refund it or tell someone from here. Called after
     * the payment's status is committed, once per payment. An error thrown here is logged and
     * the call is not repeated.
     */
    onDuplicatePayment?: DuplicatePaymentHook
    /** Any status change, including creation. */
    onRefundStatusChange?: RefundHook
    /** The refund reached `succeeded` (money is on its way back to the buyer). */
    onRefundSucceeded?: RefundHook
    /** The refund reached `failed` (alert staff). */
    onRefundFailed?: RefundHook
  }
  /**
   * Cancel payments that stay `pending`. Off unless set. `true` or an object registers a Payload
   * jobs task that runs `expirePendingPayments` on a schedule: for each payment `pending` longer
   * than `afterHours` (default 24) it asks the provider for the payment's status, stores what
   * the provider reports, and marks the payment `canceled` only when the provider still reports
   * it unpaid. Payments of a provider that cannot be asked (no `syncPayment`: Stripe, the test
   * provider) are left alone. Your app still has to run the queue (`jobs.autoRun` or a cron
   * calling `/api/payload-jobs/run`). Adds Payload's jobs collection to the schema.
   */
  pendingPaymentExpiry?: boolean | PendingPaymentExpiryConfig
  providers?: (PaymentProvider | undefined | null)[]
  /**
   * Send refunds through Payload's jobs queue. A refund created without a `providerId` outside
   * `refundPayment` (admin panel, REST, `payload.create`) only reserves the payout; with this on,
   * that create also queues a job that sends it to the provider, and a scheduled sweep retries
   * pending refunds and polls open ones. Your app still has to run the queue (`jobs.autoRun` or a
   * cron calling `/api/payload-jobs/run`). Adds Payload's jobs collection to the schema.
   */
  refundJobs?: boolean | RefundJobsConfig
}
