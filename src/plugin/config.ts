import type { CollectionConfig } from 'payload'
import type { BillingCollectionAccess } from '../collections/access'
import type { UpgradeStepsAccess } from '../upgradeSteps/endpoints'
import type { FieldsOverride } from './utils'
import type { PendingPaymentExpiryConfig, RefundJobsConfig } from './jobs'
import type { Payload, PayloadRequest } from 'payload'
import type { Invoice, Payment, PaymentProvider, Refund } from './types/index'

export const defaults = {
  paymentsCollection: 'payments',
  invoicesCollection: 'invoices',
  refundsCollection: 'refunds',
  sequencesCollection: 'billing-sequences',
  upgradeStepsCollection: 'billing-upgrade-steps',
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
       * Who may do what through the API: REST, GraphQL, the admin panel and the Local API with
       * `overrideAccess: false`. One function per operation, as in a Payload collection.
       *
       * The defaults:
       *
       * - `read`: users of the admin collection (`req.user.collection === payload.config.admin.user`).
       *   There is no role check, so set `read` if customers sign up in that collection.
       * - `create`, `update`, `delete`: nobody. Until you pass a function for an operation, it is
       *   refused with a 403 and the collection is read-only in the admin panel.
       * - `readVersions`, which only matters if you turn on versions for the collection: whoever
       *   `read` allows, yours or the default. A query that `read` returns is applied to the
       *   versions (`customer` becomes `version.customer`, `id` becomes `parent`). A function
       *   you pass here replaces that, and its query is used as it is.
       *
       * A function replaces only the operation it names; the others keep their default. The
       * plugin's own writes (webhooks, providers, `refundPayment`, the jobs) and your Local API
       * calls override access and work without any of this.
       *
       * @example
       * // `role` is a field of your own users collection
       * const isStaff: Access = ({ req }) => req.user?.role === 'staff'
       * billingPlugin({
       *   collections: {
       *     payments: { access: { create: isStaff, update: isStaff } },
       *     invoices: { access: { create: isStaff, update: isStaff, delete: isStaff } },
       *     refunds: { access: { create: isStaff, update: isStaff } },
       *   },
       * })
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

/** What an invoice number is made from. Passed to `invoiceNumbers.format`. */
export interface InvoiceNumberFormatArgs {
  /**
   * The invoice's date of issue: its `issuedAt` when the caller set one, otherwise the moment
   * the number is assigned. The series and `year` are derived from it.
   */
  date: Date
  /**
   * The invoice as it is about to be stored (after the plugin calculated its totals and copied
   * the customer details). It has no `id` yet when the number is assigned on create.
   */
  invoice: Partial<Invoice>
  /** The position in the series: 1 for its first invoice (or `startAt`), then 2, 3 and so on. */
  sequence: number
  /** The name of the series the number was drawn from, `invoice` unless `series` says otherwise. */
  series: string
  /** The calendar year of `date` in `timeZone`. */
  year: number
}

/** What `invoiceNumbers.series` and `invoiceNumbers.startAt` are asked with. */
export interface InvoiceNumberSeriesArgs {
  /** See {@link InvoiceNumberFormatArgs.date}. */
  date: Date
  invoice: Partial<Invoice>
  /** The calendar year of `date` in `timeZone`. */
  year: number
}

/**
 * How invoices get their number. Every option has a default, so `invoiceNumbers` can be left
 * out: invoices are then numbered `INV-2026-0001`, `INV-2026-0002` and so on, starting again
 * at 1 each calendar year.
 */
export interface InvoiceNumberConfig {
  /**
   * When an invoice gets its number.
   * - `'create'` (default): when it is created, whatever its status.
   * - `'finalize'`: when it is created with, or first moved to, a status other than `draft`.
   *   Until then it carries a placeholder (`DRAFT-<unix ms>-<three digits>`), so drafts that are
   *   deleted leave no gap in the series.
   */
  assign?: 'create' | 'finalize'
  /**
   * Builds the number from its position in the series. The result must differ for every
   * `sequence` of a series, and for every series, or creates fail on the unique `number`.
   * Default: `INV-<year>-<sequence, at least four digits>`, or `INV-<sequence>` when
   * `reset` is `'never'`.
   */
  format?: (args: InvoiceNumberFormatArgs) => Promise<string> | string
  /**
   * `'yearly'` (default) starts every calendar year at `startAt` again; `'never'` keeps
   * counting.
   */
  reset?: 'never' | 'yearly'
  /**
   * Which series an invoice draws its number from, for a host that keeps several (one per
   * brand, or one for credit notes). Every series counts on its own. Default: `'invoice'`.
   */
  series?: ((args: InvoiceNumberSeriesArgs) => string) | string
  /**
   * The first sequence of a series, for a host that already issued invoices elsewhere. It is
   * read once, when the series' first number is drawn; afterwards the stored counter decides.
   * A number applies to every series and year; pass a function to continue one year where the
   * previous system stopped: `({ year }) => (year === 2026 ? 358 : 1)`. Default: 1.
   */
  startAt?: ((args: { series: string } & InvoiceNumberSeriesArgs) => number) | number
  /**
   * The IANA time zone in which `date` is read to find the year, for example
   * `'Europe/Amsterdam'`. Default: `'UTC'`.
   */
  timeZone?: string
}

/** One tax category of the `tax.categories` option. */
export interface TaxCategoryConfig {
  /**
   * What an invoice prints for lines of this category, for example `VAT 21%`. Copied to the
   * line when the category is applied. Without it the rate is printed.
   */
  label?: string
  /**
   * The rate in percent: `21`, `9`, `0`, `9.975`. From 0 to 100, with at most four decimals.
   */
  rate: number
  /**
   * Why no tax is charged, for a category at 0%: the sentence an invoice has to carry for a
   * reverse charge, an export or an exemption. Copied to the line and printed on the invoice PDF.
   */
  reason?: string
}

/** The plugin's `tax` option. */
/**
 * The `invoicePdf` option as this entry point types it: any object.
 *
 * The precise type, `InvoicePdfConfig`, describes hooks and templates in terms of pdfmake's
 * document definition, and so needs pdfmake's types. It lives in
 * `@xtr-dev/payload-billing/pdf`, so that the types of this entry point never mention pdfmake
 * and a host that renders no PDFs type-checks without `@types/pdfmake`, also with
 * `skipLibCheck: false`. `defineInvoicePdf` from that entry point takes the precise type and
 * returns this one.
 */
export interface InvoicePdfOption {
  /** `false` leaves out `GET /api/<invoices slug>/:id/pdf` and keeps `renderInvoicePdf`. */
  endpoint?: boolean
  [option: string]: unknown
}

export interface TaxConfig {
  /**
   * The tax categories an invoice line can name in `taxCategory`, by key. The keys, rates and
   * labels are yours; the plugin has none built in. Changing a rate here does not change
   * invoices that exist: every line keeps the rate, label and reason it was given.
   */
  categories?: Record<string, TaxCategoryConfig>
}

/** The plugin's `upgradeSteps` option. */
export interface UpgradeStepsConfig {
  /**
   * Who may see the status of the upgrade steps and run them from the admin panel and through
   * the endpoints (`GET /api/payload-billing/upgrade-steps`, `POST .../run`). Asked on the
   * server for every request, with the request, and only for a request that has a user.
   *
   * Default: nobody. The plugin cannot know who your staff are: on many sites customers sign
   * up in the collection the admin panel uses, and a user of that collection must not be able
   * to change stored data. Until you set this, the endpoints answer 403 and steps are run from
   * a migration file or a script.
   *
   * Setting it also adds the admin view, unless `adminView` is `false`.
   *
   * @example
   * // `role` is a field of your own users collection
   * billingPlugin({ upgradeSteps: { access: ({ req }) => req.user?.role === 'staff' } })
   */
  access?: UpgradeStepsAccess
  /**
   * The page in the admin panel that lists the steps (`/admin/billing-upgrade-steps`) and the
   * notice on the dashboard that points to it while a step is pending.
   *
   * Default: on when `access` is set, off otherwise, because a page that nobody may use is
   * not worth a change to your import map. `false` leaves both out and keeps the endpoints;
   * `true` adds them without `access`, and the page then says which option opens it.
   *
   * The components come from `@xtr-dev/payload-billing/rsc` and need `react` and
   * `@payloadcms/next` in your project, which a project with an admin panel has. Run
   * `payload generate:importmap` after you turn the view on.
   */
  adminView?: boolean
  /**
   * Run pending steps when the application starts. Off unless set: without it nothing changes
   * stored data unless you ask.
   *
   * A step that has to run before requests are served is waited for, for at most 30 seconds;
   * every other step runs in the background after the start. Each step runs under a lock, so
   * several instances that start together run it once. A step that must not run while
   * instances of the previous version still serve requests is never run automatically.
   */
  autoRun?: boolean
}

// Plugin configuration
export interface BillingPluginConfig {
  collections?: {
    invoices?: CollectionExtension
    payments?: CollectionExtension
    refunds?: CollectionExtension
    /**
     * Slug of the collection that holds one counter per invoice number series. Default:
     * `billing-sequences`. The collection is hidden from the admin panel and closed to REST and
     * GraphQL; only the plugin writes it.
     */
    sequences?: string
    /**
     * Slug of the collection that records which upgrade steps ran, when, and by which version
     * of the plugin. Default: `billing-upgrade-steps`. The collection is hidden from the admin
     * panel and closed to REST and GraphQL; only the plugin writes it. On Postgres and SQLite
     * it is a table that a migration adds.
     */
    upgradeSteps?: string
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
   * How invoices are numbered. Leave it out for consecutive numbers per calendar year
   * (`INV-2026-0001`); pass an object to change the format, the series or when the number is
   * assigned; pass `'timestamp'` for the numbers of 0.16 and older
   * (`INV-<unix ms>-<three random digits>`), which are unique but not consecutive.
   */
  invoiceNumbers?: 'timestamp' | InvoiceNumberConfig
  /**
   * Rules for the invoices collection.
   */
  invoices?: {
    /**
     * Keep the figures of an invoice as they are once it is issued (`'issued'`: any status but
     * `draft`) or paid (`'paid'`). Off unless set. A locked invoice refuses, from REST,
     * GraphQL and the admin panel, a change to its lines, discount, tax, currency, customer
     * details and number, and a status that would unlock it again. Status changes that keep
     * it locked, notes, the due date, the linked payment and `metadata` stay editable, and
     * your own code (the Local API, which overrides access by default) can still correct one.
     */
    lockTotals?: 'issued' | 'paid' | false
  }
  /**
   * Invoices as PDF files. Off unless set. `true` or an object adds
   * `GET /api/<invoices slug>/:id/pdf` and makes `renderInvoicePdf` work; the object sets the
   * seller's details, labels, locale, colours, hooks or a template of your own. Needs the
   * `pdfmake` package in your project: it is an optional peer dependency and is loaded when
   * the first PDF is rendered.
   *
   * Write the object with `defineInvoicePdf` from `@xtr-dev/payload-billing/pdf`, which types
   * every option and the arguments of hooks and templates.
   */
  invoicePdf?: boolean | InvoicePdfOption
  /**
   * Cancel payments that stay `pending`. Off unless set. `true` or an object registers a Payload
   * jobs task that runs `expirePendingPayments` on a schedule: for each payment `pending` longer
   * than `afterHours` (default 24) it asks the provider for the payment's status, stores what
   * the provider reports, and marks the payment `canceled` only when the provider still reports
   * it unpaid. Payments of a provider that cannot be asked (no `syncPayment`: the test provider)
   * are left alone. Your app still has to run the queue (`jobs.autoRun` or a cron
   * calling `/api/payload-jobs/run`). Adds Payload's jobs collection to the schema.
   */
  pendingPaymentExpiry?: boolean | PendingPaymentExpiryConfig
  providers?: (PaymentProvider | undefined | null)[]
  /**
   * Tax categories for invoice lines. Without it a line can still carry a plain `taxRate`,
   * and an invoice without any rate keeps the `taxAmount` it is given.
   */
  tax?: TaxConfig
  /**
   * Send refunds through Payload's jobs queue. A refund created without a `providerId` outside
   * `refundPayment` (admin panel, REST, `payload.create`) only reserves the payout; with this on,
   * that create also queues a job that sends it to the provider, and a scheduled sweep retries
   * pending refunds and polls open ones. Your app still has to run the queue (`jobs.autoRun` or a
   * cron calling `/api/payload-jobs/run`). Adds Payload's jobs collection to the schema.
   */
  refundJobs?: boolean | RefundJobsConfig
  /**
   * The one-off data changes an upgrade of the plugin asks for: who may run them from the
   * admin panel, whether the admin view is shown, and whether they run by themselves at
   * start. Without it the plugin only reports pending steps in the log, and you run them from
   * a migration file or a script with `runUpgradeSteps`.
   */
  upgradeSteps?: UpgradeStepsConfig
}
