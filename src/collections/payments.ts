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
import { sumSucceededRefunds } from '../providers/refunds'
import { assertProviderStatusStillApplies, isProviderStatusWrite } from '../providers/utils'
import { createContextLogger } from '../utils/logger'
import { settleAgainWhenStale, settleInvoice } from '../utils/invoiceSettlement'
import { refusal } from '../utils/refusal'
import { answerWithStoredDocument, hostDecides, keepUpdatedAtMoving, mayUndoSettlement, noteSentUpdatedAt, refuseStaleSave, refuseWhenStale, settlementKept } from '../utils/staleSave'
import { refuseNumberTextHook } from '../utils/numberText'
import { MAX_AMOUNT } from '../utils/tax'
import { redactProviderData } from '../utils/redactProviderData'
import { fillReturnToken, generateReturnToken } from '../utils/returnToken'
import { findSideEffectTarget, runHookSideEffect } from '../utils/sideEffect'
import { leaveUnchangedOut, sameDocument, sameJson } from '../utils/leaveUnchangedOut'
import { refuseLinkCallerMayNotMake } from '../utils/linkAccess'
import { keepLinkCounterOutOfDocuments, LINK_COUNTER, paymentLinks } from '../utils/paymentLink'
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
 * that links an existing payment to such an invoice is bookkeeping and is not judged here (a
 * payment that has collected its money keeps its invoice for callers of the API, see the
 * `invoice` field). An invoice that does not exist is left to Payload's validation of the
 * relationship.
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

/**
 * Refuses `recurring` from a caller of the API (REST, GraphQL, the admin panel, the Local API
 * with `overrideAccess: false`) when it differs from what is stored.
 */
const refuseRecurringFromApi: FieldHook = ({ originalDoc, overrideAccess, value }) => {
  if (overrideAccess === true) {
    return value
  }
  const comparable = (recurring: unknown) => {
    const record = (typeof recurring === 'object' && recurring !== null ? recurring : {}) as Record<string, unknown>
    return JSON.stringify(['mode', 'customerId', 'mandateId'].map((key) => record[key] ?? null))
  }
  if (comparable(value) !== comparable((originalDoc as Payment | undefined)?.recurring)) {
    throw refusal("recurring is set by the host's own code only", { path: 'recurring' })
  }
  return value
}

