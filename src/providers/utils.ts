import type { CollectionSlug, Payload, PayloadRequest, Where } from 'payload'

import { executeSqlUpdate, resolveSqlTable, sqlIdLiteral, sqlLiteral, toSnakeCase } from '@xtr-dev/payload-tx'

import type { Invoice } from '../plugin/types/invoices'
import type { Payment } from '../plugin/types/payments'
import type { BillingPluginConfig } from '../plugin/config'
import type { ProviderData } from './types'
import { defaults } from '../plugin/config'
import { extractSlug, toPayloadId } from '../plugin/utils'
import { lineUpForInvoiceNumber, resolveInvoiceNumbering } from '../utils/invoiceNumber'
import { settleInvoice } from '../utils/invoiceSettlement'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { isTransientTransactionError, wait } from '../utils/transientError'

/**
 * Answers a webhook handler gives for requests it does not act on. An unknown payment, a missing
 * body and a malformed payload are acknowledged with 200: the provider has nothing to deliver
 * again, and the answer does not tell a caller which payment ids exist. `error` is for requests
 * that are refused (a missing or invalid signature). A failure while acting on an accepted event
 * is a different case, see {@link handleWebhookError}.
 */
export const webhookResponses = {
  success: () => Response.json({ received: true }, { status: 200 }),
  error: (message: string, status = 400, payload?: Payload) => {
    // Log error internally but don't expose details
    if (payload) {
      const logger = createContextLogger(payload, 'Webhook')
      logger.error(`Error: ${message}`)
    } else {
      console.error('[Webhook] Error:', message)
    }
    return Response.json({ error: 'Invalid request' }, { status })
  },
  missingBody: () => Response.json({ received: true }, { status: 200 }),
  paymentNotFound: () => Response.json({ received: true }, { status: 200 }),
  invalidPayload: () => Response.json({ received: true }, { status: 200 }),
}

/**
 * Find a payment by provider ID
 */
export async function findPaymentByProviderId(
  payload: Payload,
  providerId: string,
  pluginConfig: BillingPluginConfig
): Promise<Payment | null> {
  const paymentsCollection = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)

  const payments = await payload.find({
    collection: paymentsCollection,
    where: {
      providerId: {
        equals: providerId
      }
    }
  })

  return payments.docs.length > 0 ? payments.docs[0] as Payment : null
}

type PaymentStatus = Payment['status']

const ALL_PAYMENT_STATUSES: PaymentStatus[] = [
  'pending',
  'processing',
  'succeeded',
  'failed',
  'canceled',
  'refunded',
  'partially_refunded',
]

/**
 * Which statuses a provider update may move a payment to, per current status.
 *
 * - `pending` / `processing` are open and may move anywhere.
 * - `succeeded` may only move on to the refund statuses; a late or out-of-order
 *   webhook reporting `pending` must not undo a success.
 * - `failed` / `canceled` may still become `succeeded`: Stripe lets a customer retry a
 *   PaymentIntent after a failed attempt, and money the provider reports as received must
 *   never be dropped. `failed` may also become `canceled` (an abandoned intent).
 * - The refund statuses only move forward (`partially_refunded` -> `refunded`); the
 *   refund code derives them itself and does not go through this function.
 *
 * Writing the same status again is always allowed, so providerData can be refreshed.
 */
const PAYMENT_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  pending: ALL_PAYMENT_STATUSES,
  processing: ALL_PAYMENT_STATUSES,
  succeeded: ['succeeded', 'partially_refunded', 'refunded'],
  failed: ['failed', 'succeeded', 'canceled'],
  canceled: ['canceled', 'succeeded'],
  partially_refunded: ['partially_refunded', 'refunded'],
  refunded: ['refunded'],
}

/**
 * Whether a provider-reported status may replace the payment's current status.
 * Unknown current statuses are treated as open, so data written by older versions
 * of the plugin is not locked.
 *
 * @internal Exported for dev/payment-status-guard.spec.ts; not part of the package's API.
 */
export function canTransitionPayment(from: PaymentStatus | null | undefined, to: PaymentStatus): boolean {
  if (!from || !PAYMENT_TRANSITIONS[from]) {return true}
  return PAYMENT_TRANSITIONS[from].includes(to)
}

