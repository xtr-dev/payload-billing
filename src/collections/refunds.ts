import type { CollectionConfig, PayloadRequest } from 'payload'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { extractSlug } from '../plugin/utils'
import type { Invoice, Payment, Refund } from '../plugin/types/index'
import { randomUUID } from 'node:crypto'
import { RESERVING_STATUSES, updatePaymentRefundStatus, validateRefundRequest } from '../providers/refunds'
import { createContextLogger } from '../utils/logger'
import { isValidCurrencyCode } from '../providers/currency'
import { queueRefundJob } from '../plugin/jobs'
import { refusal } from '../utils/refusal'
import { hostDecides } from '../utils/staleSave'
import { sameDocument } from '../utils/leaveUnchangedOut'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'
import { calculateRefundTax, MAX_AMOUNT, rateUnits } from '../utils/tax'
import { requireWholeAmount } from '../utils/money'
import { refuseNumberTextHook } from '../utils/numberText'
import { holdRefundSplitTurn, passRefundSplitTurn } from '../utils/refundSplitTurn'
import { refundConflictAnswer } from '../utils/transientError'
import { taxBreakdownField, taxRateMessage } from './taxFields'

/**
 * Calls the host's refund callbacks for a status change. Runs as the last step of the refunds
 * collection's afterChange hook, after the plugin's own writes for the request, so a callback
 * that notifies someone is not reached when one of those writes fails the request. The request's
 * transaction is still open at that point: the callbacks get `req` and can join it.
 */
async function callRefundStatusCallbacks(
  req: PayloadRequest,
  pluginConfig: BillingPluginConfig,
  refund: Refund,
  previousStatus: Refund['status'] | null,
): Promise<void> {
  const logger = createContextLogger(req.payload, 'Refunds Collection')
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const paymentId = typeof refund.payment === 'object' ? refund.payment.id : refund.payment

  const hooks = pluginConfig.hooks
  const callbacks = [
    hooks?.onRefundStatusChange,
    refund.status === 'succeeded' ? hooks?.onRefundSucceeded : undefined,
    refund.status === 'failed' ? hooks?.onRefundFailed : undefined,
  ].filter((callback) => !!callback)
  if (callbacks.length === 0) {return}

  let payment: Payment | null = null
  await runHookSideEffect(
    req,
    async () => {
      // A refund can outlive its payment on a database without foreign keys; the callbacks
      // then get `payment: null`.
      payment = await findSideEffectTarget<Payment>(req, paymentsSlug, paymentId)
    },
    (error) => logger.error(`Failed to load payment ${paymentId} for refund hooks: ${error}`),
  )
  for (const callback of callbacks) {
    await runHookSideEffect(
      req,
      async () => {
        await callback({ payload: req.payload, payment, previousStatus, refund, req })
      },
      // A failing email must not undo a refund
      (error) => logger.error(`Refund hook failed for refund ${refund.id}: ${error}`),
    )
  }
}

