
export { billingPlugin } from './plugin/index'
export { getBillingCollections } from './plugin/billingCollections'
export type { BillingCollections } from './plugin/billingCollections'
export type { BillingPluginConfig, UpgradeStepsConfig, CustomerInfoExtractor, ExtractedCustomerInfo, AdvancedTestProviderConfig, RefundHook, RefundHookArgs, DuplicatePaymentHook, DuplicatePaymentHookArgs, InvoiceNumberConfig, InvoiceNumberFormatArgs, InvoiceNumberSeriesArgs, InvoicePdfOption, TaxCategoryConfig, TaxConfig } from './plugin/config'
export type { Invoice, InvoiceTaxBreakdownRow, Payment, Refund } from './plugin/types/index'
export { calculateInvoiceTotals, calculateRefundTax } from './utils/tax'
export type { EarlierRefund, InvoiceTotals, InvoiceTotalsInput, RefundTax, RefundTaxOptions, RefundTaxSource, TaxableLine, TaxBreakdownRow } from './utils/tax'
export { isAdminCollectionUser } from './collections/access'
export type { BillingCollectionAccess } from './collections/access'
export type { PaymentProvider, ProviderData, InitPayment, ProviderRefund, ProviderRefundRequest } from './providers/types'
export { refundPayment, processRefund, processPendingRefunds, syncPaymentRefunds, syncOpenRefunds } from './refunds'
export type { RefundPaymentArgs } from './refunds'
export { syncPaymentFromProvider, expirePendingPayments } from './payments'
export { redactProviderData } from './utils/redactProviderData'
export {
  getUpgradeStatus,
  linkRecordedPayments,
  removeStoredPaymentRefunds,
  repairUnreadableInvoiceFigures,
  runUpgradeSteps,
  trimInvoiceNumbers,
} from './upgrade'
export type { RunUpgradeStepsOptions, UpgradeStep } from './upgrade'
export type { UpgradeStepsAccess, UpgradeStepsRunResponse } from './upgradeSteps/endpoints'
export type {
  UpgradeStatus,
  UpgradeStepCheck,
  UpgradeStepDefinition,
  UpgradeStepResult,
  UpgradeStepRun,
  UpgradeStepState,
  UpgradeStepStatus,
  UpgradeStepTrigger,
} from './upgradeSteps/index'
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
export { settleTestPayment, testProvider } from './providers/test'
export type {
  TestPaymentSettlement,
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
//
// `MollieProviderConfig` is exported from the /mollie entry point only. It is defined in terms
// of a type of `@mollie/api-client`, an optional peer dependency, and the declarations of
// this entry point must import no optional package: a host without it that type-checks with
// `skipLibCheck: false` would get "Cannot find module" from the plugin's `.d.ts` files.
// `StripeProviderConfig` is made of plain strings and needs nothing from the `stripe` package.
// `pnpm test:pack` holds both.
export type { StripeProviderConfig } from './providers/stripe'
