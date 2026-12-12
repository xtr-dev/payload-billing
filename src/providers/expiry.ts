import type { Payload } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'
import type { Payment } from '../plugin/types/payments'
import { defaults } from '../plugin/config'
import { extractSlug, toPayloadId } from '../plugin/utils'
import { createContextLogger } from '../utils/logger'
import { getProvider } from './refunds'
import { applyPaymentStatus } from './utils'

/** What one run of {@link expirePendingPayments} did. */
export type ExpirePendingPaymentsResult = {
  /**
   * The payments the provider still reported as unpaid and that were marked `canceled`, as
   * stored afterwards.
   */
  canceled: Payment[]
  /**
   * The payments that could not be handled in this run, with the error's message: the provider
   * could not be reached or does not know the payment, or a write failed. They are still
   * `pending`, so the next run visits them again.
   */
  failed: Array<{ error: string; paymentId: Payment['id'] }>
  /**
   * The payments that were left as they are without an error, with the reason: the provider
   * cannot be asked for a payment's status, the payment has no provider payment id, the payment
   * is authorised and waits for capture, or another writer changed it while the run was looking
   * at it.
   */
  skipped: Array<{ paymentId: Payment['id']; reason: string }>
  /**
   * The payments for which the provider reported a status other than "still open" and that are
   * no longer `pending`, as stored afterwards: paid after all, failed, canceled or expired at
   * the provider, or being processed.
   */
  updated: Payment[]
}

export interface ExpirePendingPaymentsOptions {
  /** How long a payment may have been `pending`, counted from its `createdAt`, in hours. */
  afterHours: number
  /** The moment the age is measured from. Defaults to now; a test passes its own. */
  now?: Date
}

/**
 * The payments a run of {@link expirePendingPayments} is handling at this moment, per Payload
 * instance. A second run in the same process leaves those to the first.
 *
 * Two runs that start together walk the same list at the same pace, so they keep meeting at the
 * same payment. With transactions the conditional write sorts that out. Without them (SQLite by
 * default, MongoDB without a replica set) a writer that reads a payment between another
 * writer's version bump and its status write gets through as well, and two runs in step hit
 * that gap often enough for a payment's hooks to see it canceled twice. Such a database is used
 * by one server process as a rule, which is exactly where this set applies.
 */
const inFlight = new WeakMap<Payload, Set<string>>()

/**
 * Cancels payments that have stayed `pending` for longer than `afterHours`, after asking the
 * provider what became of each. Meant for a cron or the jobs queue; the `pendingPaymentExpiry`
 * option registers a task that calls it.
 *
 * A payment stays `pending` for two different reasons that look the same in the database: the
 * customer abandoned the checkout, or the customer paid and the webhook that says so never
 * arrived. Canceling on age alone would cancel paid payments of the second kind. So for each
 * payment the provider is asked first, through the provider's `syncPayment`, which stores the
 * reported status the way the provider's webhook does: a payment that was paid becomes
 * `succeeded` and settles its invoice. Only a payment the provider still reports as open, and
 * that is therefore still `pending` after the sync, is marked `canceled`.
 *
 * - Only `pending` payments are looked at. `processing` means the provider has the money in
 *   motion (or reported a status the plugin does not know), which can take days for a bank
 *   transfer and is not the customer walking away.
 * - A payment that is authorised and waits for capture is left `pending`, however old: the
 *   customer did pay, and the host is holding the authorisation. The provider says which
 *   payments those are through its `isAwaitingCapture`; Stripe's answers true for a
 *   PaymentIntent in `requires_capture`. When the authorisation lapses the provider reports the
 *   payment as canceled, and the sync stores that.
 * - A provider without `syncPayment` cannot be asked, so its payments are skipped: whether they
 *   were paid is not known here. That holds for the test provider.
 * - The payment is not canceled at the provider: the provider interface has no call for it. A
 *   customer who still has the checkout open can therefore pay a payment this function has
 *   canceled, for a Stripe PaymentIntent without a time limit, because Stripe does not expire
 *   one. That payment is not lost: `canceled` may still become `succeeded`, so the
 *   provider's webhook stores it and settles the invoice as for any payment.
 * - The cancel is a conditional write on the version that was read, and only from `pending`.
 *   Of two runs at the same time, or a run and a webhook, one writes; the other finds the
 *   payment changed and reports it under `skipped` (or `failed` when the database aborts its
 *   transaction), and the payment's hooks see one change to `canceled`. Without transactions
 *   that write leaves a gap of a few milliseconds, see `applyPaymentStatus`; runs in one process
 *   additionally keep out of each other's way.
 * - Each payment is handled on its own. An error for one is logged and listed in `failed`, and
 *   the run goes on with the next.
 *
 * The canceled payment keeps the provider's data, with an `expiredAt` timestamp added to
 * `providerData`, which tells a payment this function canceled from one the provider canceled.
 */
