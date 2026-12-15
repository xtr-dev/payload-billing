import type { CollectionSlug, Payload, PayloadRequest, Where } from 'payload'

import { getTransactionID } from '@xtr-dev/payload-tx'

import type { BillingPluginConfig } from '../plugin/config'
import type { Payment } from '../plugin/types/payments'
import type { Refund } from '../plugin/types/refunds'
import type { PaymentProvider, ProviderRefund } from './types'
import { defaults } from '../plugin/config'
import { extractSlug, toPayloadId } from '../plugin/utils'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'
import { writeDocumentFields } from '../utils/sequence'
import { isRetryableTransactionError, TRANSIENT_RETRY_DELAYS_MS, waitBeforeRetry } from '../utils/transientError'

type RefundStatus = Refund['status']

/** Statuses a refund can still move on from. */
const OPEN_STATUSES: RefundStatus[] = ['pending', 'processing']
/**
 * Statuses the provider can still move a refund on from. A refund the provider has accepted
 * is `processing` or terminal; `pending` with a providerId is only a hand-made record.
 */
const PROVIDER_OPEN_STATUSES: RefundStatus[] = ['processing']

/**
 * Matches refunds that are not marked `manual`. Rows written before the field existed have
 * no value (NULL / missing), so those count as not manual too.
 *
 * `not_equals: true` covers all three on every adapter: MongoDB's `$ne` also matches a missing
 * or null field, and the SQL adapters add `IS NULL` to the comparison. It is not written as
 * `exists: false`: for that operator the MongoDB adapter of older Payload versions (3.37, the
 * oldest supported one, among them) also compares the field with an empty string, which
 * Mongoose refuses to cast to a boolean (`CastError`), so the whole query fails.
 */
const NOT_MANUAL: Where = { manual: { not_equals: true } }

/**
 * Statuses that count against what can still be refunded. The tax split of a new refund counts
 * the refunds in these statuses as having taken their part of the invoice's tax.
 */
export const RESERVING_STATUSES: RefundStatus[] = ['pending', 'processing', 'succeeded']
/** Payment statuses a refund can be issued against. */
const REFUNDABLE_PAYMENT_STATUSES: Payment['status'][] = ['succeeded', 'partially_refunded']

/**
 * Every refund matching `where`, oldest first, with only the fields a sweep needs. Reads all
 * matches up front (not a page of them), so rows that stay open cannot crowd out newer ones,
 * and rows that change while the sweep runs cannot shift an offset.
 */
async function findAllRefunds(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  where: Where,
): Promise<Pick<Refund, 'id' | 'payment'>[]> {
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  const result = await payload.find({
    collection: refundsSlug,
    depth: 0,
    pagination: false,
    select: { payment: true },
    sort: 'createdAt',
    where,
  })
  return result.docs as Pick<Refund, 'id' | 'payment'>[]
}

const rank = (status: RefundStatus) => (status === 'pending' ? 0 : status === 'processing' ? 1 : 2)

/**
 * Refund statuses only move forward: pending -> processing -> a terminal state. A late or
 * duplicated webhook/poll that reports an earlier state must not undo a later one.
 */
function canTransitionRefund(from: RefundStatus, to: RefundStatus): boolean {
  if (from === to) {return false}
  if (!OPEN_STATUSES.includes(from)) {return false}
  return rank(to) >= rank(from)
}

const paymentId = (value: Refund['payment']): Payment['id'] =>
  typeof value === 'object' && value !== null ? value.id : value

export function getProvider(pluginConfig: BillingPluginConfig, key: string): PaymentProvider | undefined {
  return (pluginConfig.providers || []).find((provider) => provider?.key === key) || undefined
}

/**
 * Why a refund of a payment made with `providerKey` cannot be sent by the plugin: the provider
 * has no `refundPayment` (Stripe), or no provider with that key is configured. Such a refund
 * can still be stored as a record, which is what the message points to.
 */
const cannotIssueRefundsMessage = (providerKey: string) =>
  `Provider "${providerKey}" cannot issue refunds; create the refund with the provider's refund id (providerId) to record one made elsewhere, or mark it manual to keep it as a record only`

/**
 * The request a helper is called for, when there is one. Passing it makes the helper's reads and
 * writes part of that request's transaction: they see what the request has written but not yet
 * committed, and its writes are committed or rolled back together with the request. Without it
 * the helper works on committed data, on a connection of its own.
 */