export function createPaymentsCollection(pluginConfig: BillingPluginConfig): CollectionConfig {
  // Get slugs for relationships - these need to be determined before building fields
  const invoicesSlug = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)

  // What keeps a payment with one invoice, see `paymentLinks`.
  const links = paymentLinks({ invoicesSlug, paymentsSlug })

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
   * The refusal for a caller of the API who changes what a collected payment records: the
   * invoice it was collected for, or the amount that was collected. Both are facts about money
   * that has moved. An invoice points back at the payment that paid it, so a payment moved to
   * another invoice would leave the first invoice paid by a payment that says it belongs to
   * the second; a raised amount would make the payment cover an invoice it never paid.
   *
   * Having the payment's current `updatedAt` does not help here, unlike for leaving a status:
   * the admin panel's form sends the current `updatedAt` with every save, so it would let any
   * save through. The host's own code can make the correction (see `hostDecides`).
   */
  const collectedPaymentKeeps = (status: string, what: string, path: string) =>
    refusal(
      `The ${what} of a ${status} payment cannot be changed through the API, because it records money that was collected. ` +
        'Correct it from your own code (Local API) if it is wrong.',
      { path },
    )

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
              throw settlementKept('payment', stored, `setting its status to ${value}`, args)
            }
            return undefined
          },
          // `refunded` and `partially_refunded` follow from the payment's refunds. A caller of
          // the API cannot set such a payment back to `succeeded` while any refund of it went
          // through: the payment would say that all of the money is there, and the change of
          // status would mark its invoice paid again, with money that has gone back to the
          // customer in part or in full. Refunds that failed or were canceled do not count,
          // so a payment whose only refund did not go through can be corrected.
          async (args) => {
            const { operation, originalDoc, req, value } = args
            const stored: unknown = originalDoc?.status
            if (operation !== 'update' || value !== 'succeeded' || (stored !== 'refunded' && stored !== 'partially_refunded') || hostDecides(args)) {
              return undefined
            }
            refuseWhenStale('payment', args)
            const amount: unknown = originalDoc?.amount
            const refunded = await sumSucceededRefunds(req.payload, pluginConfig, originalDoc?.id as Payment['id'], req)
            if (refunded > 0) {
              throw refusal(
                `This payment cannot be set back to succeeded, because refunds of it went through. They add up to ${refunded} of its amount of ${String(amount)}.`,
                { path: 'status' },
              )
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
      hooks: {
        beforeValidate: [
          // The amount of a collected payment is what was collected (see `collectedPaymentKeeps`).
          // Sending back the amount it has is no change: the admin panel's form sends every field.
          (args) => {
            const { operation, originalDoc, value } = args
            const status: unknown = originalDoc?.status
            if (
              operation !== 'update' ||
              typeof value !== 'number' ||
              value === originalDoc?.amount ||
              typeof status !== 'string' ||
              !MONEY_RECEIVED.includes(status) ||
              hostDecides(args)
            ) {
              return undefined
            }
            refuseWhenStale('payment', args)
            throw collectedPaymentKeeps(status, 'amount', 'amount')
          },
        ],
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
        // A change of the invoice is one conditional statement of its own, so that of two
        // requests that link the payment at the same moment the database lets one through.
        beforeChange: [leaveUnchangedOut(sameDocument), links.paymentPointsElsewhere],
        beforeValidate: [
          // The link to the invoice is part of what a collected payment records: the invoice
          // points back at it as the payment that paid it. It is emptied under the same rule
          // as leaving the status (see `mayUndoSettlement`), so that a document sent back
          // from a copy made before the link existed does not take it away.
          //
          // Pointing the payment at another invoice, or at an invoice when it had none, is
          // not open to a caller of the API at all (see `collectedPaymentKeeps`). Sending
          // back the invoice it has is no change.
          (args) => {
            const { operation, originalDoc, value } = args
            const status: unknown = originalDoc?.status
            const linked: unknown = originalDoc?.invoice
            if (operation !== 'update' || value === undefined || typeof status !== 'string' || !MONEY_RECEIVED.includes(status)) {
              return undefined
            }
            if (sameDocument(value, linked)) {
              return undefined
            }
            refuseWhenStale('payment', args)
            if (value === null || value === '') {
              if (!mayUndoSettlement(args)) {
                throw settlementKept('payment', status, 'removing its invoice', args)
              }
              return undefined
            }
            if (!hostDecides(args)) {
              throw collectedPaymentKeeps(status, 'invoice', 'invoice')
            }
            return undefined
          },
          refuseLinkCallerMayNotMake({ field: 'invoice', targetSlug: invoicesSlug, what: 'payment' }),
          // For every caller: the payment stays with the invoice that records it.
          links.paymentKeepsRecordingInvoice,
        ],
      },
      relationTo: invoicesSlug,
    },
    {
      // Counts the plugin's own writes of the link between this payment and its invoice (see
      // `paymentLinks`). Not part of what a payment says: it is hidden from the API and the
      // admin panel, and no document that is created or saved ever stores it. Only the
      // statements that link a payment add to it, inside the database. A payment from
      // before the field existed has no value, which counts as 0.
      name: LINK_COUNTER,
      type: 'number',
      admin: {
        disableBulkEdit: true,
        disableListColumn: true,
        disableListFilter: true,
        hidden: true,
      },
      hidden: true,
      hooks: {
        beforeChange: [keepLinkCounterOutOfDocuments],
      },
    },
    {
      name: 'metadata',
      type: 'json',
      admin: {
        description: 'Additional metadata for the payment',
      },
    },
    {
      // A payment that saves the customer's payment method for later charges ('first'), or
      // that charges a saved one without the customer ('renewal'). Only the host's own code
      // sets it: a caller of the API that may create payments must not be able to charge
      // someone else's saved payment method by naming its mandate.
      name: 'recurring',
      type: 'group',
      admin: {
        description: 'Saved payment method: set by your code, and by the provider when a first payment succeeds',
        readOnly: true,
      },
      fields: [
        {
          name: 'mode',
          type: 'select',
          options: [
            { label: 'First payment, saves the payment method', value: 'first' },
            { label: 'Renewal, charges the saved payment method', value: 'renewal' },
          ],
        },
        { name: 'customerId', type: 'text', admin: { description: "The customer at the provider" } },
        { name: 'mandateId', type: 'text', admin: { description: 'The mandate or saved payment method at the provider' } },
      ],
      hooks: { beforeValidate: [refuseRecurringFromApi] },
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

      const recurringMode = data.recurring?.mode ?? null
      if (recurringMode !== null && provider.supportsRecurring !== true) {
        throw refusal(`The provider ${String(data.provider)} cannot save or charge payment methods`, { path: 'recurring.mode' })
      }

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
          // The invoice is settled when the payment becomes `succeeded` in this write, and
          // when a provider's report of a payment that already is `succeeded` is stored: its
          // message delivered again, or a sync. For the report the invoice is looked at again
          // although nothing changed. It is normally settled by then and nothing is written
          // (see `settleInvoice`). When the earlier attempt to settle it failed on a database
          // without transactions (a hook of the host that threw after the payment had been
          // stored), this is what settles it after all.
          //
          // No other update of a succeeded payment settles anything, whatever it sends. The
          // admin panel's form sends `status: 'succeeded'` with every save; if that counted,
          // saving a description would mark an invoice paid that somebody had set back to
          // `open` on purpose, or a second invoice the payment was pointed at.
          const reportedAgain = operation === 'update' && isProviderStatusWrite(context)

          // The update with which an invoice writes itself into this payment settles nothing.
          // It changes where the payment points and not its status, but it can look like the
          // update that made the payment succeed: when the provider's report is stored by
          // another request between its read and its write, the document it reads back is
          // `succeeded` and the one it read before is not. That other request settles the
          // invoice. Settling here would update the invoice whose own operation is waiting for
          // this update to return, which neither of the two would get out of.
          const writesLink = operation === 'update' && links.linking(req, doc.id)

          if (paymentSucceeded && !writesLink && (operation === 'create' || statusChanged || reportedAgain)) {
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
                    'is settled when the provider reports the payment again (a redelivered webhook, syncPaymentFromProvider)',
                ))
            }
          }
        },
      ] satisfies CollectionAfterChangeHook<Payment>[],
      afterOperation: [answerWithStoredDocument(paymentsSlug)],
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
