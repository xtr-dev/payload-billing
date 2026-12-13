import type {
  CollectionAfterChangeHook,
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
  CollectionSlug,
  Field,
  PayloadRequest,
} from 'payload'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { validateInvoicePdfOptions } from '../pdf/check'
import { invoicePdfEndpoint } from '../pdf/endpoint'
import { extractSlug } from '../plugin/utils'
import {
  drawInvoiceNumber,
  generateDraftPlaceholder,
  generateInvoiceNumber,
  INVOICE_NUMBER_ATTEMPTS,
  isDraftPlaceholder,
  isInvoiceNumberTaken,
  resolveInvoiceNumbering,
} from '../utils/invoiceNumber'
import { holdSequenceTurn } from '../utils/sequence'
import { calculateInvoiceTotals, hasTaxInfo } from '../utils/tax'
import { resolveLineTax, taxBreakdownField, validateTaxCategories } from './taxFields'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'
import { isValidCurrencyCode } from '../providers/currency'
import type { Invoice } from '../plugin/types/index'

export function createInvoicesCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  const {customerRelationSlug, customerInfoExtractor} = pluginConfig

  // Field.required is boolean, so Option 2's either/or cannot live here.
  // Required only without a customer relationship (Option 3); address is
  // included because a name/email-only create is the documented other half.
  const customerSnapshotRequired = !customerRelationSlug

  // Get slugs for relationships - these need to be determined before building fields
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
  const sequencesSlug = pluginConfig.collections?.sequences ?? defaults.sequencesCollection

  const taxCategories = validateTaxCategories(pluginConfig)

  // `null` for `invoiceNumbers: 'timestamp'`, the numbers that need no counter.
  const numbering = resolveInvoiceNumbering(pluginConfig.invoiceNumbers)

  // Throws on an `invoicePdf` time zone, locale or limit that cannot work, so that Payload
  // stops at startup and not at the first PDF a customer asks for.
  validateInvoicePdfOptions(pluginConfig.invoicePdf)

  /**
   * A timestamp-based number (or, with `prefix: 'DRAFT'`, a draft's placeholder) that no stored
   * invoice has. The number is only looked for among the stored invoices, never reserved, so
   * two servers can still pass this check with the same number at the same moment. The unique
   * index refuses the second of those writes, and that create fails with a validation error on
   * `number`; it can be sent again.
   */
  const drawTimestampNumber = async (req: PayloadRequest, generate: () => string): Promise<string> => {
    let number = generate()
    for (let attempt = 1; attempt < INVOICE_NUMBER_ATTEMPTS; attempt += 1) {
      if (!(await isInvoiceNumberTaken(req, invoicesSlug, number))) {
        break
      }
      number = generate()
    }
    return number
  }

  const fields: Field[] = [
    {
      name: 'number',
      type: 'text',
      admin: {
        description: numbering
          ? 'Invoice number. Drawn from the invoice number series (INV-2026-0001 by default) unless set explicitly'
          : 'Invoice number (auto-generated as INV-<unix-ms-timestamp>-<three digits>, e.g. INV-1755289904123-042, unless set explicitly)',
      },
      index: true,
      // Not `required: true`: that would make `number` mandatory in the host's generated types,
      // so creating an invoice from code would need a dummy `number: ''`. The beforeValidate hook
      // fills it on create, and this validator still rejects a stored invoice without a number
      // (for example when an admin clears the field on update).
      validate: (value: null | string | undefined) =>
        typeof value === 'string' && value.trim() !== '' ? true : 'Invoice number is required',
      unique: true,
    },
    // Optional customer relationship
    ...(customerRelationSlug ? [{
      name: 'customer',
      type: 'relationship' as const,
      admin: {
        position: 'sidebar' as const,
        description: 'Link to customer record (optional when the customer name and email are filled in)',
      },
      relationTo: customerRelationSlug as any,
      required: false,
    }] : []),
    // Basic customer info fields (embedded)
    {
      name: 'customerInfo',
      type: 'group',
      admin: {
        description: customerRelationSlug && customerInfoExtractor
          ? 'Customer billing information (auto-populated when a customer is selected; an invoice without a customer keeps the name and email it was created with)'
          : 'Customer billing information',
        readOnly: !!(customerRelationSlug && customerInfoExtractor),
      },
      fields: [
        {
          name: 'name',
          type: 'text',
          admin: {
            description: 'Customer name',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'email',
          type: 'email',
          admin: {
            description: 'Customer email address',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'phone',
          type: 'text',
          admin: {
            description: 'Customer phone number',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'company',
          type: 'text',
          admin: {
            description: 'Company name (optional)',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'taxId',
          type: 'text',
          admin: {
            description: 'Tax ID or VAT number',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
      ],
    },
    {
      name: 'billingAddress',
      type: 'group',
      admin: {
        description: customerRelationSlug && customerInfoExtractor
          ? 'Billing address (auto-populated when a customer is selected)'
          : 'Billing address',
        readOnly: !!(customerRelationSlug && customerInfoExtractor),
      },
      fields: [
        {
          name: 'line1',
          type: 'text',
          admin: {
            description: 'Address line 1',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'line2',
          type: 'text',
          admin: {
            description: 'Address line 2',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'city',
          type: 'text',
          admin: {
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'state',
          type: 'text',
          admin: {
            description: 'State or province',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
        },
        {
          name: 'postalCode',
          type: 'text',
          admin: {
            description: 'Postal or ZIP code',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          required: customerSnapshotRequired,
        },
        {
          name: 'country',
          type: 'text',
          admin: {
            description: 'Country code (e.g., US, GB)',
            readOnly: !!(customerRelationSlug && customerInfoExtractor),
          },
          maxLength: 2,
          required: customerSnapshotRequired,
        },
      ],
    },
    {
      name: 'status',
      type: 'select',
      admin: {
        position: 'sidebar',
      },
      defaultValue: 'draft',
      options: [
        { label: 'Draft', value: 'draft' },
        { label: 'Open', value: 'open' },
        { label: 'Paid', value: 'paid' },
        { label: 'Void', value: 'void' },
        { label: 'Uncollectible', value: 'uncollectible' },
      ],
      required: true,
    },
    {
      name: 'currency',
      type: 'text',
      admin: {
        description: 'ISO 4217 currency code (e.g., USD, EUR)',
      },
      defaultValue: 'USD',
      maxLength: 3,
      required: true,
    },
    {
      name: 'items',
      type: 'array',
      admin: {
        // Custom row labeling can be added here when needed
      },
      fields: [
        {
          name: 'description',
          type: 'text',
          admin: {
            width: '40%',
          },
          required: true,
        },
        {
          name: 'quantity',
          type: 'number',
          admin: {
            width: '15%',
          },
          defaultValue: 1,
          min: 1,
          required: true,
        },
        {
          name: 'unitAmount',
          type: 'number',
          admin: {
            description: 'Amount in cents',
            width: '20%',
          },
          min: 0,
          required: true,
        },
        {
          name: 'totalAmount',
          type: 'number',
          admin: {
            description: 'Calculated: quantity × unitAmount',
            readOnly: true,
            width: '20%',
          },
        },
        {
          name: 'taxCategory',
          type: 'text',
          admin: {
            description: 'Key of a tax category from the plugin options. Sets the rate, label and reason of this line',
            width: '25%',
          },
        },
        {
          name: 'taxRate',
          type: 'number',
          admin: {
            description: 'Tax rate in percent, for a line without a category. With a category: the rate that was applied',
            width: '25%',
          },
          max: 100,
          min: 0,
        },
        {
          name: 'taxLabel',
          type: 'text',
          admin: {
            description: 'What the invoice prints for this rate',
            width: '25%',
          },
        },
        {
          name: 'taxReason',
          type: 'text',
          admin: {
            description: 'Why no tax is charged (reverse charge, export, exempt)',
            width: '25%',
          },
        },
      ],
      minRows: 1,
      required: true,
    },
    {
      name: 'pricesIncludeTax',
      type: 'checkbox',
      admin: {
        description: 'The unit amounts and the discount include tax. The net amounts are then derived from them',
      },
      defaultValue: false,
    },
    {
      name: 'subtotal',
      type: 'number',
      admin: {
        description: 'Sum of all line items',
        readOnly: true,
      },
    },
    {
      name: 'discountAmount',
      type: 'number',
      admin: {
        description: 'Discount in cents, subtracted from the subtotal. Cannot exceed the subtotal',
      },
      defaultValue: 0,
      min: 0,
    },
    {
      name: 'taxAmount',
      type: 'number',
      admin: {
        description: 'Tax amount in cents. Calculated when lines have a tax rate; a figure filled in here replaces the calculated tax',
      },
      // The default is the one the column has had since before tax was calculated. It stays
      // because a changed column default makes Drizzle rebuild the whole `invoices` table on
      // SQLite, and that rebuild fails for a host upgrading from 0.16.0 (it copies columns the
      // old table does not have yet). The database keeps the default; Payload never gets to
      // apply it, see the hook below.
      defaultValue: 0,
      hooks: {
        beforeValidate: [
          // Tells an invoice that leaves the tax to the plugin from one whose host says the
          // tax is 0. Payload fills a field the caller did not send with its default before
          // the collection's hook runs, and the two would then look the same. A field hook
          // still sees that nothing was sent (`siblingData` holds the raw input), and by
          // returning `null` it keeps the default out: the collection hook reads `null` as
          // "no figure from the host" and stores the calculated tax, or 0 without rates.
          // Only on create and only when there is no source document: an update gets the
          // stored figure, and a duplicate the figure of the invoice it copies.
          ({ operation, previousValue, siblingData, value }) =>
            operation === 'create' && siblingData.taxAmount === undefined && previousValue === undefined
              ? null
              : value,
        ],
      },
    },
    {
      name: 'taxOverridden',
      type: 'checkbox',
      admin: {
        description: 'The tax amount was filled in by hand and replaces the calculated tax. Untick to calculate it from the lines again',
      },
      defaultValue: false,
    },
    taxBreakdownField('Net and tax per tax category or rate, after discount. Calculated from the lines; empty when no line has a rate or the tax amount was filled in by hand'),
    {
      name: 'amount',
      type: 'number',
      admin: {
        description: 'Total amount: subtotal − discount + tax, or subtotal − discount when the prices include tax',
        readOnly: true,
      },
    },
    {
      name: 'issuedAt',
      type: 'date',
      admin: {
        date: {
          pickerAppearance: 'dayOnly',
        },
        description: numbering?.assign === 'finalize'
          ? 'Date of issue. Set when the invoice leaves the draft status and gets its number, unless filled in'
          : 'Date of issue. Set when the invoice is created, unless filled in',
      },
    },
    {
      name: 'dueDate',
      type: 'date',
      admin: {
        date: {
          pickerAppearance: 'dayOnly',
        },
      },
    },
    {
      name: 'paidAt',
      type: 'date',
      admin: {
        // Also shown on an invoice that is not `paid` but has a value: a void or uncollectible
        // invoice that a payment arrived for keeps its status and records the money here.
        condition: (data) => data.status === 'paid' || !!data.paidAt,
        description: 'When the invoice was paid, or when a payment arrived for an invoice that was already void or uncollectible',
        readOnly: true,
      },
    },
    {
      name: 'payment',
      type: 'relationship',
      admin: {
        // Staff have to see the payment on a closed invoice to refund it or reopen the invoice
        condition: (data) => data.status === 'paid' || !!data.payment,
        description: 'The payment that paid the invoice. On a void or uncollectible invoice: a payment that arrived after the invoice was closed',
        position: 'sidebar',
      },
      relationTo: paymentsSlug,
    },
    {
      name: 'notes',
      type: 'textarea',
      admin: {
        description: 'Internal notes',
      },
    },
    {
      name: 'customerNotes',
      type: 'textarea',
      admin: {
        description:
          'Text for the customer, printed on the invoice PDF under the totals. Empty: the text of the invoicePdf.notes option.',
      },
    },
    {
      name: 'metadata',
      type: 'json',
      admin: {
        description: 'Additional invoice metadata',
      },
    },
  ]

  const baseConfig: CollectionConfig = {
    slug: invoicesSlug,
    access: resolveAccess(pluginConfig.collections?.invoices),
    admin: {
      defaultColumns: ['number', 'customerInfo.name', 'status', 'amount', 'currency', 'dueDate'],
      group: 'Billing',
      useAsTitle: 'number',
    },
    // The PDF endpoint exists only with the `invoicePdf` option, and not with `endpoint: false`.
    ...(pluginConfig.invoicePdf && (pluginConfig.invoicePdf === true || pluginConfig.invoicePdf.endpoint !== false)
      ? { endpoints: [invoicePdfEndpoint(pluginConfig, invoicesSlug)] }
      : {}),
    fields,
    hooks: {
      afterChange: [
        async ({ doc, operation, req }) => {
          const logger = createContextLogger(req.payload, 'Invoices Collection')

          if (operation === 'create') {
            logger.info(`Invoice created: ${doc.number}`)

            // If invoice has a linked payment, update the payment to link back to this invoice.
            // Creating the invoice locks the payment row until this request's transaction ends
            // (the invoice points at it), so the payment is updated inside that transaction.
            if (doc.payment) {
              const paymentId = typeof doc.payment === 'object' ? doc.payment.id : doc.payment
              await runHookSideEffect(req, async () => {
                // Only a database without foreign keys stores an invoice that points at a missing
                // payment. There is no payment to link back then, and the invoice is kept.
                if (!(await findSideEffectTarget(req, paymentsSlug, paymentId))) {
                  logger.warn(`Invoice ${doc.id} points at payment ${paymentId}, which does not exist; no payment was linked back`)
                  return
                }
                logger.info(`Linking payment ${paymentId} back to invoice ${doc.id}`)

                await req.payload.update({
                  // The payments slug is configurable: without generated types CollectionSlug is plain string
                  // and the cast looks redundant to ESLint, but tsc needs it when the host app has generated types
                  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
                  collection: paymentsSlug as CollectionSlug,
                  id: paymentId,
                  data: {
                    invoice: doc.id,
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  } as any,
                  req,
                })

                logger.info(`Payment ${paymentId} linked to invoice ${doc.id}`)
              }, (error) => logger.error(`Failed to link payment to invoice: ${String(error)}`))
            }
          }

          // An invoice that is marked paid does not change its linked payment. Whether that
          // payment was collected is for its provider to say (webhook or sync) or for an explicit
          // update of the payment: an invoice can be settled by hand, for example by a bank
          // transfer, while the provider payment was never paid and must not become refundable.
        },
      ] satisfies CollectionAfterChangeHook<Invoice>[],
      beforeChange: [
        async ({ data, operation, req, originalDoc }) => {
          // Sync customer info from relationship if extractor is provided
          if (customerRelationSlug && customerInfoExtractor && data.customer) {
            // Check if customer changed or this is a new invoice
            const customerChanged = operation === 'create' ||
              (originalDoc && originalDoc.customer !== data.customer)

            if (customerChanged) {
              // A customer id that matches no document is the caller's to correct, so it is
              // refused with the reason. `disableErrors` returns null for it instead of
              // throwing NotFound, which keeps this case apart from an extractor that throws.
              const customer: unknown = await req.payload.findByID({
                collection: customerRelationSlug as never,
                disableErrors: true,
                id: data.customer as never,
                req,
              })
              if (!customer) {
                throw refusal('The selected customer does not exist', { path: 'customer' })
              }

              try {
                // Awaited, so an extractor may be async. A promise read as the result has none
                // of the fields, and the invoice would be stored with an empty customer
                // snapshot and no error. A plain object passes through `await` unchanged.
                const extractedInfo = await customerInfoExtractor(customer)

                // Update the invoice data with extracted info
                data.customerInfo = {
                  name: extractedInfo.name,
                  email: extractedInfo.email,
                  phone: extractedInfo.phone,
                  company: extractedInfo.company,
                  taxId: extractedInfo.taxId,
                }

                if (extractedInfo.billingAddress) {
                  data.billingAddress = extractedInfo.billingAddress
                }
              } catch (error) {
                // A throwing extractor is a fault in the host's code, not in the request: the
                // cause goes to the log and the request fails without details (HTTP 500).
                const logger = createContextLogger(req.payload, 'Invoices Collection')
                logger.error(`Failed to extract customer info: ${String(error)}`)
                throw new Error('Failed to extract customer information')
              }
            }
          }

          if (operation === 'create') {
            // Normalize and validate the ISO 4217 currency code
            if (data.currency) {
              data.currency = data.currency.toUpperCase()
              if (!isValidCurrencyCode(data.currency)) {
                throw refusal('Currency must be a valid ISO 4217 code', { path: 'currency' })
              }
            }

            // A draft has not been issued yet when numbers are assigned on finalizing: it gets
            // a placeholder now, and its number and date of issue when it leaves `draft`.
            const staysUnissued = numbering?.assign === 'finalize' && data.status === 'draft'

            // The date of issue decides the year, and with it the series, so it is settled
            // before the number is drawn. A date the caller passed is kept.
            if (!staysUnissued && !data.issuedAt) {
              data.issuedAt = new Date().toISOString()
            }

            // Generate the invoice number if none was provided (a blank one counts as not
            // provided). The `number` field's validator relies on this running first: it rejects
            // an empty number. A number the caller passed is left alone and does not move the
            // counter: when it is in use, the unique index reports that on the field.
            if (!data.number?.trim()) {
              if (!numbering) {
                data.number = await drawTimestampNumber(req, generateInvoiceNumber)
              } else if (staysUnissued) {
                data.number = await drawTimestampNumber(req, generateDraftPlaceholder)
              } else {
                data.number = await drawInvoiceNumber(req, {
                  date: new Date(data.issuedAt as string),
                  invoice: data,
                  invoicesSlug,
                  numbering,
                  sequencesSlug,
                })
              }
            }

            // Set due date if not provided (30 days from now)
            if (!data.dueDate) {
              const dueDate = new Date()
              dueDate.setDate(dueDate.getDate() + 30)
              data.dueDate = dueDate.toISOString()
            }
          }

          // With numbers assigned on finalizing, a draft that moves to another status is issued
          // here: its placeholder is replaced by the next number of the series. The check is on
          // the placeholder and not on the old status alone, so an invoice that already has a
          // number (given by the caller, or from before the option was set) keeps it.
          if (operation === 'update' && numbering?.assign === 'finalize') {
            const status = data.status ?? originalDoc?.status
            const number = data.number ?? originalDoc?.number
            if (status && status !== 'draft' && isDraftPlaceholder(number)) {
              const issuedAt = data.issuedAt ?? originalDoc?.issuedAt ?? new Date().toISOString()
              data.issuedAt = issuedAt
              data.number = await drawInvoiceNumber(req, {
                date: new Date(issuedAt),
                invoice: { ...originalDoc, ...data },
                invoicesSlug,
                numbering,
                sequencesSlug,
              })
            }
          }

          // Set paid date when status changes to paid
          if (data.status === 'paid' && !data.paidAt) {
            data.paidAt = new Date().toISOString()
          }
        },
      ] satisfies CollectionBeforeChangeHook<Invoice>[],
      beforeOperation: [
        async ({ args, operation, req }) => {
          // On MongoDB with transactions, requests that will draw a number from the series take
          // turns, and they have to line up before their transaction runs its first operation
          // (see `holdSequenceTurn`). This hook is the one place that early. It cannot see the
          // stored invoice yet, so an update that sets a status other than `draft` lines up
          // even when the invoice turns out to have its number already; that costs a short
          // wait and nothing else.
          if (!numbering) {
            return args
          }
          const data = (args as { data?: Partial<Invoice> }).data
          const drawsOnCreate =
            operation === 'create' &&
            !data?.number?.trim() &&
            (numbering.assign === 'create' || (data?.status ?? 'draft') !== 'draft')
          const drawsOnUpdate =
            operation === 'update' && numbering.assign === 'finalize' && !!data?.status && data.status !== 'draft'
          if (drawsOnCreate || drawsOnUpdate) {
            await holdSequenceTurn(req, sequencesSlug, 'invoice-numbers')
          }
          return args
        },
      ] satisfies CollectionBeforeOperationHook[],
      beforeValidate: [
        ({ data, operation, originalDoc }) => {
          if (!data) {return}

          // With a customer collection an invoice is billed either to a customer record or to a
          // guest described by the snapshot alone. This holds with an extractor too: the extractor
          // only fills the snapshot when a customer is selected, so a host that sells to both
          // members and guests can still invoice a guest by supplying the name and email itself.
          if (customerRelationSlug &&
              !data.customer && (!data.customerInfo?.name || !data.customerInfo?.email)) {
            throw refusal('Either select a customer or provide customer information')
          }

          // If no customer collection, ensure customer info is provided
          if (!customerRelationSlug && (!data.customerInfo?.name || !data.customerInfo?.email)) {
            throw refusal('Customer name and email are required')
          }

          // The totals are calculated again whenever the write touches something they depend
          // on. An update that sends only some of those fields (a new discount, say) is
          // completed from the stored invoice, so the stored totals always agree with the
          // stored lines.
          const totalsFields = ['items', 'discountAmount', 'taxAmount', 'pricesIncludeTax', 'taxOverridden', 'taxBreakdown'] as const
          if (!totalsFields.some((field) => data[field] !== undefined)) {
            return
          }
          const storedItems = originalDoc?.items
          const sentItems = Array.isArray(data.items) ? data.items : undefined
          if (!sentItems && !Array.isArray(storedItems)) {
            // No lines at all: the `items` field's own `required` validation reports it.
            return
          }

          // Lines that are sent get their line total and their tax fields settled. Stored
          // lines that are not sent are used as they are.
          const items = sentItems
            ? resolveLineTax(
                sentItems.map((item) => ({ ...item, totalAmount: (item.quantity || 0) * (item.unitAmount || 0) })),
                storedItems,
                taxCategories,
              )
            : (storedItems ?? [])
          if (sentItems) {
            data.items = items
          }

          const subtotal = items.reduce((sum: number, item) => sum + (item.totalAmount || 0), 0)

          // A discount is one invoice-level figure, so the lines keep showing the undiscounted
          // prices and the invoice can print the discount as its own row. It may not exceed the
          // subtotal: a larger discount would turn the invoice into a credit, which no payment
          // provider can collect. A negative value is left to the field's `min: 0` validation,
          // which reports it as a field error.
          const discountAmount = (data.discountAmount !== undefined ? data.discountAmount : originalDoc?.discountAmount) || 0
          if (discountAmount > subtotal) {
            throw refusal('Discount cannot exceed the invoice subtotal', { path: 'discountAmount' })
          }

          // Whose figure the tax is. Without a rate on any line it is the host's, as it always
          // was. With rates the plugin calculates it, unless the host supplies a figure:
          // - on create, a `taxAmount` in the data is the host's figure;
          // - on update, a `taxAmount` that differs from the stored one is, and so is a stored
          //   figure that was the host's already. The admin panel sends every field back, so a
          //   `taxAmount` equal to the stored one says nothing.
          // Sending `taxAmount: null`, or unticking `taxOverridden`, returns to the calculated tax.
          const rated = items.some(hasTaxInfo)
          const storedTax = originalDoc?.taxAmount ?? null
          const sentTax = data.taxAmount
          let overridden: boolean
          if (operation === 'create') {
            overridden = typeof sentTax === 'number'
          } else if (sentTax === null || (data.taxOverridden === false && originalDoc?.taxOverridden === true)) {
            overridden = false
          } else if (typeof sentTax === 'number' && sentTax !== storedTax) {
            overridden = true
          } else {
            overridden = (data.taxOverridden ?? originalDoc?.taxOverridden) === true
          }
          const hostTax = typeof sentTax === 'number' ? sentTax : (storedTax ?? 0)

          const totals = calculateInvoiceTotals({
            discountAmount,
            lines: items.map((item) => ({
              amount: item.totalAmount || 0,
              taxCategory: item.taxCategory,
              taxLabel: item.taxLabel,
              taxRate: item.taxRate,
              taxReason: item.taxReason,
            })),
            pricesIncludeTax: (data.pricesIncludeTax !== undefined ? data.pricesIncludeTax : originalDoc?.pricesIncludeTax) === true,
            // Without rates the host's figure is the only tax there is.
            taxAmountOverride: !rated || overridden ? hostTax : undefined,
          })

          data.subtotal = totals.subtotal
          data.taxAmount = totals.taxAmount
          data.taxOverridden = rated && overridden
          data.taxBreakdown = totals.taxBreakdown
          data.amount = totals.amount
        },
      ] satisfies CollectionBeforeValidateHook<Invoice>[],
    },
    timestamps: true,
  }

  // Apply collection extension function if provided
  const collectionConfig = pluginConfig.collections?.invoices
  if (typeof collectionConfig === 'object' && collectionConfig.extend) {
    return collectionConfig.extend(baseConfig)
  }

  return baseConfig
}
