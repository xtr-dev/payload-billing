import type { CollectionConfig } from 'payload'
import type { BillingCollectionAccess } from '../collections/access'
import type { FieldsOverride } from './utils'
import type { RefundJobsConfig } from './jobs'
import type { Payload, PayloadRequest } from 'payload'
import type { Payment, PaymentProvider, Refund } from './types/index'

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
   * Called when a refund's status changes. Each hook runs once per transition (a repeated
   * webhook for the same status does not call it again) and a thrown error is logged, not
   * propagated, so a failing email can never roll back a refund.
   */
  hooks?: {
    /** Any status change, including creation. */
    onRefundStatusChange?: RefundHook
    /** The refund reached `succeeded` (money is on its way back to the buyer). */
    onRefundSucceeded?: RefundHook
    /** The refund reached `failed` (alert staff). */
    onRefundFailed?: RefundHook
  }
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
