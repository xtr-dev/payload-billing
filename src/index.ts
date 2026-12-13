
export { billingPlugin } from './plugin/index'
export type { BillingPluginConfig, CustomerInfoExtractor, ExtractedCustomerInfo, AdvancedTestProviderConfig, RefundHook, RefundHookArgs, DuplicatePaymentHook, DuplicatePaymentHookArgs, InvoiceNumberConfig, InvoiceNumberFormatArgs, InvoiceNumberSeriesArgs, TaxCategoryConfig, TaxConfig } from './plugin/config'
export type { Invoice, InvoiceTaxBreakdownRow, Payment, Refund } from './plugin/types/index'
export { calculateInvoiceTotals, calculateRefundTax } from './utils/tax'
export type { InvoiceTotals, InvoiceTotalsInput, RefundTax, RefundTaxSource, TaxableLine, TaxBreakdownRow } from './utils/tax'
export type { BillingCollectionAccess } from './collections/access'
export type { PaymentProvider, ProviderData, InitPayment, ProviderRefund, ProviderRefundRequest } from './providers/types'
export { refundPayment, processRefund, processPendingRefunds, syncPaymentRefunds, syncOpenRefunds } from './refunds'
export type { RefundPaymentArgs } from './refunds'
export { syncPaymentFromProvider, expirePendingPayments } from './payments'
export { redactProviderData } from './utils/redactProviderData'
export { removeStoredPaymentRefunds } from './upgrade'
export { PAYMENT_EXPIRY_TASK_SLUG, REFUND_SWEEP_TASK_SLUG, REFUND_TASK_SLUG } from './plugin/jobs'
export type { PendingPaymentExpiryConfig, RefundJobsConfig } from './plugin/jobs'
export type { ExpirePendingPaymentsResult } from './providers/expiry'
export type { SyncOpenRefundsResult } from './providers/refunds'

import type { Invoice as InvoiceType } from './plugin/types/invoices'
import type { Payment as PaymentType } from './plugin/types/payments'
import type { Refund as RefundType } from './plugin/types/refunds'

// Reusable field-level types, derived from the collection types above so they
// can't drift from the shapes they describe.
export type PaymentStatus = PaymentType['status']
export type InvoiceStatus = InvoiceType['status']
export type RefundStatus = RefundType['status']
export type RefundReason = NonNullable<RefundType['reason']>
export type Address = NonNullable<InvoiceType['billingAddress']>
export type InvoiceItem = InvoiceType['items'][number]
export type CustomerInfo = NonNullable<InvoiceType['customerInfo']>

// Export logging utilities
export { getPluginLogger, createContextLogger } from './utils/logger'

// Export test provider (always available)
export { testProvider } from './providers/test'
export type {
  TestProviderConfig,
  TestProviderConfigResponse,
  PaymentOutcome,
  PaymentMethod,
  PaymentScenario,
  RefundScenarioId
} from './providers/test'
export { TEST_REFUND_SCENARIOS } from './providers/test'

// Mollie and Stripe providers are optional - import from separate entry points:
// import { mollieProvider } from '@xtr-dev/payload-billing/mollie'
// import { stripeProvider } from '@xtr-dev/payload-billing/stripe'
export type { StripeProviderConfig } from './providers/stripe'
export type { MollieProviderConfig } from './providers/mollie'

// Invoice PDFs. Nothing here loads `pdfmake`: it is imported when the first PDF is rendered.
export { renderInvoicePdf } from './pdf/render'
export type { RenderInvoicePdfArgs } from './pdf/render'
export { defaultInvoicePdfTemplate } from './pdf/template'
export { DEFAULT_INVOICE_PDF_LABELS } from './pdf/labels'
export type {
  InvoicePdfBeforeRenderArgs,
  InvoicePdfBeforeRenderHook,
  InvoicePdfConfig,
  InvoicePdfContext,
  InvoicePdfFormat,
  InvoicePdfLabels,
  InvoicePdfLine,
  InvoicePdfSections,
  InvoicePdfTaxRow,
  InvoicePdfTemplate,
  InvoicePdfTemplateArgs,
  InvoicePdfView,
  InvoiceSeller,
} from './pdf/types'