type RequestOption = Partial<PayloadRequest>

/**
 * Sum refunds of a payment by status group (in cents). Pass `req` from inside a hook, so the
 * refund that the request is saving is counted too.
 */
async function sumRefunds(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  id: Payment['id'],
  statuses: RefundStatus[],
  excludeRefundId?: Refund['id'],
  req?: RequestOption,
): Promise<number> {
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  // Reads at most 1000 refunds of one payment. A payment with more than that would be under-counted
  // (and could be over-refunded), which is far beyond any realistic number of refunds per payment.
  const result = await payload.find({
    collection: refundsSlug,
    depth: 0,
    limit: 1000,
    pagination: false,
    req,
    where: {
      and: [
        { payment: { equals: id } },
        { status: { in: statuses } },
        ...(excludeRefundId === undefined ? [] : [{ id: { not_equals: excludeRefundId } }]),
      ],
    },
  })
  return (result.docs as Refund[]).reduce((sum, refund) => sum + (refund.amount || 0), 0)
}

/**
 * What the refunds of a payment that went through add up to, in cents. Pass `req` from inside
 * a hook, to read in that request's transaction.
 */
export const sumSucceededRefunds = (
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  id: Payment['id'],
  req?: RequestOption,
): Promise<number> => sumRefunds(payload, pluginConfig, id, ['succeeded'], undefined, req)

/**
 * Early rejection when the refund cannot be issued: payment not refundable, a provider that
 * cannot issue refunds, wrong currency, or more than what is left after the refunds already
 * pending, processing or succeeded.
 *
 * The provider is checked here, before the refund document exists, because a stored `pending`
 * refund reserves its amount: one that can never be sent would keep the payment from being
 * refunded any other way. A `manual` refund is never sent, so it is allowed for every provider.
 *
 * This is only a fast, friendly check and is check-then-create, so it cannot stop two concurrent
 * refunds. That is processRefund's reserve, verify, send step, which runs before any provider call.
 *
 * Pass `req` from inside a hook, so refunds the same request has already written count as well.
 */
export async function validateRefundRequest(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
  data: { amount?: number | null; currency?: string | null; manual?: boolean | null },
  req?: RequestOption,
): Promise<{ amount: number; currency: string }> {
  if (payment.status === 'refunded') {
    throw refusal(`Payment ${payment.id} is already fully refunded`, { path: 'payment' })
  }
  if (!REFUNDABLE_PAYMENT_STATUSES.includes(payment.status)) {
    throw refusal(`Payment ${payment.id} is ${payment.status}; only a succeeded payment can be refunded`, { path: 'payment' })
  }
  if (!data.manual && !getProvider(pluginConfig, payment.provider)?.refundPayment) {
    throw refusal(cannotIssueRefundsMessage(payment.provider))
  }
  const currency = (data.currency || payment.currency).toUpperCase()
  if (currency !== payment.currency.toUpperCase()) {
    throw refusal(`Refund currency ${currency} does not match payment currency ${payment.currency}`, { path: 'currency' })
  }
  const remaining = payment.amount - (await sumRefunds(payload, pluginConfig, payment.id, RESERVING_STATUSES, undefined, req))
  const amount = data.amount ?? remaining
  if (!Number.isInteger(amount) || amount < 1) {
    throw remaining < 1
      ? refusal(`Payment ${payment.id} is already fully refunded`, { path: 'payment' })
      : refusal('Refund amount must be a positive integer (in cents)', { path: 'amount' })
  }
  if (amount > remaining) {
    throw refusal(`Refund amount ${amount} exceeds the ${remaining} still refundable on payment ${payment.id}`, { path: 'amount' })
  }
  return { amount, currency }
}

/**
 * Errors worth retrying later (network, 5xx, rate limit) leave the refund `pending`;
 * a 4xx answer means the provider rejected it, which retrying cannot fix.
 */