/**
 * `context` key under which {@link applyPaymentStatus} tells the payments collection that an
 * update is a provider-reported status, so the collection's `beforeChange` hook can check the
 * status once more against the document Payload read for that update. See
 * {@link assertProviderStatusStillApplies}.
 */
const PROVIDER_STATUS_WRITE_CONTEXT = 'billingProviderStatusWrite'

/** Thrown inside a provider status write whose payment changed status since it was claimed. */
class StalePaymentStatusError extends Error {}

/**
 * The last check of a provider status write, run by the payments collection's `beforeChange`
 * hook on the document Payload read immediately before writing: throws when that document's
 * status may not move to the reported one any more.
 *
 * On a database with transactions this never throws, because the claim and the update share a
 * transaction and nobody else can write the payment in between. Without transactions the claim
 * (a version bump) and the status write are two writes, and a second writer that reads the
 * payment between them holds a valid version too. Both then write, and the later write wins
 * whatever it says: a `pending` that a poll read a moment earlier put back over `canceled`, or
 * the expiry sweep's `canceled` over the `succeeded` of a webhook. Looking at the status again
 * here shrinks that window from the whole update (the hooks of the payment and of its invoice)
 * to the moment between Payload's read and its write.
 */
export function assertProviderStatusStillApplies(
  context: Record<string, unknown> | undefined,
  storedStatus: PaymentStatus | null | undefined,
  nextStatus: PaymentStatus | undefined,
): void {
  const write = context?.[PROVIDER_STATUS_WRITE_CONTEXT] as ApplyPaymentStatusOptions | undefined
  if (!write || !nextStatus) {
    return
  }
  const allowed =
    canTransitionPayment(storedStatus, nextStatus) &&
    (!write.onlyFrom || (!!storedStatus && write.onlyFrom.includes(storedStatus)))
  if (!allowed) {
    throw new StalePaymentStatusError(`The payment became ${storedStatus} while its status ${nextStatus} was being stored`)
  }
}

type ClaimResult = 'claimed' | 'conflict' | 'settled'

/**
 * Claim the right to write the payment: succeeds only when the payment still has the
 * version that was read and its stored status may still move to `toStatus`. Otherwise
 * another writer changed the payment first or it has settled meanwhile (a conditional write
 * cannot tell those two apart and reports `conflict`).
 *
 * The claim is one conditional write that bumps the version, so of two writers that read the
 * same version the database lets one through, with or without a transaction:
 *
 * - On MongoDB, `updateOne` with the conditions in its filter (findOneAndUpdate, which
 *   returns null when nothing matched).
 * - On Postgres and SQLite, an `UPDATE … WHERE` with the same conditions. Payload's adapter
 *   API cannot express that there (`updateOne` picks the row in a separate select), so the
 *   statement is sent as SQL, in the transaction of `req` when there is one. On Postgres a
 *   second writer waits at this statement for the first one's transaction to end and then
 *   finds the version changed.
 * - On any other adapter, or when the payments table cannot be found, the payment is read
 *   again and compared. That only narrows the window for a concurrent writer.
 *
 * Without a transaction, a failure after a successful claim (e.g. a throwing beforeChange
 * hook in the status write) leaves the version bumped with the old status. Nothing is lost:
 * the next attempt re-reads the new version and succeeds; only a writer that read before the
 * claim sees a conflict.
 */
