import type {
  CollectionAfterChangeHook,
  CollectionBeforeChangeHook,
  CollectionConfig,
  CollectionSlug,
  Field,
  FieldHook,
  Option,
  PayloadRequest,
} from 'payload'
import { deferUntilCommitted, getTransactionID } from '@xtr-dev/payload-tx'
import type { BillingPluginConfig} from '../plugin/config';
import { defaults } from '../plugin/config'
import { resolveAccess } from './access'
import { extractSlug } from '../plugin/utils'
import type { Invoice } from '../plugin/types/invoices'
import type { Payment } from '../plugin/types/payments'
import {
  forgetStartedPayment,
  reportStartedPaymentOnError,
  resolvePaymentProvider,
  validateNewPayment,
  watchForUnstoredPayment,
} from './hooks'
import { isValidCurrencyCode } from '../providers/currency'
import { assertProviderStatusStillApplies } from '../providers/utils'
import { createContextLogger } from '../utils/logger'
import { settleAgainWhenStale, settleInvoice } from '../utils/invoiceSettlement'
import { refusal } from '../utils/refusal'
import { answerWithStoredUpdatedAt, keepUpdatedAtMoving, mayUndoSettlement, noteSentUpdatedAt, refuseStaleSave, settlementKept } from '../utils/staleSave'
import { refuseNumberTextHook } from '../utils/numberText'
import { MAX_AMOUNT } from '../utils/tax'
import { redactProviderData } from '../utils/redactProviderData'
import { fillReturnToken, generateReturnToken } from '../utils/returnToken'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'
import { leaveUnchangedOut, sameDocument, sameJson } from '../utils/leaveUnchangedOut'
import { claimByUniqueText } from '../utils/sequence'
import { writeConflictAnswer } from '../utils/transientError'

/**
 * Field hook of the `refunds` join: takes a stored value out of the document being read.
 *
 * A join has nothing stored, but MongoDB keeps what an older schema wrote: up to 0.7.0 `refunds`
 * was a stored list of refund ids, and payment documents from then still hold that array.
 * Payload puts the join's result over it on a read that runs the join. Where no join runs (the
 * document an update or delete returns, a read with `joins: false`, GraphQL, which resolves the
 * join per field) the array reached Payload's relationship population, which expects a join
 * result (`{ docs }`) and threw `Cannot set properties of undefined (setting '0')`, so such a
 * payment could not be updated or deleted any more. A join result is never an array, so an
 * array here can only be that stored list; without it the field is absent, as on any payment.
 *
 * Only the document in memory changes: the stored array stays in the database until
 * `removeStoredPaymentRefunds` is run.
 */
const dropStoredRefundList: FieldHook = ({ field, siblingData, value }) => {
  if (Array.isArray(value) && field.name && siblingData) {
    delete siblingData[field.name]
  }
  return undefined
}

/**
 * Removes repeated values from the options of the `provider` select, keeping the last one.
 *
 * Before the plugin listed custom provider keys itself, a host had to append its key to the
 * field's options in `collections.payments.extend`. Such a config now holds the key twice: once
 * from the plugin and once from the host. A select with a repeated value cannot become a
 * Postgres enum type, so the host's server would fail to start after an upgrade. The host's
 * entry comes last and is the one kept, so a label the host chose stays.
 */
const withUniqueProviderOptions = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  fields: collection.fields.map((field) => {
    if (field.type !== 'select' || field.name !== 'provider') {
      return field
    }
    const valueOf = (option: Option) => (typeof option === 'string' ? option : option.value)
    const values = field.options.map(valueOf)
    return {
      ...field,
      options: field.options.filter((option, index) => values.lastIndexOf(valueOf(option)) === index),
    }
  }),
})

/** What refuses a new payment for an invoice, per invoice status. See {@link refuseSettledInvoice}. */
const INVOICE_REFUSALS: Partial<Record<Invoice['status'], (id: Invoice['id']) => string>> = {
  paid: (id) => `Invoice ${id} is already paid; another payment for it would charge the customer twice`,
  uncollectible: (id) =>
    `Invoice ${id} is uncollectible; set its status back to open before starting a payment for it`,
  void: (id) => `Invoice ${id} is void; set its status back to open before starting a payment for it`,
}