function isRejection(error: unknown): boolean {
  const status = (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
}

/**
 * Ask the provider to carry out a refund. Never throws for provider trouble: a rejection
 * becomes `failed` (with the reason), a transient error leaves it `pending` with the reason
 * so a sweep can retry. The idempotency key makes that retry safe.
 *
 * A provider that cannot issue refunds is a rejection as well: no retry can ever send the
 * refund, and left `pending` it would reserve its amount on the payment forever. Creating such
 * a refund is refused (see `validateRefundRequest`), so this is reached only by refunds stored
 * some other way: by a version that did not refuse them, written straight to the database,
 * released by clearing `manual`, or after the provider was taken out of the config.
 */
async function submitRefundToProvider(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
  refund: Pick<Refund, 'amount' | 'currency' | 'description' | 'reason' | 'metadata' | 'idempotencyKey'>,
): Promise<Pick<Refund, 'providerId' | 'status' | 'failureReason' | 'providerData'>> {
  const logger = createContextLogger(payload, 'Refunds')
  const provider = getProvider(pluginConfig, payment.provider)
  if (!provider?.refundPayment) {
    const message = cannotIssueRefundsMessage(payment.provider)
    logger.error(`Refund for payment ${payment.id} cannot be sent: ${message}`)
    return { failureReason: message, status: 'failed' }
  }
  try {
    const result = await provider.refundPayment(payload, {
      amount: refund.amount,
      currency: refund.currency,
      description: refund.description,
      idempotencyKey: refund.idempotencyKey as string,
      metadata: refund.metadata,
      payment,
      reason: refund.reason,
    })
    return {
      failureReason: result.failureReason ?? null,
      providerData: result.providerData as Refund['providerData'],
      providerId: result.providerId,
      status: result.status,
    }
  } catch (error) {
    // failureReason is readable by anyone who can read refunds: keep it short
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 300)
    if (isRejection(error)) {
      logger.error(`Provider rejected refund for payment ${payment.id}: ${message}`)
      return { failureReason: message, status: 'failed' }
    }
    logger.warn(`Refund for payment ${payment.id} not sent (will stay pending for a retry): ${message}`)
    return { failureReason: message, status: 'pending' }
  }
}

/**
 * Carry out a reserved refund: verify it against the other reservations, then send it.
 *
 * Over-refund protection is reserve, verify, send. The refund document (the reservation) is
 * already committed when this runs. It counts every other pending, processing or succeeded refund
 * of the payment; if those plus this one exceed the payment, this refund is marked `failed` and
 * the provider is never called. Whichever of two concurrent refunds verifies later sees the
 * other's committed reservation, so at least one always fails; if both verify after both
 * committed, both fail (safe, retry one). Needs no transactions or row locks, but does need that a
 * committed write is visible to the next read: true for a single primary at read-committed or
 * stronger, NOT for lagging read replicas or Mongo reads from secondaries, where two refunds can
 * both pass verification and the over-refund race is back.
 *
 * Also the sweep for refunds left `pending` by a transient error. Safe to call repeatedly and
 * concurrently: the provider dedupes on the refund's idempotency key, and of two calls that
 * store the outcome at the same moment the one MongoDB aborts returns what the other stored
 * (see `storeRefundOutcome`).
 *
 * Takes no `req` on purpose. Everything here has to work on committed data: the verify step
 * must see other requests' reservations and they must see this one, and money sent by the
 * provider cannot be rolled back, so the provider's answer is stored in a write of its own
 * rather than in a transaction the caller might still abort. For the same reason a caller with
 * an open transaction must commit it before calling this: a refund created in that transaction
 * is not visible here until then (the lookup throws NotFound).
 */
export async function processRefund(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  refundId: Refund['id'],
): Promise<Refund> {
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const refund = (await payload.findByID({ id: toPayloadId(refundId), collection: refundsSlug, depth: 0 })) as Refund
  if (refund.providerId || refund.status !== 'pending' || refund.manual) {
    return refund
  }
  const payment = (await payload.findByID({
    id: toPayloadId(paymentId(refund.payment)),
    collection: paymentsSlug,
    depth: 0,
  })) as Payment

  const reservedByOthers = (
    await sumRefunds(payload, pluginConfig, payment.id, RESERVING_STATUSES, refund.id)
  )
  if (reservedByOthers + refund.amount > payment.amount) {
    return storeRefundOutcome(payload, refundsSlug, refund.id, {
      failureReason: `Exceeds the refundable amount of payment ${payment.id} (other refunds reserve ${reservedByOthers} of ${payment.amount})`,
      status: 'failed',
    })
  }

  const result = await submitRefundToProvider(payload, pluginConfig, payment, refund)
  return storeRefundOutcome(payload, refundsSlug, refund.id, result)
}