export function createRefundsCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  // Get slugs for relationships - these need to be determined before building fields
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)

  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)

  /**
   * The tax split of a new refund of `amount` cents: its part of what the payment paid of the
   * invoice's tax, after the refunds of the same payment that came before it (see
   * `calculateRefundTax`). `null` when there is no invoice to follow: a payment without one,
   * or one that was deleted. The reads join the request's transaction. A payment or invoice
   * that cannot be read leaves the refund without a split; the refund itself is not refused
   * for it.
   */
  const refundTaxFromInvoice = async (req: PayloadRequest, paymentId: number | string, amount: number) => {
    const payment = (await req.payload.findByID({
      collection: paymentsSlug,
      depth: 0,
      disableErrors: true,
      id: paymentId,
      req,
    })) as null | Payment
    const linked = payment?.invoice
    // Depth 0 returns the id; a populated invoice is handled all the same.
    const invoiceId = typeof linked === 'object' && linked !== null ? linked.id : linked
    if (!payment || invoiceId === undefined || invoiceId === null) {
      return null
    }
    const invoice = (await req.payload.findByID({
      collection: invoicesSlug,
      depth: 0,
      disableErrors: true,
      id: invoiceId,
      req,
    })) as Invoice | null
    if (!invoice) {
      return null
    }
    // From here until this refund is stored, no other refund of the payment may calculate
    // its split: it would not see this one. See `holdRefundSplitTurn` for what that means
    // on each database.
    await holdRefundSplitTurn(req, paymentsSlug, payment.id)
    // The refunds that already took their part, oldest first. A refund that failed or was
    // canceled returned nothing, so its part is still there for this one. At most 1000 are
    // read, the bound the refundable-amount check uses too.
    const earlier = await req.payload.find({
      collection: refundsSlug,
      depth: 0,
      limit: 1000,
      pagination: false,
      req,
      sort: 'createdAt',
      where: { and: [{ payment: { equals: paymentId } }, { status: { in: RESERVING_STATUSES } }] },
    })
    return calculateRefundTax(amount, invoice, {
      // A refund stored by an older version can hold a figure this version refuses; such a
      // refund counts for nothing here instead of failing every later refund of the payment.
      earlierRefunds: (earlier.docs as Refund[]).map((refund) => ({
        amount: Number.isSafeInteger(refund.amount) && refund.amount > 0 ? refund.amount : 0,
        taxAmount: refund.taxAmount,
        taxBreakdown: refund.taxBreakdown,
      })),
      paymentAmount: Number.isSafeInteger(payment.amount) && payment.amount > 0 ? payment.amount : undefined,
    })
  }

  /**
   * Checks a tax split the caller supplies for a refund of `amount` cents, before it is
   * stored: whole cents that are not negative, rates the plugin can read, rows whose tax adds
   * up to `taxAmount`, and no more tax, and no more in the rows, than was refunded. With rows
   * and no `taxAmount`, the total is filled in as the sum of the rows.
   */
  const checkSuppliedSplit = (data: Partial<Refund>, amount: number) => {
    const sentTax: unknown = data.taxAmount ?? null
    const taxAmount = sentTax === null ? null : requireWholeAmount(sentTax, 'taxAmount')
    const rows: unknown[] = Array.isArray(data.taxBreakdown) ? data.taxBreakdown : []
    if (rows.length > 0) {
      let rowsTax = 0n
      let rowsTotal = 0n
      rows.forEach((raw, index) => {
        const row = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<NonNullable<Refund['taxBreakdown']>[number]>
        if (rateUnits(row.rate) === null) {
          throw refusal(taxRateMessage(row.rate), { path: `taxBreakdown.${index}.rate` })
        }
        const rowTax = BigInt(requireWholeAmount(row.taxAmount, `taxBreakdown.${index}.taxAmount`))
        rowsTax += rowTax
        rowsTotal += rowTax + BigInt(requireWholeAmount(row.netAmount, `taxBreakdown.${index}.netAmount`))
      })
      if (taxAmount === null) {
        if (rowsTax > BigInt(MAX_AMOUNT)) {
          throw refusal(`taxAmount cannot exceed ${MAX_AMOUNT}`, { path: 'taxAmount' })
        }
        data.taxAmount = Number(rowsTax)
      } else if (BigInt(taxAmount) !== rowsTax) {
        throw refusal(`taxAmount (${taxAmount}) must be the sum of the tax in taxBreakdown (${rowsTax})`, { path: 'taxAmount' })
      }
      if (rowsTotal > BigInt(amount)) {
        throw refusal(`The rows of taxBreakdown add up to ${rowsTotal}, more than the refund's amount of ${amount}`, {
          path: 'taxBreakdown',
        })
      }
    }
    if (typeof data.taxAmount === 'number' && data.taxAmount > amount) {
      throw refusal(`taxAmount (${data.taxAmount}) cannot exceed the refund's amount of ${amount}`, { path: 'taxAmount' })
    }
  }

  /** The figures of a split, to tell whether an update changes it. */
  const splitFigures = (refund: Partial<Refund> | undefined) =>
    JSON.stringify([
      refund?.taxAmount ?? null,
      (refund?.taxBreakdown ?? []).map((row) => [row.taxCategory ?? null, row.rate, row.netAmount, row.taxAmount]),
    ])

  const baseConfig: CollectionConfig = {
    slug: refundsSlug,
    access: resolveAccess(pluginConfig.collections?.refunds),
    admin: {
      defaultColumns: ['id', 'payment', 'amount', 'currency', 'status', 'createdAt'],
      group: 'Billing',
      useAsTitle: 'id',
    },
    fields: [
      {
        name: 'providerId',
        type: 'text',
        admin: {
          description:
            'The refund ID from the payment provider. Filled in when the provider accepts the refund; supply it to record a refund made elsewhere.',
          readOnly: false,
        },
        index: true,
        label: 'Provider Refund ID',
        unique: true,
      },
      {
        name: 'manual',
        type: 'checkbox',
        admin: {
          description:
            'Keep this refund as a record only: it is never sent to the payment provider or polled. Use it for refunds handled by hand, or to hold one back; untick it to let the refund sweep send it.',
          position: 'sidebar',
        },
        defaultValue: false,
        label: 'Manual (never send to the provider)',
      },
      {
        name: 'idempotencyKey',
        type: 'text',
        admin: {
          description: 'Sent to the provider so retrying this refund can never pay out twice',
          readOnly: true,
        },
        index: true,
        unique: true,
      },
      {
        name: 'failureReason',
        type: 'text',
        admin: {
          description: 'Why the provider failed or canceled the refund',
          readOnly: true,
        },
      },
      {
        name: 'payment',
        type: 'relationship',
        admin: {
          position: 'sidebar',
        },
        // The payment's `refunds` join and the refundable-amount checks look refunds up by
        // payment. The SQL adapters index a relationship column anyway; MongoDB only does when asked.
        hooks: {
          beforeValidate: [
            // The succeeded refunds of a payment decide its status, and that is worked out
            // when a refund's status changes, not when it moves. A refund moved to another
            // payment would leave the first payment marked refunded and count against what
            // the second can still return, so a caller of the API cannot move one.
            (args) => {
              const { operation, originalDoc, value } = args
              const stored: unknown = (originalDoc as Record<string, unknown> | undefined)?.payment
              if (operation !== 'update' || value === undefined || sameDocument(value, stored) || hostDecides(args)) {
                return undefined
              }
              throw refusal(
                'The payment of a refund cannot be changed through the API after it is created. Cancel this refund and create one for the other payment.',
                { path: 'payment' },
              )
            },
          ],
        },
        index: true,
        relationTo: paymentsSlug,
        required: true,
      },
      {
        name: 'status',
        type: 'select',
        admin: {
          position: 'sidebar',
        },
        options: [
          { label: 'Pending', value: 'pending' },
          { label: 'Processing', value: 'processing' },
          { label: 'Succeeded', value: 'succeeded' },
          { label: 'Failed', value: 'failed' },
          { label: 'Canceled', value: 'canceled' },
        ],
        defaultValue: 'pending',
        hooks: {
          beforeValidate: [
            // `succeeded` says the money went back, and the payment is marked refunded for it
            // (see the `afterChange` hook). The plugin stores it when the provider reports
            // the refund, and the host's own code may record a refund made another way. A
            // caller of the API (REST, GraphQL, the admin panel, the Local API with
            // `overrideAccess: false`) can neither store it nor take it away: nothing shows
            // that a provider paid anything, and taking it away would make a refunded payment
            // refundable a second time. Sending back the status the refund has is no change.
            (args) => {
              const { operation, originalDoc, value } = args
              const stored: unknown = operation === 'update' ? (originalDoc as Record<string, unknown> | undefined)?.status : undefined
              if (value === undefined || value === stored || hostDecides(args)) {
                return undefined
              }
              if (value === 'succeeded') {
                throw refusal(
                  'A refund cannot be set to succeeded through the API. That status says the money went back and marks the payment refunded. ' +
                    'The plugin stores it when the provider reports the refund. Record a refund made another way from your own code (Local API).',
                  { path: 'status' },
                )
              }
              if (stored === 'succeeded') {
                throw refusal(
                  'The status of a succeeded refund cannot be changed through the API, because it records money that went back. ' +
                    'Correct it from your own code (Local API) if it is wrong.',
                  { path: 'status' },
                )
              }
              return undefined
            },
          ],
        },
        required: true,
      },
      {
        name: 'amount',
        type: 'number',
        admin: {
          description: 'Refund amount in cents',
        },
        min: 1,
        required: true,
      },
      {
        name: 'currency',
        type: 'text',
        admin: {
          description: 'ISO 4217 currency code (e.g., USD, EUR)',
        },
        maxLength: 3,
        required: true,
      },
      {
        name: 'taxAmount',
        type: 'number',
        admin: {
          description: 'How much of the refunded amount is tax, in cents. Follows the proportions of the refunded invoice unless filled in',
        },
      },
      taxBreakdownField('The refunded amount per tax category or rate: net and tax. Follows the proportions of the refunded invoice unless supplied'),
      {
        name: 'reason',
        type: 'select',
        admin: {
          description: 'Reason for the refund',
        },
        options: [
          { label: 'Duplicate', value: 'duplicate' },
          { label: 'Fraudulent', value: 'fraudulent' },
          { label: 'Requested by Customer', value: 'requested_by_customer' },
          { label: 'Other', value: 'other' },
        ],
      },
      {
        name: 'description',
        type: 'textarea',
        admin: {
          description: 'Additional details about the refund',
        },
      },
      {
        name: 'metadata',
        type: 'json',
        admin: {
          description: 'Additional refund metadata',
        },
      },
      {
        name: 'providerData',
        type: 'json',
        admin: {
          description: 'Raw data from the payment provider',
          readOnly: true,
        },
      },
    ],
    hooks: {
      afterChange: [
        async ({ doc, operation, previousDoc, req }) => {
          // The refund is stored: the next refund of the payment may calculate its split.
          await passRefundSplitTurn(req)

          const logger = createContextLogger(req.payload, 'Refunds Collection')
          const paymentId = typeof doc.payment === 'object' ? doc.payment.id : doc.payment
          const previousStatus: Refund['status'] | null = operation === 'create' ? null : (previousDoc?.status ?? null)
          const statusChanged = previousStatus !== doc.status

          // Refunded / partially_refunded on the payment follows from the succeeded refunds.
          // `req` puts the reads and the payment update in this request's transaction: only
          // there is the refund being saved visible, and the payment row is locked by it.
          if (statusChanged && (doc.status === 'succeeded' || previousStatus === 'succeeded')) {
            await runHookSideEffect(
              req,
              () => updatePaymentRefundStatus(req.payload, pluginConfig, paymentId, req),
              (error) => logger.error(`Failed to update payment ${paymentId} refund status: ${error}`),
            )
          }
          // A new reservation, or one released by clearing `manual`, goes to the refund job
          if (operation === 'create' || (previousDoc?.manual && !doc.manual)) {
            await queueRefundJob(req, pluginConfig, doc as Refund)
          }
          if (operation === 'create') {
            // Debug for the same reason as `Invoice created`: one line per document is noise.
            logger.debug(`Refund created: ${doc.id} for payment: ${paymentId}`)
          }
          if (statusChanged) {
            await callRefundStatusCallbacks(req, pluginConfig, doc as Refund, previousStatus)
          }
        },
      ],
      // Payload calls this for a REST or GraphQL request on the collection that failed. A
      // request the database ended because another one wrote the same payment or refund at
      // that moment is answered with a 503 that says to try again, not with a 500.
      afterError: [({ error }) => refundConflictAnswer(error)],
      beforeChange: [
        async ({ data, operation, originalDoc, req }) => {
          // The split's rows have to be a list. Payload's array field takes a number as a
          // count of rows, and the checks below read the rows.
          const sentRows: unknown = data.taxBreakdown
          if (sentRows !== undefined && sentRows !== null && !Array.isArray(sentRows)) {
            throw refusal('taxBreakdown must be a list of rows', { path: 'taxBreakdown' })
          }

          if (operation === 'update' && originalDoc) {
            // What a refund returned does not change once it is recorded: a provider reports a
            // refund's amount once, and the plugin's own updates only move its status. The tax
            // split was settled for this amount when the refund was created, and the split of
            // every later refund of the payment counts on it, so a changed amount would leave
            // all of them wrong. A correction is a new refund, or this one canceled.
            if (data.amount !== undefined && data.amount !== originalDoc.amount) {
              throw refusal('The amount of a refund cannot be changed after it is created', { path: 'amount' })
            }
            // A split the caller changes is checked like one passed on create. An update that
            // leaves it alone (a status change from the provider) is not checked again.
            if (splitFigures(data) !== splitFigures(originalDoc as Partial<Refund>)) {
              checkSuppliedSplit(data, originalDoc.amount)
            }
          }

          if (operation === 'create') {
            // The amount is whole cents, and small enough for a number to hold exactly. The
            // field's own validation accepts fractions and `NaN` (which a string such as
            // 'abc' has become by now), and SQLite cannot return a stored amount above the
            // maximum, so this is refused here, before anything is written.
            const sentAmount: unknown = data.amount ?? null
            if (sentAmount !== null && !Number.isInteger(sentAmount)) {
              throw refusal('Amount must be an integer (in cents)', { path: 'amount' })
            }
            if (sentAmount !== null && (sentAmount as number) > MAX_AMOUNT) {
              throw refusal(`Amount cannot exceed ${MAX_AMOUNT}`, { path: 'amount' })
            }

            // Normalize and validate the ISO 4217 currency code
            if (data.currency) {
              data.currency = data.currency.toUpperCase()
              if (!isValidCurrencyCode(data.currency)) {
                throw refusal('Currency must be a valid ISO 4217 code', { path: 'currency' })
              }
            }

            // No provider refund yet: this document is a reservation. Reject what clearly cannot
            // be refunded now, including a refund the plugin would have to send through a
            // provider that cannot issue refunds (`data.manual` exempts a record kept by hand);
            // the provider is called later by processRefund (refundPayment does both, and with
            // refundJobs on afterChange queues a job for it), because the race-safe re-check
            // must run after this reservation has committed.
            //
            // A refund sent without a payment is left to the `payment` field's own `required`
            // validation, which runs after this hook and answers with a field error. Looking
            // up a payment id that is not there would fail first, with an error that names
            // no field.
            const paymentId = typeof data.payment === 'object' && data.payment !== null ? data.payment.id : data.payment
            if (!data.providerId && paymentId !== undefined && paymentId !== null) {
              const payment = (await req.payload.findByID({
                collection: paymentsSlug,
                depth: 0,
                id: paymentId,
                req,
              })) as Payment
              const { amount, currency } = await validateRefundRequest(req.payload, pluginConfig, payment, data, req)
              data.amount = amount
              data.currency = currency
              data.idempotencyKey = data.idempotencyKey || randomUUID()
              data.status = data.status || 'pending'
            }

            // The refund's tax split: how much of the refunded amount is tax, per rate. A
            // split the caller passed is checked and kept. Otherwise it follows the invoice
            // the payment paid; a payment without an invoice has nothing to follow, and the
            // fields stay empty. It is settled here, once: the amount of a refund cannot be
            // changed after it is created. An amount below 1 is left to the field's `min`
            // validation, which runs after this hook.
            const amount = data.amount
            if (typeof amount === 'number' && amount >= 1) {
              if ((data.taxAmount !== undefined && data.taxAmount !== null) || (Array.isArray(data.taxBreakdown) && data.taxBreakdown.length > 0)) {
                checkSuppliedSplit(data, amount)
              } else if (paymentId !== undefined && paymentId !== null) {
                try {
                  const split = await refundTaxFromInvoice(req, paymentId, amount)
                  if (split) {
                    data.taxAmount = split.taxAmount
                    data.taxBreakdown = split.taxBreakdown
                  }
                } catch (error) {
                  // Nothing will be stored, so the next refund of the payment need not wait.
                  await passRefundSplitTurn(req)
                  throw error
                }
              }
            }
          }
        },
      ],
      // Text in a figure is judged as the caller sent it, before Payload reads it as a number.
      beforeOperation: [
        refuseNumberTextHook(['amount', 'taxAmount', 'taxBreakdown.*.rate', 'taxBreakdown.*.netAmount', 'taxBreakdown.*.taxAmount']),
      ],
    },
    timestamps: true,
  }

  // Apply collection extension function if provided
  const collectionConfig = pluginConfig.collections?.refunds
  if (typeof collectionConfig === 'object' && collectionConfig.extend) {
    return collectionConfig.extend(baseConfig)
  }

  return baseConfig
}