/**
 * Refuses a new payment whose invoice needs no payment any more, before the provider is called
 * for it.
 *
 * - A `paid` invoice has its money. A new payment for it puts a second checkout in front of the
 *   customer, and paying that one is a double payment the invoice cannot record.
 * - A `void` or `uncollectible` invoice was closed by the host on purpose. A payment that
 *   succeeds for it does not reopen it (it is only recorded, with a warning that tells the host
 *   to refund it or change the status), so starting one asks the customer for money the host has
 *   said it no longer wants. A host that does want it sets the invoice back to `open` first.
 *
 * Only a create is refused, because only a create starts a payment at the provider. An update
 * that links an existing payment to such an invoice is bookkeeping about money that has already
 * moved or not moved, and stays possible. An invoice that does not exist is left to Payload's
 * validation of the relationship.
 *
 * Two payments created while the invoice is still open both pass this check and can both be
 * paid; that case is reported through the `onDuplicatePayment` hook when the second succeeds.
 */
async function refuseSettledInvoice(
  req: PayloadRequest,
  invoicesSlug: CollectionSlug,
  linked: Payment['invoice'],
): Promise<void> {
  const invoiceId = typeof linked === 'object' && linked !== null ? linked.id : linked
  if (invoiceId === null || invoiceId === undefined || invoiceId === '') {
    return
  }
  const invoice = await findSideEffectTarget<Invoice>(req, invoicesSlug, invoiceId)
  const refuse = invoice?.status ? INVOICE_REFUSALS[invoice.status] : undefined
  if (invoice && refuse) {
    throw refusal(refuse(invoice.id), { path: 'invoice' })
  }
}

/**
 * Tells the host's `onDuplicatePayment` hook that `payment` succeeded for an invoice that
 * `paidById` had already paid.
 *
 * The hook is called after the request's transaction has committed, not inside it. A host is
 * expected to refund the payment or alert someone from the hook, and neither can be taken back:
 * when a later hook of the same request throws, the transaction is rolled back, the provider's
 * webhook is answered with an error and delivered again, and the payment succeeds a second time.
 * A hook called inside the transaction would then run twice for one double payment. After the
 * commit the status is stored, and a repeated webhook is a same-status write that does not come
 * here. On a database without transactions the status is stored already when this runs, so the
 * hook is called at once.
 *
 * An error the hook throws is logged with both payment ids and goes no further: the payment was
 * collected, and its status must not depend on the host's mail server. The hook is not called
 * again for that payment.
 */
async function reportDuplicatePayment(
  req: PayloadRequest,
  pluginConfig: BillingPluginConfig,
  paymentsSlug: CollectionSlug,
  payment: Payment,
  invoice: Invoice,
  paidById: Payment['id'],
): Promise<void> {
  const onDuplicatePayment = pluginConfig.hooks?.onDuplicatePayment
  if (!onDuplicatePayment) {
    return
  }
  const logger = createContextLogger(req.payload, 'Payments Collection')
  // Read inside the request: on a database without foreign keys the invoice can point at a
  // payment that was deleted, and the hook then gets `paidBy: null`.
  const paidBy = await findSideEffectTarget<Payment>(req, paymentsSlug, paidById)

  const call = async (callbackReq: PayloadRequest) => {
    try {
      await onDuplicatePayment({ invoice, paidBy, payload: req.payload, payment, req: callbackReq })
    } catch (error) {
      logger.error(
        `onDuplicatePayment hook failed for payment ${payment.id} (invoice ${invoice.id}, already paid by payment ${paidById}): ${error}`,
      )
    }
  }

  const deferral = await deferUntilCommitted(req.payload, req, call)
  if (deferral.status === 'no-transaction') {
    await call(req)
  } else if (deferral.status === 'transaction-ended') {
    logger.error(
      `onDuplicatePayment hook was not called for payment ${payment.id} (invoice ${invoice.id}, already paid by payment ${paidById}): ` +
      "the request's transaction ended before the payment was stored",
    )
  }
}

const PAYMENT_STATUS_OPTIONS = [
  { label: 'Pending', value: 'pending' },
  { label: 'Processing', value: 'processing' },
  { label: 'Succeeded', value: 'succeeded' },
  { label: 'Failed', value: 'failed' },
  { label: 'Canceled', value: 'canceled' },
  { label: 'Refunded', value: 'refunded' },
  { label: 'Partially Refunded', value: 'partially_refunded' },
]
const PAYMENT_STATUSES = PAYMENT_STATUS_OPTIONS.map((option) => option.value)