/**
 * Writes what processRefund found out about a reserved refund (the provider's answer, or that
 * it exceeds the refundable amount) to the refund document.
 *
 * On MongoDB this write, which also updates the payment's status from the refunds hook, is
 * aborted with a write conflict when another transaction changes the same refund or payment at
 * that moment: a second processRefund call for the same refund (two `refundPayment` calls with
 * one idempotency key, a job next to the sweep), or another refund of the payment settling.
 * The provider has already been asked by then, so the answer must not be dropped: after a
 * short wait the refund is read again. If the other call has stored its outcome meanwhile
 * (the provider gives both the same answer for one idempotency key), that refund is the result;
 * otherwise the write is repeated.
 *
 * Postgres ends the write's transaction in the same situations when the host runs Payload at
 * `repeatable read` or `serializable` (a serialization failure), and it is answered the same
 * way. At the default level, `read committed`, the second transaction waits instead.
 */
async function storeRefundOutcome(
  payload: Payload,
  refundsSlug: CollectionSlug,
  refundId: Refund['id'],
  data: Partial<Pick<Refund, 'failureReason' | 'providerData' | 'providerId' | 'status'>>,
): Promise<Refund> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await payload.update({
        collection: refundsSlug,
        data: data as any,
        id: toPayloadId(refundId),
      })) as Refund
    } catch (error) {
      const delay = TRANSIENT_RETRY_DELAYS_MS[attempt]
      if (!isRetryableTransactionError(error) || delay === undefined) {throw error}
      await waitBeforeRetry(delay)

      const current = (await payload.findByID({ id: toPayloadId(refundId), collection: refundsSlug, depth: 0 })) as Refund
      if (current.providerId || current.status !== 'pending') {
        return current
      }
    }
  }
}

/**
 * Retry every refund still `pending` without a provider refund, except `manual` ones. Meant
 * for a cron / job queue.
 *
 * Each refund is handled on its own: when processing one throws (a database error, a payment
 * that no longer exists), the error is logged and the sweep goes on, so one refund cannot keep
 * the refunds after it from being sent. The refund that threw is not in the returned list and,
 * still `pending`, is tried again by the next sweep. The returned refunds are those that were
 * processed, whatever their outcome: check `status` to tell sent from `failed` ones.
 */
export async function processPendingRefunds(payload: Payload, pluginConfig: BillingPluginConfig): Promise<Refund[]> {
  const logger = createContextLogger(payload, 'Refunds')
  const pending = await findAllRefunds(payload, pluginConfig, {
    and: [{ status: { equals: 'pending' } }, { providerId: { exists: false } }, NOT_MANUAL],
  })
  const done: Refund[] = []
  for (const refund of pending) {
    try {
      done.push(await processRefund(payload, pluginConfig, refund.id))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`Pending refund ${refund.id} could not be processed (it stays pending for the next sweep): ${message}`)
    }
  }
  return done
}

/**
 * Create or advance the refund document for a refund the provider reports. Matches on the
 * provider refund id, then on the idempotency key (a document whose submit succeeded at the
 * provider but whose providerId was never stored). Unknown refunds, e.g. made by staff in
 * the provider dashboard, are recorded.
 *
 * On MongoDB the write is aborted with a write conflict when another refund of the payment
 * settles at that moment, because both requests write the payment before deriving its status.
 * Nothing was stored then, so the whole step is run again after a short wait, starting with
 * the lookup. The webhook that calls this answers the provider with success either way, so an
 * error here would not make the provider report the refund again. A serialization failure of
 * Postgres at `repeatable read` or `serializable` is handled in the same way.
 */
export async function applyProviderRefund(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
  reported: ProviderRefund,
): Promise<Refund | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await applyProviderRefundOnce(payload, pluginConfig, payment, reported)
    } catch (error) {
      const delay = TRANSIENT_RETRY_DELAYS_MS[attempt]
      if (!isRetryableTransactionError(error) || delay === undefined) {throw error}
      await waitBeforeRetry(delay)
    }
  }
}