async function claimPaymentWrite(
  payload: Payload,
  collection: CollectionSlug,
  id: string | number,
  read: Payment,
  toStatus: PaymentStatus,
  req?: { transactionID: string | number },
): Promise<ClaimResult> {
  const db = payload.db as Payload['db'] & { name?: string }
  const nextVersion = (read.version || 1) + 1
  const openStatuses = ALL_PAYMENT_STATUSES.filter((from) => canTransitionPayment(from, toStatus))

  if (db.name === 'mongoose') {
    const versionMatch: Where =
      typeof read.version === 'number'
        ? { version: { equals: read.version } }
        : { or: [{ version: { exists: false } }, { version: { equals: null } }] }
    const where: Where = {
      and: [
        { id: { equals: id } },
        versionMatch,
        {
          or: [
            { status: { in: openStatuses } },
            // Missing or unknown statuses count as open, as in canTransitionPayment
            { status: { not_in: ALL_PAYMENT_STATUSES } },
          ],
        },
      ],
    }
    const claimed = await db.updateOne({
      collection,
      data: { version: nextVersion },
      req,
      where,
    })
    return claimed ? 'claimed' : 'conflict'
  }

  const table = resolveSqlTable(payload, toSnakeCase(collection), ['id', 'version', 'status'])
  if (table) {
    const statusList = (statuses: PaymentStatus[]) => statuses.map((status) => sqlLiteral(payload, status)).join(', ')
    const versionMatch =
      typeof read.version === 'number' ? `"version" = ${sqlLiteral(payload, read.version)}` : '"version" IS NULL'
    // The id as the database returned it, so the literal has the type of the id column.
    const claimed = await executeSqlUpdate(
      payload,
      req,
      `UPDATE ${table} SET "version" = ${sqlLiteral(payload, nextVersion)} ` +
        `WHERE "id" = ${sqlIdLiteral(payload, read.id)} AND ${versionMatch} ` +
        // Missing or unknown statuses count as open, as in canTransitionPayment
        `AND ("status" IS NULL OR "status" IN (${statusList(openStatuses)}) OR "status" NOT IN (${statusList(ALL_PAYMENT_STATUSES)})) ` +
        'RETURNING "id"',
    )
    return claimed ? 'claimed' : 'conflict'
  }

  const current = await payload.findByID({ collection, id, ...(req ? { req } : {}) }) as Payment
  if ((current.version || 1) !== (read.version || 1)) {return 'conflict'}
  return canTransitionPayment(current.status, toStatus) ? 'claimed' : 'settled'
}

/**
 * What became of a provider-reported status:
 *
 * - `updated`: written.
 * - `refused`: not written, and never will be. The payment has settled into a status the
 *   reported one may not replace (see {@link canTransitionPayment}), so reporting it again
 *   changes nothing.
 * - `conflict`: not written because another writer changed the payment between this call's read
 *   and its write, while the reported status would still be allowed. Reporting it again can
 *   succeed, so whoever can ask for a redelivery should.
 */
export type PaymentStatusOutcome = 'conflict' | 'refused' | 'updated'

/** Narrows when {@link applyPaymentStatus} writes. */
export interface ApplyPaymentStatusOptions {
  /**
   * Write only when the payment's stored status is one of these, and answer `refused` otherwise.
   * For a caller that decided on the status from a payment it read a moment ago (the expiry
   * sweep cancels a payment it saw as `pending`): the general rule would also let it replace a
   * `processing` status a webhook stored in between.
   */
  onlyFrom?: PaymentStatus[]
}

/**
 * Write a provider-reported status and provider data to a payment, with optimistic locking.
 * Returns what happened (see {@link PaymentStatusOutcome}) and throws when the write itself
 * fails: a database error, or a hook of the payments collection (the plugin's or the host's)
 * that throws. The webhook handlers rely on that difference. A refusal is final and is
 * acknowledged to the provider; a failure or a conflict is answered with an error status, so
 * the provider delivers the event again instead of the status being lost.
 *
 * The write goes through `payload.update`, so the collection's hooks (and a host's afterChange
 * hooks) see the real status change with the correct previousDoc. On a database with
 * transactions the claim and the update share one transaction: when a hook throws, nothing of
 * this call is stored, and a redelivered event starts from the payment as it was.
 *
 * Two writers that read the same version cannot both write, with or without a transaction
 * (see `claimPaymentWrite`). Without a transaction a small window remains between the version
 * bump and the status write (two writes, so hooks still see the status change): a writer
 * that reads the payment inside that window can still overwrite it.
 */
