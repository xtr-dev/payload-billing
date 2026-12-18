import type { Refund } from './refunds'
import type { Invoice } from './invoices'
import type { Id } from './id'

export interface Payment {
  id: Id;
  /**
   * The key of the provider that handles the payment: one of the built-in ones, or the `key` of
   * a provider of your own. `string & {}` keeps the built-in keys in editor completion.
   */
  provider: 'stripe' | 'mollie' | 'test' | (string & {});
  /**
   * The payment ID from the payment provider
   */
  providerId: Id;
  status: 'pending' | 'processing' | 'succeeded' | 'failed' | 'canceled' | 'refunded' | 'partially_refunded';
  /**
   * Amount in cents (e.g., 2000 = $20.00)
   */
  amount: number;
  /**
   * ISO 4217 currency code (e.g., USD, EUR)
   */
  currency: string;
  /**
   * Payment description
   */
  description?: string | null;
  /**
   * Checkout URL where user can complete payment (if applicable)
   */
  checkoutUrl?: string | null;
  /**
   * URL to redirect user after payment completion
   */
  redirectUrl?: string | null;
  /**
   * Random token set on create; replaces `{returnToken}` in the redirect URL
   */
  returnToken?: string | null;
  invoice?: (Id | null) | Invoice;
  /**
   * Internal to the plugin: counts its own writes of the link between the payment and its
   * invoice. Hidden from the API, and never stored from a document that is created or saved.
   */
  linkCounter?: number | null;
  /**
   * A payment that saves the payment method for later charges (`first`), or that charges a
   * saved one without the customer (`renewal`). Set by the host's own code; the provider fills
   * in `customerId` and `mandateId` when a first payment succeeds.
   */
  recurring?: {
    mode?: ('first' | 'renewal') | null;
    customerId?: string | null;
    mandateId?: string | null;
  };
  /**
   * Additional metadata for the payment
   */
  metadata?:
    | {
    [k: string]: unknown;
  }
    | unknown[]
    | string
    | number
    | boolean
    | null;
  /**
   * Raw data from the payment provider
   */
  providerData?:
    | {
    [k: string]: unknown;
  }
    | unknown[]
    | string
    | number
    | boolean
    | null;
  /**
   * The payment's refunds, oldest first. A join: computed on read from the refunds whose
   * `payment` is this payment, never stored and ignored when written. Holds at most the
   * join's limit (10 unless the read asks for another, see `joins` in Payload's Local API);
   * `hasNextPage` tells whether there are more, and `totalDocs` is there when the read asked
   * for a count. Absent on the document that create and update return, and when the read left
   * it out (`joins: false`, `select`).
   */
  refunds?: {
    docs?: (Id | Refund)[];
    hasNextPage?: boolean;
    totalDocs?: number;
  };
  /**
   * Version number for optimistic locking (auto-incremented on updates)
   */
  version?: number;
  updatedAt: string;
  createdAt: string;
}