/** One attempt of {@link applyProviderRefund}: looks the refund up and writes what changed. */
async function applyProviderRefundOnce(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
  reported: ProviderRefund,
): Promise<Refund | null> {
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)
  const find = async (where: Where) =>
    ((await payload.find({ collection: refundsSlug, depth: 0, limit: 1, where })).docs[0] as Refund | undefined) ?? null

  let existing = await find({ providerId: { equals: reported.providerId } })
  if (!existing && reported.idempotencyKey) {
    existing = await find({ idempotencyKey: { equals: reported.idempotencyKey } })
  }

  if (!existing) {
    return (await payload.create({
      collection: refundsSlug,
      data: {
        amount: reported.amount,
        currency: reported.currency,
        failureReason: reported.failureReason ?? null,
        payment: toPayloadId(payment.id),
        providerData: reported.providerData,
        providerId: reported.providerId,
        status: reported.status,
      } as any,
    })) as Refund
  }

  const data: Partial<Refund> = {}
  if (!existing.providerId) {data.providerId = reported.providerId}
  if (canTransitionRefund(existing.status, reported.status)) {
    data.status = reported.status
    data.failureReason = reported.failureReason ?? existing.failureReason ?? null
  }
  if (reported.providerData && Object.keys(data).length > 0) {
    data.providerData = reported.providerData as Refund['providerData']
  }
  if (Object.keys(data).length === 0) {
    return existing
  }
  return (await payload.update({ collection: refundsSlug, data: data as any, id: toPayloadId(existing.id) })) as Refund
}

/**
 * Pull the provider's refunds for a payment into our refund documents (webhook handler and
 * polling entry point). No-op for providers without `fetchRefunds`.
 */
export async function syncPaymentRefunds(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  payment: Payment,
): Promise<Refund[]> {
  const provider = getProvider(pluginConfig, payment.provider)
  if (!provider?.fetchRefunds) {return []}
  const reported = await provider.fetchRefunds(payload, payment)
  const synced: Refund[] = []
  for (const item of reported) {
    const refund = await applyProviderRefund(payload, pluginConfig, payment, item)
    if (refund) {synced.push(refund)}
  }
  return synced
}

/** What one run of {@link syncOpenRefunds} did. */
export type SyncOpenRefundsResult = {
  /**
   * The payments whose refunds could not be synced in this run, with the error's message. Their
   * refunds are still `processing`, so the next run visits them again.
   */
  failed: Array<{ error: string; paymentId: Payment['id'] }>
  /** The refunds the provider reported for the payments that were synced, as stored afterwards. */
  synced: Refund[]
}

/**
 * Poll every refund the provider is still working on (`processing` with a provider refund
 * id, not `manual`), once per payment. Meant for a cron / job queue, alongside webhooks.
 *
 * Each payment is handled on its own. When syncing one throws (the provider cannot be reached
 * or does not know the payment, the payment was deleted, a write fails), the error is logged
 * and reported in `failed`, and the run goes on: one payment the provider keeps answering with
 * an error must not keep the refunds of every payment after it from ever being polled.
 */
export async function syncOpenRefunds(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
): Promise<SyncOpenRefundsResult> {
  const logger = createContextLogger(payload, 'Refunds')
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const open = await findAllRefunds(payload, pluginConfig, {
    and: [{ status: { in: PROVIDER_OPEN_STATUSES } }, { providerId: { exists: true } }, NOT_MANUAL],
  })
  const result: SyncOpenRefundsResult = { failed: [], synced: [] }
  const seen = new Set<string>()
  for (const refund of open) {
    const id = paymentId(refund.payment)
    if (seen.has(String(id))) {continue}
    seen.add(String(id))
    try {
      const payment = (await payload.findByID({ collection: paymentsSlug, depth: 0, id: toPayloadId(id) })) as Payment
      result.synced.push(...(await syncPaymentRefunds(payload, pluginConfig, payment)))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`Open refunds of payment ${id} could not be synced (they are polled again by the next run): ${message}`)
      result.failed.push({ error: message, paymentId: id })
    }
  }
  return result
}

/**
 * How often a request without a transaction derives the payment's status again after writing
 * it. One more round is enough whenever a concurrent refund got in between; the limit only
 * stops refunds that keep changing from holding one request forever.
 */
const MAX_STATUS_ROUNDS = 5