export async function expirePendingPayments(
  payload: Payload,
  pluginConfig: BillingPluginConfig,
  { afterHours, now = new Date() }: ExpirePendingPaymentsOptions,
): Promise<ExpirePendingPaymentsResult> {
  if (typeof afterHours !== 'number' || !Number.isFinite(afterHours) || afterHours <= 0) {
    throw new Error(`afterHours must be a positive number of hours, got ${String(afterHours)}`)
  }
  const logger = createContextLogger(payload, 'Payment Expiry')
  const paymentsSlug = extractSlug(pluginConfig.collections?.payments, defaults.paymentsCollection)
  const cutoff = new Date(now.getTime() - afterHours * 60 * 60 * 1000)

  // Read in full before the first payment is handled: handling changes statuses, and a paged
  // read of "pending payments" would skip documents as earlier ones drop out of the result.
  const overdue = (
    await payload.find({
      collection: paymentsSlug,
      depth: 0,
      pagination: false,
      sort: 'createdAt',
      where: { and: [{ status: { equals: 'pending' } }, { createdAt: { less_than: cutoff.toISOString() } }] },
    })
  ).docs as Payment[]

  const load = async (id: Payment['id']) =>
    (await payload.findByID({ collection: paymentsSlug, depth: 0, disableErrors: true, id: toPayloadId(id) })) as null | Payment

  const handling = inFlight.get(payload) ?? new Set<string>()
  inFlight.set(payload, handling)

  const result: ExpirePendingPaymentsResult = { canceled: [], failed: [], skipped: [], updated: [] }
  for (const payment of overdue) {
    const skip = (reason: string) => result.skipped.push({ paymentId: payment.id, reason })
    const key = String(payment.id)
    if (handling.has(key)) {
      skip('Another run is handling the payment')
      continue
    }
    handling.add(key)
    try {
      const provider = getProvider(pluginConfig, payment.provider)
      if (!provider?.syncPayment) {
        skip(`Provider "${payment.provider}" cannot be asked for a payment's status`)
        continue
      }
      if (!payment.providerId) {
        skip('The payment has no provider payment id')
        continue
      }

      const stored = await provider.syncPayment(payload, pluginConfig, payment)
      const synced = await load(payment.id)
      if (!synced) {
        skip('The payment was deleted meanwhile')
        continue
      }
      if (synced.status !== 'pending') {
        result.updated.push(synced)
        continue
      }
      if (!stored) {
        // The payment is pending in the database, but that is not what the provider just said:
        // its answer was not written (another writer got in between). Canceling now could
        // cancel a payment the provider reported as paid.
        skip("The provider's status could not be stored; the next run asks again")
        continue
      }

      if (provider.isAwaitingCapture?.(synced)) {
        // Not abandoned: the customer authorised the amount and the host has yet to capture it.
        // Canceling here would show a canceled payment for money that can still be collected.
        skip('The payment is authorised and waits for capture')
        continue
      }

      const providerData =
        typeof synced.providerData === 'object' && synced.providerData !== null && !Array.isArray(synced.providerData)
          ? synced.providerData
          : {}
      const outcome = await applyPaymentStatus(
        payload,
        payment.id,
        'canceled',
        // The provider's data as the sync left it, plus the mark of who canceled the payment
        { ...providerData, expiredAt: now.toISOString() } as never,
        pluginConfig,
        { onlyFrom: ['pending'] },
      )
      if (outcome !== 'updated') {
        skip('The payment was changed by another writer meanwhile')
        continue
      }
      const canceled = await load(payment.id)
      if (canceled) {
        result.canceled.push(canceled)
      }
      logger.info(`Payment ${payment.id} was pending since ${payment.createdAt} and is still unpaid at ${payment.provider}; marked canceled`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`Pending payment ${payment.id} could not be checked for expiry (the next run tries again): ${message}`)
      result.failed.push({ error: message, paymentId: payment.id })
    } finally {
      handling.delete(key)
    }
  }
  return result
}
