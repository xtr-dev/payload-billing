import type { PayloadRequest, TaskConfig } from 'payload'
import type { BillingPluginConfig } from './config'
import type { Refund } from './types/index'
import * as core from '../providers/refunds'
import { expirePendingPayments } from '../providers/expiry'

/** Payload jobs task that sends one reserved refund to the provider (`processRefund`). */
export const REFUND_TASK_SLUG = 'billingProcessRefund'
/** Payload jobs task that runs `processPendingRefunds` and then `syncOpenRefunds`. */
export const REFUND_SWEEP_TASK_SLUG = 'billingRefundSweep'

/** Payload jobs task that runs `expirePendingPayments`. */
export const PAYMENT_EXPIRY_TASK_SLUG = 'billingExpirePendingPayments'

/**
 * `req.context` key that stops the refunds collection from queueing a refund job, set by
 * `refundPayment`, which sends the refund itself right after creating it.
 */
export const SKIP_REFUND_JOB_CONTEXT = 'payloadBillingSkipRefundJob'

export interface RefundJobsConfig {
  /** Jobs queue both tasks run in. Default `'default'`. */
  queue?: string
  /**
   * Cron for the sweep task, which retries refunds left `pending` (e.g. by a network error) and
   * polls refunds the provider is still processing. `false` registers the task unscheduled.
   * Default every 5 minutes.
   */
  sweepSchedule?: false | string
}

export const resolveRefundJobs = (
  pluginConfig: BillingPluginConfig,
): null | Required<RefundJobsConfig> => {
  const option = pluginConfig.refundJobs
  if (!option) {
    return null
  }
  const settings = option === true ? {} : option
  return {
    queue: settings.queue ?? 'default',
    sweepSchedule: settings.sweepSchedule ?? '*/5 * * * *',
  }
}

export interface PendingPaymentExpiryConfig {
  /**
   * How long a payment may stay `pending`, counted from its `createdAt`, before the sweep asks
   * the provider about it and cancels it when it is still unpaid. In hours; fractions are
   * allowed. Default 24.
   */
  afterHours?: number
  /** Jobs queue the task runs in. Default `'default'`. */
  queue?: string
  /** Cron for the task. `false` registers the task unscheduled. Default every hour. */
  schedule?: false | string
}

/** How long a payment may stay `pending` when `pendingPaymentExpiry` names no `afterHours`. */
export const DEFAULT_PENDING_PAYMENT_EXPIRY_HOURS = 24

/**
 * The `pendingPaymentExpiry` option with its defaults filled in, or null when the option is not
 * set. Throws for an `afterHours` that is not a positive number: with zero, a negative number or
 * NaN the sweep would cancel payments the customer is paying at this moment, or none at all,
 * and the host should learn that at startup instead of from its payments.
 */
export const resolvePendingPaymentExpiry = (
  pluginConfig: BillingPluginConfig,
): null | Required<PendingPaymentExpiryConfig> => {
  const option = pluginConfig.pendingPaymentExpiry
  if (!option) {
    return null
  }
  const settings = option === true ? {} : option
  const afterHours = settings.afterHours ?? DEFAULT_PENDING_PAYMENT_EXPIRY_HOURS
  if (typeof afterHours !== 'number' || !Number.isFinite(afterHours) || afterHours <= 0) {
    throw new Error(`pendingPaymentExpiry.afterHours must be a positive number of hours, got ${String(afterHours)}`)
  }
  return {
    afterHours,
    queue: settings.queue ?? 'default',
    schedule: settings.schedule ?? '0 * * * *',
  }
}

type ExpiryTask = TaskConfig<{
  input: object
  output: { canceled?: number; failed?: number; skipped?: number; updated?: number }
}>

/**
 * The jobs task of the `pendingPaymentExpiry` option, or none when the option is not set. Like
 * the refund tasks it stays registered for a disabled plugin, unscheduled and doing nothing, so
 * that disabling the plugin does not change the jobs schema.
 */