export async function applyPaymentStatus(
  payload: Payload,
  paymentId: string | number,
  status: Payment['status'],
  providerData: ProviderData<any>,
  pluginConfig: BillingPluginConfig,
  options: ApplyPaymentStatusOptions = {},
): Promise<PaymentStatusOutcome> {
  // The write runs in a transaction of its own, so when the database ends that transaction
  // through no fault of the write (another request touched the same rows at the same moment,
  // which MongoDB answers by ending one of the two, and which the invoice number series
  // reports as "try again"), nothing is stored and the whole write is repeated here. The
  // payment is read again on every attempt, so a status that changed in between is seen.
  const started = Date.now()
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await writePaymentStatus(payload, paymentId, status, providerData, pluginConfig, options)
    } catch (error) {
      const sendAgain = isTransientTransactionError(error) || (error as { status?: unknown } | null)?.status === 503
      if (!sendAgain || attempt >= STATUS_WRITE_ATTEMPTS || Date.now() - started > STATUS_WRITE_RETRY_WINDOW_MS) {
        throw error
      }
      await wait(Math.min(25 * 2 ** attempt, 800) + Math.random() * 25)
    }
  }
}

/** How often {@link applyPaymentStatus} repeats a write that the database said to send again. */
const STATUS_WRITE_ATTEMPTS = 8
/**
 * How long after its first attempt {@link applyPaymentStatus} still starts another one, in
 * milliseconds. A webhook has to be answered within the provider's time limit; past this the
 * error goes to the caller, and the provider delivers the event again.
 */
const STATUS_WRITE_RETRY_WINDOW_MS = 10_000

/** One attempt of {@link applyPaymentStatus}. */
async function writePaymentStatus(
  payload: Payload,
  paymentId: string | number,
  status: Payment['status'],
  providerData: ProviderData<any>,
  pluginConfig: BillingPluginConfig,
  options: ApplyPaymentStatusOptions,
): Promise<PaymentStatusOutcome> {
  const paymentsCollection = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const logger = createContextLogger(payload, 'Payment Update')

  // First, fetch the current payment to get the current version
  const currentPayment = await payload.findByID({
    collection: paymentsCollection,
    id: toPayloadId(paymentId),
  }) as Payment

  // Checked on the same read the version comes from: the claim below only succeeds while the
  // payment still has that version, so a payment that leaves `onlyFrom` after this line is
  // not written either.
  if (options.onlyFrom && !options.onlyFrom.includes(currentPayment.status)) {
    logger.debug(`Payment ${paymentId} is ${currentPayment.status}, not ${options.onlyFrom.join(' or ')}; not moving it to ${status}`)
    return 'refused'
  }

  if (!canTransitionPayment(currentPayment.status, status)) {
    logger.warn(`Refusing to move payment ${paymentId} from ${currentPayment.status} to ${status}`)
    return 'refused'
  }

  const currentVersion = currentPayment.version || 1

  // Try to use transactions if supported by the database adapter
  let transactionID: string | number | null = null
  try {
    transactionID = await payload.db.beginTransaction()
  } catch (error) {
    // Transaction support may not be available in all database adapters
    logger.debug('Transactions not supported, falling back to direct update')
  }
  const req = transactionID ? { transactionID } : undefined

  let claim: ClaimResult
  try {
    // A payment that succeeds can give its invoice a number (numbers assigned on finalizing),
    // and a request that will draw a number lines up before its transaction runs anything.
    if (transactionID && status === 'succeeded' && resolveInvoiceNumbering(pluginConfig.invoiceNumbers)?.assign === 'finalize') {
      await lineUpForInvoiceNumber(
        { context: {}, payload, transactionID } as unknown as PayloadRequest,
        extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection),
        pluginConfig.collections?.sequences ?? defaults.sequencesCollection,
      )
    }
    claim = await claimPaymentWrite(
      payload,
      paymentsCollection,
      toPayloadId(paymentId),
      currentPayment,
      status,
      req,
    )
    if (claim === 'claimed') {
      await payload.update({
        collection: paymentsCollection,
        id: toPayloadId(paymentId),
        data: {
          status,
          providerData: {
            ...providerData,
            webhookProcessedAt: new Date().toISOString()
          },
          version: currentVersion + 1
        },
        // Lets the collection's beforeChange hook check the status against the document
        // Payload reads for this update (see assertProviderStatusStillApplies)
        context: { [PROVIDER_STATUS_WRITE_CONTEXT]: { onlyFrom: options.onlyFrom } },
        ...(req ? { req } : {}),
      })

      if (transactionID) {await payload.db.commitTransaction(transactionID)}
      return 'updated'
    }
    if (transactionID) {await payload.db.rollbackTransaction(transactionID)}
  } catch (error) {
    if (transactionID) {
      try {
        await payload.db.rollbackTransaction(transactionID)
      } catch {
        // Payload has already rolled the transaction back when its own update failed; the
        // error of the write is the one to report
      }
    }
    if (error instanceof StalePaymentStatusError) {
      // Only reached without transactions: another writer stored a status between this call's
      // claim and its write, and the reported status may not replace that one.
      logger.warn(`${error.message}; payment ${paymentId} was not moved to ${status}`)
      return 'refused'
    }
    throw error
  }

  // The claim found the payment changed since it was read. A conditional write cannot tell
  // whether the payment settled or was merely written by someone else, and the two need
  // different answers, so the stored status is looked at once more.
  const stored = claim === 'settled' ? null : await payload.findByID({
    collection: paymentsCollection,
    depth: 0,
    disableErrors: true,
    id: toPayloadId(paymentId),
  }) as null | Payment
  if (stored && canTransitionPayment(stored.status, status)) {
    logger.warn(
      `Version conflict for payment ${paymentId} (expected version: ${currentVersion}): another writer changed it, not updating to ${status}`,
    )
    return 'conflict'
  }
  logger.warn(`Payment ${paymentId} settled meanwhile; refusing to move it to ${status}`)
  return 'refused'
}

