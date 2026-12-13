import type { Payment } from './payments'
import type { Id } from './id'

/** One row of an invoice's or refund's tax breakdown, as stored. */
export interface InvoiceTaxBreakdownRow {
  /** Key of the tax category, or empty for lines taxed at a plain rate or not at all */
  taxCategory?: string | null;
  /** The rate in percent */
  rate: number;
  /** The label of the category or rate at the time */
  label?: string | null;
  /** Why no tax is charged, when the category says so */
  reason?: string | null;
  /** Amount without tax in cents, after discount */
  netAmount: number;
  /** Tax in cents */
  taxAmount: number;
  id?: Id | null;
}

export interface Invoice<TCustomer = unknown> {
  id: Id;
  /**
   * Invoice number. Drawn from the invoice number series (`INV-2026-0001` by default) unless set explicitly
   */
  number: string;
  /**
   * The invoice's date of issue. Set when the invoice gets its number, unless passed explicitly
   */
  issuedAt?: string | null;
  /**
   * Link to customer record (optional when the customer name and email are filled in)
   */
  customer?: (Id | null) | TCustomer;
  /**
   * Customer billing information. With a `customerInfoExtractor` it is filled from the selected
   * customer; an invoice without a customer keeps the name and email it was created with.
   */
  customerInfo?: {
    /**
     * Customer name
     */
    name?: string | null;
    /**
     * Customer email address
     */
    email?: string | null;
    /**
     * Customer phone number
     */
    phone?: string | null;
    /**
     * Company name (optional)
     */
    company?: string | null;
    /**
     * Tax ID or VAT number
     */
    taxId?: string | null;
  };
  /**
   * Billing address (filled from the selected customer when a `customerInfoExtractor` is configured)
   */
  billingAddress?: {
    /**
     * Address line 1
     */
    line1?: string | null;
    /**
     * Address line 2
     */
    line2?: string | null;
    city?: string | null;
    /**
     * State or province
     */
    state?: string | null;
    /**
     * Postal or ZIP code
     */
    postalCode?: string | null;
    /**
     * Country code (e.g., US, GB)
     */
    country?: string | null;
  };
  status: 'draft' | 'open' | 'paid' | 'void' | 'uncollectible';
  /**
   * ISO 4217 currency code (e.g., USD, EUR)
   */
  currency: string;
  items: {
    description: string;
    quantity: number;
    /**
     * Amount in cents
     */
    unitAmount: number;
    /**
     * Calculated: quantity × unitAmount
     */
    totalAmount?: number | null;
    /**
     * Key of a tax category from the plugin's `tax.categories` option
     */
    taxCategory?: string | null;
    /**
     * Tax rate in percent. Copied from the category when one is set
     */
    taxRate?: number | null;
    /**
     * What the invoice prints for this rate. Copied from the category when one is set
     */
    taxLabel?: string | null;
    /**
     * Why no tax is charged (reverse charge, export, exempt). Copied from the category when one is set
     */
    taxReason?: string | null;
    id?: Id | null;
  }[];
  /**
   * Whether the unit amounts and the discount include tax
   */
  pricesIncludeTax?: boolean | null;
  /**
   * Sum of all line items
   */
  subtotal?: number | null;
  /**
   * Discount in cents, subtracted from the subtotal. Cannot exceed the subtotal
   */
  discountAmount?: number | null;
  /**
   * Tax amount in cents. Calculated from the lines' tax rates, or the figure the host passed
   */
  taxAmount?: number | null;
  /**
   * True when `taxAmount` was supplied by the host in place of the calculated tax
   */
  taxOverridden?: boolean | null;
  /**
   * Net and tax per tax category or rate, after discount. Calculated; empty without rates or with a supplied `taxAmount`
   */
  taxBreakdown?: InvoiceTaxBreakdownRow[] | null;
  /**
   * Total amount: subtotal − discount + tax, or subtotal − discount when the prices include tax
   */
  amount?: number | null;
  dueDate?: string | null;
  paidAt?: string | null;
  payment?: (number | null) | Payment;
  /**
   * Internal notes
   */
  notes?: string | null;
  /**
   * Text for the customer, printed on the invoice PDF under the totals. Without it the PDF
   * prints the text of the `invoicePdf.notes` option.
   */
  customerNotes?: string | null;
  /**
   * Additional invoice metadata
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
  updatedAt: string;
  createdAt: string;
}
