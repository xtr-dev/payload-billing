import type { Payload } from 'payload'
import type { Payment } from './plugin/types/payments'
import type { Refund } from './plugin/types/refunds'
import { defaults } from './plugin/config'
import { useBillingPlugin } from './plugin/index'
import { extractSlug, toPayloadId } from './plugin/utils'
import * as core from './providers/refunds'
import { SKIP_REFUND_JOB_CONTEXT } from './plugin/jobs'
import { isRetryableTransactionError, TRANSIENT_RETRY_DELAYS_MS, waitBeforeRetry } from './utils/transientError'

/** The second argument of `refundPayment`: which payment to refund, and how much of it. */
export type RefundPaymentArgs = {
  /** The payment to refund (our document id, not the provider's). */
  paymentId: Payment['id']
  /** Cents. Omit to refund whatever is still refundable on the payment. */
  amount?: number
  description?: string
  reason?: Refund['reason']
  metadata?: Refund['metadata']
  /**
   * Makes the call safe to repeat: the same key returns the refund created the first time
   * instead of refunding again. Pass something derived from your own event (an order id, a
   * job id). Generated when omitted, which then protects only the provider call itself.
   */
  idempotencyKey?: string
}

/** The running plugin's config; throws when billingPlugin has not initialized. */
export const billing = (payload: Payload) => {
  const plugin = useBillingPlugin(payload)
  if (!plugin) {
    throw new Error('Billing plugin not initialized. Make sure billingPlugin is configured and Payload has finished initializing.')
  }
  return plugin.config
}

/** A reused key must describe the same refund; returning a different one would hide a caller bug. */
function assertSameRequest(existing: Refund, args: RefundPaymentArgs): Refund {
  const existingPayment = typeof existing.payment === 'object' ? existing.payment.id : existing.payment
  if (String(existingPayment) !== String(args.paymentId) || (args.amount !== undefined && existing.amount !== args.amount)) {
    throw new Error(`Idempotency key "${args.idempotencyKey}" was already used for a different refund`)
  }
  return existing
}

/**
 * Issue a refund through the payment's provider. Reserves the refund (creates its document),
 * checks the reservation against concurrent refunds of the payment, and only then sends it to
 * the provider. Creating a `pending` refund document by hand only reserves it; send it with
 * {@link processRefund} or the sweep, or turn on the plugin's `refundJobs` option. The returned
 * refund has its provider id and `processing` / `succeeded` / `failed` status (or `pending` if the provider could not be reached, in which
 * case {@link processPendingRefunds} retries it). Rejects when the payment is not refundable,
 * the amount exceeds what is left, or the payment's provider cannot issue refunds (Stripe); no
 * refund document is stored then.
 *
 * Takes no `req` on purpose: the reservation has to be committed before the provider is asked
 * to pay, so it is created in a transaction of its own that ends when the create returns. Call
 * this after your own transaction has committed, not from inside it (for example not from a
 * hook of the request that marks an order as returned). Inside an open transaction the refund
 * would be paid out even if that transaction rolls back afterwards, and on a database with row
 * locks the call waits forever when the transaction has changed the payment being refunded.
 */
export async function refundPayment(payload: Payload, args: RefundPaymentArgs): Promise<Refund> {
  const pluginConfig = billing(payload)
  const refundsSlug = extractSlug(pluginConfig.collections?.refunds, defaults.refundsCollection)

  const findByKey = async (key: string) =>
    ((await payload.find({ collection: refundsSlug, depth: 0, limit: 1, where: { idempotencyKey: { equals: key } } }))
      .docs[0] as Refund | undefined) ?? null

  if (args.idempotencyKey) {
    const existing = await findByKey(args.idempotencyKey)
    if (existing) {return core.processRefund(payload, pluginConfig, assertSameRequest(existing, args).id)}
  }

  const reservation = {
    amount: args.amount,
    description: args.description,
    idempotencyKey: args.idempotencyKey,
    metadata: args.metadata,
    payment: toPayloadId(args.paymentId),
    reason: args.reason,
    status: 'pending',
  }

  let reserved: Refund | undefined
  for (let attempt = 0; !reserved; attempt++) {
    try {
      reserved = (await payload.create({
        collection: refundsSlug,
        // Sent right below, so the refunds collection must not also queue a refund job for it
        context: { [SKIP_REFUND_JOB_CONTEXT]: true },
        data: reservation as any,
      })) as Refund
    } catch (error) {
      // Two callers with the same key raced: the unique key rejected the loser, who gets the winner's refund
      const raced = args.idempotencyKey ? await findByKey(args.idempotencyKey) : null
      if (raced) {return core.processRefund(payload, pluginConfig, assertSameRequest(raced, args).id)}

      // On MongoDB the loser is not told "duplicate key" while the winner's insert is still
      // uncommitted: its transaction is aborted with a write conflict, and the winner's refund
      // is not visible yet. Nothing was stored, so the reservation is tried again after a short
      // wait: by then it either meets the committed refund (found above on the next round) or,
      // when the winner failed after all, goes through.
      //
      // Postgres ends the reservation's transaction in the same way at `repeatable read` and
      // `serializable`, when another refund of the payment was stored after it started.
      const delay = TRANSIENT_RETRY_DELAYS_MS[attempt]
      if (!isRetryableTransactionError(error) || delay === undefined) {throw error}
      await waitBeforeRetry(delay)
    }
  }
  // The reservation has committed; now verify it against concurrent refunds and send it
  return core.processRefund(payload, pluginConfig, reserved.id)
}

/**
 * Retry the provider call of one refund still `pending` (see {@link core.processRefund}). Works
 * on committed data only: a refund created in a transaction that is still open is not found.
 */
export const processRefund = (payload: Payload, refundId: Refund['id']) =>
  core.processRefund(payload, billing(payload), refundId)

/**
 * Retry every refund still `pending` without a provider refund. Run it from a cron or job.
 * Returns the refunds it processed; one whose processing threw is logged, left `pending` for
 * the next run and not returned, and does not stop the refunds after it.
 */
export const processPendingRefunds = (payload: Payload) => core.processPendingRefunds(payload, billing(payload))

/** Pull a payment's refunds from its provider (poll alternative to the webhook). */
export const syncPaymentRefunds = (payload: Payload, payment: Payment) =>
  core.syncPaymentRefunds(payload, billing(payload), payment)

/**
 * Poll the provider for every open refund. Run it from a cron or job next to the webhook.
 * Resolves with the refunds it synced and the payments it could not sync: a payment whose sync
 * throws is logged, listed in `failed` and tried again by the next run, and does not stop the
 * payments after it.
 */
export const syncOpenRefunds = (payload: Payload) => core.syncOpenRefunds(payload, billing(payload))