export function createPaymentExpiryTasks(pluginConfig: BillingPluginConfig): TaskConfig<any>[] {
  const expiry = resolvePendingPaymentExpiry(pluginConfig)
  if (!expiry) {
    return []
  }
  const task: ExpiryTask = {
    slug: PAYMENT_EXPIRY_TASK_SLUG,
    handler: async ({ req }) => {
      if (pluginConfig.disabled) {
        return { output: {} }
      }
      // Without `req`, as for the refund tasks: each payment is read and written as committed
      // data around the call to its provider.
      const result = await expirePendingPayments(req.payload, pluginConfig, { afterHours: expiry.afterHours })
      return {
        output: {
          canceled: result.canceled.length,
          failed: result.failed.length,
          skipped: result.skipped.length,
          updated: result.updated.length,
        },
      }
    },
    label: 'Billing: cancel payments that stayed pending',
    outputSchema: [
      { name: 'canceled', type: 'number' },
      { name: 'updated', type: 'number' },
      { name: 'skipped', type: 'number' },
      { name: 'failed', type: 'number' },
    ],
    ...(expiry.schedule && !pluginConfig.disabled
      ? { schedule: [{ cron: expiry.schedule, queue: expiry.queue }] }
      : {}),
  }
  return [task]
}

type RefundTask = TaskConfig<{
  input: { refundId: Refund['id'] }
  output: { status?: Refund['status'] }
}>
type SweepTask = TaskConfig<{ input: object; output: { processed?: number } }>

export function createRefundTasks(
  pluginConfig: BillingPluginConfig,
): TaskConfig<any>[] {
  const jobs = resolveRefundJobs(pluginConfig)
  if (!jobs) {
    return []
  }
  const processTask: RefundTask = {
    slug: REFUND_TASK_SLUG,
    handler: async ({ input, req }) => {
      // A disabled plugin keeps its tasks registered (so the jobs schema stays) but sends nothing
      if (pluginConfig.disabled) {
        return { output: {} }
      }
      // Without `req`: the job runner gives a task no transaction, and processRefund must read
      // and write committed data around the provider call.
      const refund = await core.processRefund(
        req.payload,
        pluginConfig,
        input.refundId,
      )
      return { output: { status: refund.status } }
    },
    // json keeps the id's type (number on SQL adapters, string on MongoDB)
    inputSchema: [{ name: 'refundId', type: 'json', required: true }],
    label: 'Billing: send refund to provider',
    outputSchema: [{ name: 'status', type: 'text' }],
  }
  const sweepTask: SweepTask = {
    slug: REFUND_SWEEP_TASK_SLUG,
    handler: async ({ req }) => {
      if (pluginConfig.disabled) {
        return { output: {} }
      }
      const processed = await core.processPendingRefunds(
        req.payload,
        pluginConfig,
      )
      await core.syncOpenRefunds(req.payload, pluginConfig)
      return { output: { processed: processed.length } }
    },
    label: 'Billing: send pending refunds and poll open ones',
    outputSchema: [{ name: 'processed', type: 'number' }],
    ...(jobs.sweepSchedule && !pluginConfig.disabled
      ? { schedule: [{ cron: jobs.sweepSchedule, queue: jobs.queue }] }
      : {}),
  }
  return [processTask, sweepTask]
}

/**
 * Queue the job that sends `refund` to the provider, when refund jobs are enabled and the
 * refund is a reservation the plugin should send. Passing `req` writes the job in the same
 * transaction as the refund, so the job exists exactly when the reservation has committed,
 * which `processRefund`'s verify step relies on.
 */
export async function queueRefundJob(
  req: PayloadRequest,
  pluginConfig: BillingPluginConfig,
  refund: Refund,
): Promise<void> {
  const jobs = resolveRefundJobs(pluginConfig)
  if (!jobs || req.context?.[SKIP_REFUND_JOB_CONTEXT]) {
    return
  }
  if (refund.providerId || refund.status !== 'pending' || refund.manual) {
    return
  }
  await req.payload.jobs.queue({
    input: { refundId: refund.id },
    queue: jobs.queue,
    req,
    task: REFUND_TASK_SLUG as never,
  } as never)
}