/**
 * {@link applyPaymentStatus} for callers that have nobody to report a failure to: returns
 * whether the status was written, and logs instead of throwing when the write fails. The test
 * provider's checkout uses it, where a scenario runs on a timer after the request has been
 * answered. A webhook handler must not: it could not tell a refusal from a failure, and would
 * acknowledge an event whose status was never stored.
 */
export async function updatePaymentStatus(
  payload: Payload,
  paymentId: string | number,
  status: Payment['status'],
  providerData: ProviderData<any>,
  pluginConfig: BillingPluginConfig
): Promise<boolean> {
  try {
    return (await applyPaymentStatus(payload, paymentId, status, providerData, pluginConfig)) === 'updated'
  } catch (error) {
    const logger = createContextLogger(payload, 'Payment Update')
    const errorMessage = error instanceof Error ? error.message : String(error)
    const errorStack = error instanceof Error ? error.stack : undefined
    logger.error(`Failed to update payment ${paymentId}: ${errorMessage}`)
    if (errorStack) {
      logger.error(`Stack trace: ${errorStack}`)
    }
    return false
  }
}

/**
 * The error a webhook handler throws for a `conflict` outcome, so the handler's error path
 * answers the provider with an error status and the event is delivered again. By then the other
 * writer has finished, and the redelivery either writes the status or finds it settled.
 */
export function paymentWriteConflict(paymentId: string | number): Error {
  return new Error(
    `Payment ${paymentId} was changed by another writer while the provider's status was being stored; the event has to be delivered again`,
  )
}

/**
 * Settles the payment's invoice after a provider reported the payment as succeeded: marks it
 * paid and points it at the payment, or, for an invoice that was voided or written off, only
 * records the payment on it. What applies is decided by {@link settleInvoice}, which the
 * payments collection hook asks too. That hook has normally done the work already when this
 * runs; this step makes up for a hook whose invoice update failed on a database without
 * transactions, where such a failure does not undo the payment's status. The invoice is left as
 * it is, with a warning, when it no longer exists or the payment does not cover it.
 */