/**
 * Makes the transaction of `req` the only one that can derive the status of this payment until
 * it ends, by writing the payment document before anything is summed.
 *
 * Without it, two requests that settle the last two refunds of a payment at the same moment
 * each sum the succeeded refunds without the other's refund, which is not committed yet, and
 * both leave the payment `partially_refunded` although it is refunded in full. With it:
 *
 * - Postgres makes the second transaction wait at this write for the row lock of the first.
 *   Under read committed (the adapter's default) the statements after the wait see what the
 *   first one committed, so the second sum includes both refunds. Under `repeatable read` and
 *   `serializable` the second transaction would go on reading the database as it was when it
 *   started; Postgres ends it at this write instead (a serialization failure), and the caller
 *   runs the request again, as on MongoDB.
 * - MongoDB aborts the second transaction with a write conflict, whether the first is still
 *   open or committed after the second one's snapshot was taken. The caller runs the request
 *   again (`storeRefundOutcome` does), and that run reads both refunds.
 *
 * The write goes straight to the database, so no hook of the payments collection runs, and it
 * only sets `updatedAt`: any other field could put back a value that another request changed
 * since this one read the payment (see `writeDocumentFields` for how that is kept to the one
 * field on every Payload version).
 *
 * A failed write has broken the transaction on the database's side (MongoDB aborts it on a
 * write conflict, Postgres refuses every further statement), so it is rolled back and taken
 * off `req` here, as Payload does when a Local API call fails. Callers see from the missing
 * transaction that the request as a whole has failed.
 */
async function lockPaymentForRefundStatus(
  payload: Payload,
  paymentsSlug: CollectionSlug,
  id: Payment['id'],
  req: RequestOption,
  transactionID: number | string,
): Promise<void> {
  try {
    await writeDocumentFields(payload, req, {
      id: toPayloadId(id),
      collection: paymentsSlug,
      dates: { updatedAt: new Date().toISOString() },
    })
  } catch (error) {
    try {
      await payload.db.rollbackTransaction(transactionID)
    } catch {
      // The database may have ended the transaction already; the write's error is what counts
    }
    delete req.transactionID
    throw error
  }
}

/**
 * Derive the payment's refunded / partially_refunded status from its succeeded refunds.
 * Only touches payments that are paid or already (partially) refunded. A payment that does not
 * exist (deleted while its refunds were kept) is skipped with a warning.
 *
 * Pass `req` when the refund whose status changed is being saved by that request (the refunds
 * collection's afterChange hook does): inside a transaction that refund is only visible to the
 * request itself, and the payment row is locked by it, so without `req` the sum would miss the
 * refund and the payment update would wait for a lock the request holds.
 *
 * Refunds of one payment can settle in several requests at the same moment, and the status has
 * to come out as the sum of all of them:
 *
 * - In a transaction the payment is locked first (see `lockPaymentForRefundStatus`), so the
 *   requests derive the status one after the other, each seeing the refunds of those before it.
 * - Without a transaction (SQLite by default, MongoDB without a replica set) every write is
 *   visible to everyone at once, but another request's refund can land between this request's
 *   sum and its status write, which would then store a status that is already out of date. So
 *   after writing, the status is derived again until it matches what is stored. Whichever
 *   request writes the status last has summed after every refund was stored.
 */
export async function updatePaymentRefundStatus(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  id: Payment['id'],
  req?: RequestOption,
): Promise<void> {
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  let locked = false
  for (let round = 0; round < MAX_STATUS_ROUNDS; round++) {
    // disableErrors: a missing payment comes back as null instead of a NotFound error, which
    // would end the transaction of `req` and with it the refund that request is saving.
    const payment = (await payload.findByID({
      id: toPayloadId(id),
      collection: paymentsSlug,
      depth: 0,
      disableErrors: true,
      req,
    })) as null | Payment
    if (!payment) {
      createContextLogger(payload, 'Refunds').warn(
        `Payment ${id} does not exist; its refund status was not updated`,
      )
      return
    }
    if (payment.status !== 'succeeded' && payment.status !== 'partially_refunded' && payment.status !== 'refunded') {
      return
    }
    // Asked of the database adapter, because `req.transactionID` also holds values that are
    // no open transaction (a placeholder on a database without transactions, an ended one's id).
    const transactionID = locked ? undefined : await getTransactionID(payload, req)
    if (req && transactionID !== undefined) {
      await lockPaymentForRefundStatus(payload, paymentsSlug, payment.id, req, transactionID)
      locked = true
      // Read the payment again: while this request waited for the lock, the one that held it
      // may have changed the status.
      continue
    }
    const refunded = await sumRefunds(payload, pluginConfig, payment.id, ['succeeded'], undefined, req)
    const next: Payment['status'] =
      refunded >= payment.amount ? 'refunded' : refunded > 0 ? 'partially_refunded' : 'succeeded'
    if (next === payment.status) {
      return
    }
    await payload.update({ collection: paymentsSlug, data: { status: next }, id: toPayloadId(payment.id), req })
    if (locked) {
      return
    }
  }
}