/** The payment statuses that say money was received, in full or with part or all of it refunded. */
const MONEY_RECEIVED: string[] = ['succeeded', 'partially_refunded', 'refunded']

export function createPaymentsCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  // Get slugs for relationships - these need to be determined before building fields
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)

  // The built-in providers are always options, also when they are not configured: on Postgres
  // the options are an enum type, and an option that came and went with the config would be a
  // schema change each time. A provider the host registered under a key of its own is added,
  // because a select only stores a value that is one of its options: without this a payment for
  // such a provider failed validation.
  const providerOptions: Option[] = [
    { label: 'Stripe', value: 'stripe' },
    { label: 'Mollie', value: 'mollie' },
    { label: 'Test', value: 'test' },
  ]
  for (const provider of pluginConfig.providers ?? []) {
    if (provider && !providerOptions.some((option) => typeof option === 'object' && option.value === provider.key)) {
      providerOptions.push({ label: provider.label ?? provider.key, value: provider.key })
    }
  }

  /**
   * The updates that were sent `status: 'succeeded'`, per request, by payment id: noted by the
   * `status` field's `beforeValidate` hook, which still sees what the caller sent, and read by
   * the `afterChange` hook. Such an update says "this payment was collected" whether or not
   * the payment already had that status, and the invoice is settled on that word either way.
   */
  const reportedSucceeded = new WeakMap<PayloadRequest, Set<string>>()

  const fields: Field[] = [
    {
      name: 'provider',
      type: 'select',
      admin: {
        position: 'sidebar',
      },
      options: providerOptions,
      required: true,
    },
    {
      name: 'providerId',
      type: 'text',
      admin: {
        description: 'The payment ID from the payment provider',
      },
      // What the provider reports about a payment (its id here, the status, its data, the
      // link to the invoice) arrives in requests of its own. A save of the payment form that
      // overlaps one of them read the payment before it, and would write the old values back:
      // a payment that has just succeeded would be pending again. Fields that a save leaves
      // as it read them are therefore not written (see `leaveUnchangedOut`).
      hooks: { beforeChange: [leaveUnchangedOut()] },
      label: 'Provider Payment ID',
      unique: true,
      index: true, // Ensure this field is indexed for webhook lookups
    },
    {
      name: 'status',
      type: 'select',
      admin: {
        position: 'sidebar',
      },
      options: PAYMENT_STATUS_OPTIONS,
      defaultValue: 'pending',
      hooks: {
        beforeChange: [leaveUnchangedOut()],
        beforeValidate: [
          // A save made from an older copy of the payment is refused as a whole.
          refuseStaleSave('payment'),
          // See `reportedSucceeded`. Noted anew by every update of the payment in a request.
          ({ operation, originalDoc, req, siblingData }) => {
            if (operation === 'update' && originalDoc) {
              const reported = reportedSucceeded.get(req) ?? new Set<string>()
              reportedSucceeded.set(req, reported)
              if (siblingData?.status === 'succeeded') {
                reported.add(String(originalDoc.id))
              } else {
                reported.delete(String(originalDoc.id))
              }
            }
            return undefined
          },
          // These statuses say that money was received (and what of it went back). An update
          // takes a payment out of them only when the caller decided that on the payment as
          // it is now, not when a client sends along the status it read earlier: a form that
          // was opened while the payment was pending would set a collected payment back.
          (args) => {
            const { operation, originalDoc, value } = args
            const stored: unknown = originalDoc?.status
            if (operation !== 'update' || typeof stored !== 'string' || !MONEY_RECEIVED.includes(stored)) {
              return undefined
            }
            if (typeof value !== 'string' || MONEY_RECEIVED.includes(value)) {
              return undefined
            }
            if (!mayUndoSettlement(args)) {
              throw settlementKept('payment', stored, `setting its status to ${value}`)
            }
            return undefined
          },
        ],
      },
      required: true,
      // What Payload checks for a required select, with one exception: an update that leaves
      // the status as it is does not write it and so has no value here.
      validate: (value: unknown, { operation }: { operation?: string }) => {
        if (value === undefined && operation === 'update') {
          return true
        }
        if (value === undefined || value === null || value === '') {
          return 'This field is required.'
        }
        return typeof value === 'string' && PAYMENT_STATUSES.includes(value) ? true : 'This field has an invalid selection'
      },
    },
    {
      name: 'amount',
      type: 'number',
      admin: {
        description: 'Amount in cents (e.g., 2000 = $20.00)',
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
      name: 'description',
      type: 'text',
      admin: {
        description: 'Payment description',
      },
    },
    {
      name: 'checkoutUrl',
      type: 'text',
      admin: {
        description: 'Checkout URL where user can complete payment (if applicable)',
        readOnly: true,
      },
    },
    {
      name: 'redirectUrl',
      type: 'text',
      admin: {
        description:
          'URL to redirect user after payment completion. {returnToken} is replaced with this payment\'s return token.',
      },
    },
    {
      name: 'returnToken',
      type: 'text',
      admin: {
        description:
          'Random token set by the plugin on create. Put {returnToken} in the redirect URL to get it back on your return page, then find the payment by it.',
        position: 'sidebar',
        readOnly: true,
      },
      index: true,
      // Sparse on MongoDB, and SQL allows many NULLs, so payments created before this field
      // existed (no token) do not collide.
      unique: true,
    },
    {
      name: 'invoice',
      type: 'relationship',
      admin: {
        position: 'sidebar',
      },
      hooks: {
        beforeChange: [leaveUnchangedOut(sameDocument)],
        beforeValidate: [
          // The link to the invoice is part of what a collected payment records: the invoice
          // points back at it as the payment that paid it. It is emptied under the same rule
          // as leaving the status (see `mayUndoSettlement`), so that a document sent back
          // from a copy made before the link existed does not take it away.
          (args) => {
            const { operation, originalDoc, value } = args
            const status: unknown = originalDoc?.status
            const linked: unknown = originalDoc?.invoice
            if (
              operation !== 'update' ||
              (value !== null && value !== '') ||
              linked === null ||
              linked === undefined ||
              typeof status !== 'string' ||
              !MONEY_RECEIVED.includes(status)
            ) {
              return undefined
            }
            if (!mayUndoSettlement(args)) {
              throw settlementKept('payment', status, 'removing its invoice')
            }
            return undefined
          },
        ],
      },
      relationTo: invoicesSlug,
    },
    {
      name: 'metadata',
      type: 'json',
      admin: {
        description: 'Additional metadata for the payment',
      },
    },
    {
      name: 'providerData',
      type: 'json',
      admin: {
        description: 'Raw data from the payment provider',
        readOnly: true,
      },
      hooks: { beforeChange: [leaveUnchangedOut(sameJson)] },
    },
    {
      // Not stored on the payment: Payload computes it on read from the refunds whose
      // `payment` field points here. A list kept on the payment had to be rewritten by a hook
      // on every refund, and two refunds saved at the same moment could each write back the
      // list they had read, losing the other's entry.
      name: 'refunds',
      type: 'join',
      admin: {
        defaultColumns: ['amount', 'currency', 'status', 'createdAt'],
        description: 'Refunds of this payment, oldest first',
      },
      collection: refundsSlug,
      defaultSort: 'createdAt',
      hooks: {
        afterRead: [dropStoredRefundList],
      },
      on: 'payment',
    },
    {
      name: 'version',
      type: 'number',
      defaultValue: 1,
      admin: {
        hidden: true, // Hide from admin UI to prevent manual tampering
      },
      hooks: { beforeChange: [leaveUnchangedOut()] },
      index: true, // Index for optimistic locking performance
    },
  ]

  // The top-level fields the plugin defines, to tell them from fields a host adds with `extend`.
  const pluginFieldNames = new Set(fields.flatMap((field) => ('name' in field ? [field.name] : [])))

  const beforeChange: CollectionBeforeChangeHook<Payment> = async ({ collection, context, data, operation, req, originalDoc }) => {
    // The amount is whole cents, and small enough for a number to hold exactly. Checked on
    // create and whenever an update changes it, here and not by the field: Payload's number
    // validation accepts fractions and `NaN` (which a string such as 'abc' has become by now),
    // and an amount above the maximum is stored on SQLite but can never be read back, which
    // makes every list of payments fail. An update that leaves the amount alone is not held
    // up by a figure an earlier version stored.
    const sentAmount: unknown = data.amount ?? null
    if (sentAmount !== null && (operation === 'create' || sentAmount !== originalDoc?.amount)) {
      if (!Number.isInteger(sentAmount)) {
        throw refusal('Amount must be an integer (in cents)', { path: 'amount' })
      }
      if ((sentAmount as number) > MAX_AMOUNT) {
        throw refusal(`Amount cannot exceed ${MAX_AMOUNT}`, { path: 'amount' })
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

      // The provider needs the return URL before the document has an id, so a random token
      // (stored on the payment) stands in for it in the URL. Always generated here, never
      // taken from the caller: a caller-chosen value could be guessable or reuse another
      // payment's token, and a return page trusts the token to identify one payment.
      data.returnToken = generateReturnToken()
      if (data.redirectUrl) {
        data.redirectUrl = fillReturnToken(data.redirectUrl, data)
      }

      const provider = resolvePaymentProvider(req.payload, data)

      // Everything that can refuse the document has to happen before the provider is called:
      // once it is called, a payment exists there that the customer can pay.
      await validateNewPayment({
        collection,
        context,
        data,
        ownHook: beforeChange as CollectionBeforeChangeHook,
        pluginFieldNames,
        req,
      })

      await refuseSettledInvoice(req, invoicesSlug, data.invoice)

      // Sync or async, and the provider fills in `data` itself (provider id, checkout URL).
      await provider.initPayment(req.payload, data)
      await watchForUnstoredPayment(req, data)
    }

    if (operation === 'update') {
      assertProviderStatusStillApplies(context, originalDoc?.status, data.status)
    }

    // The token is fixed once issued; an update cannot set, change or clear it. A payment
    // stored before the field existed has none, and for it the field is taken out of the
    // update instead of being written as null: MongoDB's unique index on the field is
    // sparse, which leaves out documents without the field but indexes an explicit null,
    // so the second such payment saved with a null would be refused as a duplicate.
    if (operation === 'update' && 'returnToken' in data) {
      if (originalDoc?.returnToken) {
        data.returnToken = originalDoc.returnToken
      } else {
        delete data.returnToken
      }
    }

    // Whatever is about to be stored as provider data (the provider's answer at creation, a
    // webhook's or a sync's status write, a host's own update) must not carry the payment's
    // return token or a Stripe client secret: `providerData` is JSON, which field access and
    // field rules cannot look into. Done here so that every provider and every write agrees.
    if (data.providerData) {
      const payment = operation === 'create' ? data : originalDoc
      data.providerData = redactProviderData(data.providerData, {
        provider: payment?.provider,
        returnToken: payment?.returnToken,
      })
    }

    // Auto-increment version for manual updates (not webhook updates)
    // Webhook updates handle their own versioning in updatePaymentStatus
    if (operation === 'update' && !data.version) {
      // If version is not being explicitly set (i.e., manual admin update),
      // increment it automatically
      const currentVersion = (originalDoc as Payment)?.version || 1
      data.version = currentVersion + 1
    }
  }

  const baseConfig: CollectionConfig = {
    slug: paymentsSlug,
    access: resolveAccess(pluginConfig.collections?.payments),
    admin: {
      defaultColumns: ['id', 'provider', 'status', 'amount', 'currency', 'createdAt'],
      group: 'Billing',
      useAsTitle: 'id',
    },
    fields,
    defaultPopulate: {
      id: true,
      provider: true,
      status: true,
      amount: true,
      currency: true,
      description: true,
      checkoutUrl: true,
      providerId: true,
      metadata: true,
      providerData: true,
    },
    hooks: {
      afterChange: [
        async (args) => {
          const { context, doc, operation, req, previousDoc } = args
          const logger = createContextLogger(req.payload, 'Payments Collection')

          await keepUpdatedAtMoving(paymentsSlug)(args as never)

          if (operation === 'create') {
            // The document is inserted, so the provider payment started for it is no longer
            // without one (see watchForUnstoredPayment).
            forgetStartedPayment(context)
          }

          const paymentSucceeded = doc.status === 'succeeded'
          const statusChanged = operation === 'update' && previousDoc && previousDoc.status !== doc.status
          // An update that says `succeeded` of a payment that already is: the provider's
          // message delivered again, a sync, or the same update sent a second time. The
          // invoice is looked at again all the same. It is normally settled by then and
          // nothing is written (see `settleInvoice`). When the earlier attempt to settle it
          // failed on a database without transactions (a hook of the host that threw after
          // the payment had been stored), this is what settles it after all.
          const reportedAgain = operation === 'update' && reportedSucceeded.get(req)?.delete(String(doc.id)) === true

          if (paymentSucceeded && (operation === 'create' || statusChanged || reportedAgain)) {
            // A payment that succeeds settles its linked invoice, provided it covers it.
            // `req` keeps the invoice update in this request's transaction, so the invoice
            // changes exactly when the payment's new status is committed.
            if (doc.invoice) {
              const invoiceId = typeof doc.invoice === 'object' ? doc.invoice.id : doc.invoice
              await runHookSideEffect(req, async () => {
                // The payment is paid whether or not its invoice still exists: a deleted invoice
                // leaves nothing to mark, and must not make the status update fail.
                // Another request can change the invoice's status at this moment (a form that
                // sets a draft to open, or voids the invoice). The payment's word counts all
                // the same, and it has to be judged by the invoice as that request left it.
                // On Postgres, in the request's transaction, the invoice's row is therefore
                // held first, which waits for such a request to finish, and the invoice is
                // read after that. Without a transaction the update below is refused when it
                // rests on a status the invoice no longer has, and is done again from a new
                // read. (On MongoDB the database ends one of the two requests.)
                const inTransaction = (await getTransactionID(req.payload, req)) !== undefined
                if (inTransaction && req.payload.db.name === 'postgres') {
                  await claimByUniqueText(req, { collection: invoicesSlug, field: 'id', read: 'status', value: invoiceId })
                }
                await settleAgainWhenStale(async () => {
                  const invoice = await findSideEffectTarget<Invoice>(req, invoicesSlug, invoiceId)
                  if (!invoice) {
                    logger.warn(`Payment ${doc.id} succeeded, but its invoice ${invoiceId} does not exist; no invoice was marked paid`)
                    return
                  }

                  // The payment keeps its `succeeded` status either way: that is what the provider
                  // collected. What it means for the invoice (paid, only recorded on an invoice
                  // that was closed, or nothing) is decided in one place for every route.
                  const settlement = settleInvoice(doc, invoice)
                  if (settlement.warning) {
                    logger.warn(settlement.warning)
                  }
                  // The host is told once about a double payment, when the second payment
                  // succeeds, and not again each time that payment is reported.
                  if (settlement.duplicateOf !== null && (operation === 'create' || statusChanged)) {
                    await reportDuplicatePayment(req, pluginConfig, paymentsSlug, doc, invoice, settlement.duplicateOf)
                  }
                  if (!settlement.data) {
                    return
                  }

                  await req.payload.update({
                    collection: invoicesSlug,
                    id: invoiceId,
                    // The id type differs per database (number or string), which the generated
                    // collection types of a host cannot express for a relationship written by id
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    data: settlement.data as any,
                    req,
                  })

                  logger.info(
                    settlement.data.status === 'paid'
                      ? `Payment ${doc.id} succeeded, invoice ${invoiceId} marked as paid`
                      : `Payment ${doc.id} succeeded, recorded on invoice ${invoiceId}`,
                  )
                }, inTransaction ? 'callers' : 'none')
              }, (error) =>
                logger.error(
                  `Failed to update invoice status: ${error}. Payment ${doc.id} is stored as succeeded; its invoice ${invoiceId} ` +
                    'is settled when the payment is reported or saved as succeeded again',
                ))
            }
          }
        },
      ] satisfies CollectionAfterChangeHook<Payment>[],
      afterOperation: [answerWithStoredUpdatedAt(paymentsSlug)],
      afterError: [
        // Payload calls this for a REST or GraphQL request on the collection that failed. On a
        // database without transactions it is the only place where a create that failed after
        // the provider call can still be noticed (see watchForUnstoredPayment).
        ({ context, req }) => {
          reportStartedPaymentOnError(req.payload, context)
        },
        // A save of a payment that MongoDB ended because the provider's report of the same
        // payment was written at that moment: nothing of it is stored, and a 503 that says to
        // send it again tells the caller more than Payload's 500.
        ({ error }) => writeConflictAnswer(error, 'payment'),
      ],
      beforeChange: [beforeChange] satisfies CollectionBeforeChangeHook<Payment>[],
      // Text in `amount` is judged as the caller sent it, before Payload reads it as a number.
      beforeOperation: [noteSentUpdatedAt, refuseNumberTextHook(['amount'])],
    },
    timestamps: true,
  }

  // Apply collection extension function if provided
  const collectionConfig = pluginConfig.collections?.payments
  if (typeof collectionConfig === 'object' && collectionConfig.extend) {
    return withUniqueProviderOptions(collectionConfig.extend(baseConfig))
  }

  return baseConfig
}