export async function updateInvoiceOnPaymentSuccess(
  payload: Payload,
  payment: Payment,
  pluginConfig: BillingPluginConfig
): Promise<void> {
  if (!payment.invoice) {return}

  const invoicesCollection = extractSlug(pluginConfig.collections?.invoices, defaults.invoicesCollection)
  const invoiceId = typeof payment.invoice === 'object'
    ? payment.invoice.id
    : payment.invoice
  const logger = createContextLogger(payload, 'Payment Update')

  // The webhook that reports a paid payment must be handled to the end (refund sync, the
  // provider's acknowledgement) even when the invoice was deleted, so a missing invoice is
  // looked for first instead of letting the update throw NotFound.
  const invoice = await payload.findByID({
    id: toPayloadId(invoiceId),
    collection: invoicesCollection,
    depth: 0,
    disableErrors: true,
  }) as Invoice | null
  if (!invoice) {
    logger.warn(
      `Payment ${payment.id} succeeded, but its invoice ${invoiceId} does not exist; no invoice was marked paid`,
    )
    return
  }

  // A warning is not an error for the webhook: the payment was collected and is recorded as
  // such. A provider reports a paid payment more than once (Mollie calls its webhook again for
  // every change on the payment, and any provider delivers an event again when the first
  // delivery was answered with an error); an invoice this payment has already settled comes
  // back without data, so its hooks, and a host's that may send a receipt, run once.
  const settlement = settleInvoice(payment, invoice)
  if (settlement.warning) {
    logger.warn(settlement.warning)
  }
  if (!settlement.data) {
    return
  }

  await payload.update({
    collection: invoicesCollection,
    id: toPayloadId(invoiceId),
    data: { ...settlement.data, payment: toPayloadId(payment.id) },
  })
}

/**
 * The answer of a webhook handler when acting on an event failed on this side: the database
 * could not be reached, a hook of a billing collection threw, the provider could not be asked
 * for the payment. Logs the error and answers HTTP 500 without details.
 *
 * 500 and not 200, because a provider takes any 2xx as "delivered" and never sends the event
 * again. A payment the provider collected would then stay `pending` for good because, say, a
 * host hook could not reach its mail server at that moment. On a 5xx Stripe and Mollie deliver
 * the event again, for hours to days, with growing pauses. Handling an event twice is safe: the
 * status write is version-checked and repeats as a same-status write, an invoice already paid
 * by the payment is skipped, and refunds are matched by their provider refund id.
 *
 * Not for requests that are refused or that concern nothing known (a bad signature, an unknown
 * payment id): those keep the answers in {@link webhookResponses}.
 */
export function handleWebhookError(
  provider: string,
  error: unknown,
  context?: string,
  payload?: Payload
): Response {
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined
  const fullContext = context ? `${provider} Webhook - ${context}` : `${provider} Webhook`

  // Log detailed error internally for debugging
  if (payload) {
    const logger = createContextLogger(payload, fullContext)
    logger.error(`Error: ${message}`)
    if (stack) {
      logger.error(`Stack trace: ${stack}`)
    }
  } else {
    console.error(`[${fullContext}] Error: ${message}`)
    if (stack) {
      console.error(`[${fullContext}] Stack trace:`, stack)
    }
  }

  // Return generic response to avoid information disclosure
  return Response.json({
    received: false,
    error: 'Processing error'
  }, { status: 500 })
}

/**
 * Log webhook events
 */
export function logWebhookEvent(
  provider: string,
  event: string,
  details?: any,
  payload?: Payload
): void {
  if (payload) {
    const logger = createContextLogger(payload, `${provider} Webhook`)
    logger.info(event, details ? JSON.stringify(details) : '')
  } else {
    console.log(`[${provider} Webhook] ${event}`, details ? JSON.stringify(details) : '')
  }
}

/**
 * Validate URL for production use.
 *
 * `field` names the payment field a caller can send to supply the URL (`redirectUrl`). With it
 * a bad or missing URL is a refusal of the request, answered 400 with the message, because the
 * person creating the payment can fix it. Without it the URL comes from the server's
 * configuration alone (the webhook URL), which only a deploy can fix: a plain error, logged and
 * answered 500.
 */
export function validateProductionUrl(url: string | undefined, urlType: string, field?: string): void {
  const isProduction = process.env.NODE_ENV === 'production'

  if (!isProduction) {return}

  const fail = (message: string) => (field ? refusal(message, { path: field }) : new Error(message))

  if (!url) {
    throw fail(`${urlType} URL is required for production`)
  }

  if (url.includes('localhost') || url.includes('127.0.0.1')) {
    throw fail(`${urlType} URL cannot use localhost in production`)
  }

  if (!url.startsWith('https://')) {
    throw fail(`${urlType} URL must use HTTPS in production`)
  }

  // Basic URL validation
  try {
    new URL(url)
  } catch {
    throw fail(`${urlType} URL is not a valid URL`)
  }
}
