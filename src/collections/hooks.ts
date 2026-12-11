import type { Payment } from '../plugin/types/index'
import type {
  CollectionBeforeChangeHook,
  Payload,
  PayloadRequest,
  RequestContext,
  SanitizedCollectionConfig,
  ValidationFieldError,
} from 'payload'
import { beforeChangeTraverseFields, deepCopyObjectSimple, ValidationError } from 'payload'
import { getTransactionID, runAfterCommit } from '@xtr-dev/payload-tx'
import { useBillingPlugin } from '../plugin/index'
import type { PaymentProvider } from '../providers/types'
import { createContextLogger } from '../utils/logger'
import { refusal } from '../utils/refusal'

/**
 * The provider a new payment names, or a thrown error when it cannot be used: the plugin has not
 * finished starting, or no provider is registered under that key.
 */
export const resolvePaymentProvider = (payload: Payload, payment: Partial<Payment>): PaymentProvider => {
  const billing = useBillingPlugin(payload)

  if (!billing) {
    throw new Error(
      'Billing plugin not initialized. Make sure the billingPlugin is properly configured in your Payload config and that Payload has finished initializing. ' +
      'If you are calling this from a Next.js API route or Server Component, ensure you are using getPayload() with the same config instance used in your Payload configuration.'
    )
  }

  const provider = payment.provider ? billing.providerConfig[payment.provider] : undefined
  if (!provider) {
    throw refusal(`Provider ${payment.provider} not found.`, { path: 'provider' })
  }
  return provider
}

export const initProviderPayment = async (payload: Payload, payment: Partial<Payment>): Promise<Partial<Payment>> => {
  // Handle both async and non-async initPayment functions
  return await Promise.resolve(resolvePaymentProvider(payload, payment).initPayment(payload, payment))
}

interface ValidateNewPaymentArgs {
  collection: SanitizedCollectionConfig
  context: RequestContext
  data: Partial<Payment>
  /** The plugin's own `beforeChange` hook, to find out whether host hooks run after it. */
  ownHook: CollectionBeforeChangeHook
  /** Names of the top-level fields the plugin defines, as opposed to fields the host added. */
  pluginFieldNames: ReadonlySet<string>
  req: PayloadRequest
}

/**
 * Validates a new payment the way Payload is going to, before the provider is called for it.
 *
 * Payload runs a collection's `beforeChange` hooks first and validates the fields afterwards.
 * The provider call lives in such a hook, so a create with an invalid field (a status that is
 * no option, a missing currency) used to start a payment at the provider and then fail
 * validation: money could be collected for a payment no document knew about. Payload has no hook
 * between validation and the insert, so the validation is run here as well, on a copy of the
 * data, with the function Payload itself uses for it. A failure throws the `ValidationError`
 * Payload would have thrown a moment later.
 *
 * Two cases are left to Payload's own validation, because refusing them here could refuse a
 * create that would have been stored:
 * - A host hook that runs after the plugin's can still change the data, for example fill a
 *   required field of the host's. When such hooks exist, only errors on the plugin's own fields
 *   refuse the create here; the provider is called with those values, so they have to be right
 *   at this point whatever a later hook does.
 * - A draft of a collection with drafts is not validated by Payload unless the host asked for
 *   that, and whether it did is not visible from a hook.
 *
 * The function runs the fields' `beforeChange` hooks, as Payload's validation does, because a
 * field hook may produce the value that is validated. Those hooks therefore run twice for a
 * create: here on the copy, and again when Payload processes the real data.
 */
export const validateNewPayment = async ({
  collection,
  context,
  data,
  ownHook,
  pluginFieldNames,
  req,
}: ValidateNewPaymentArgs): Promise<void> => {
  if (collection.versions?.drafts && (data as { _status?: string })._status === 'draft') {
    return
  }

  const copy = deepCopyObjectSimple(data) as Record<string, unknown>
  const errors: ValidationFieldError[] = []
  await beforeChangeTraverseFields({
    collection,
    context,
    data: copy,
    doc: {},
    docWithLocales: {},
    errors,
    fieldLabelPath: '',
    fields: collection.fields,
    global: null,
    // Collects the steps that turn localized values into their stored form. They are left
    // unrun: the copy is thrown away.
    mergeLocaleActions: [],
    operation: 'create',
    // Only used by the validation of relationship filter options. A hook is not told whether
    // the caller overrides access, and assuming it does can only let more through, never
    // refuse a create Payload would accept.
    overrideAccess: true,
    parentIndexPath: '',
    parentIsLocalized: false,
    parentPath: '',
    parentSchemaPath: '',
    req,
    siblingData: copy,
    siblingDoc: {},
    siblingDocWithLocales: {},
  })

  const beforeChangeHooks = collection.hooks?.beforeChange ?? []
  // Not found means the host wrapped the hook, and then what runs after it is unknown too.
  const isLastHook = beforeChangeHooks.indexOf(ownHook) === beforeChangeHooks.length - 1
  const blocking = isLastHook
    ? errors
    : errors.filter((error) => pluginFieldNames.has(error.path.split('.')[0] ?? ''))

  if (blocking.length > 0) {
    throw new ValidationError({ collection: collection.slug, errors: blocking, req }, req.t)
  }
}

/**
 * Where a request remembers the provider payment it started for a document that is not stored
 * yet, on a database without transactions. See {@link watchForUnstoredPayment}.
 */
const STARTED_PAYMENT_CONTEXT_KEY = 'billingStartedProviderPayment'

type StartedPayment = { provider: string; providerId: string }

const reportUnstoredPayment = (payload: Payload, { provider, providerId }: StartedPayment): void => {
  createContextLogger(payload, 'Payments Collection').error(
    `Payment ${providerId} was started at provider ${provider}, but its payment document was not stored: ` +
    'the create failed after the provider call. No document refers to it, so a webhook for it is ignored; ' +
    'cancel it at the provider or let it expire there.',
  )
}

/**
 * Makes sure a provider payment whose document never gets stored is at least written to the log
 * with its provider id, so that it can be found and cancelled at the provider.
 *
 * The check before the provider call (see {@link validateNewPayment}) cannot rule that out: the
 * insert itself can fail (the database is unreachable, a unique value is taken), and so can a
 * hook that runs later in the same create. The plugin cannot undo the provider payment, because
 * a provider has no cancel call in its interface.
 *
 * How the failure is noticed depends on the database:
 * - With transactions the create is stored when its transaction commits, also when a hook
 *   failed after the insert, so the report is tied to the transaction: it is made when the
 *   transaction is rolled back or its commit fails.
 * - Without transactions nothing tells a hook that the insert failed. The payment is noted on
 *   the request's context instead; the collection's `afterChange` hook removes the note once
 *   the document is inserted, and the collection's `afterError` hook, which Payload calls for a
 *   failed REST or GraphQL request, reports a note that is still there. A create through the
 *   Local API that fails on such a database is not reported.
 */
export const watchForUnstoredPayment = async (req: PayloadRequest, payment: Partial<Payment>): Promise<void> => {
  if (!payment.provider || !payment.providerId) {
    return
  }
  const started: StartedPayment = { provider: payment.provider, providerId: String(payment.providerId) }

  const transactionID = await getTransactionID(req.payload, req)
  if (transactionID !== undefined) {
    runAfterCommit(req.payload, transactionID, async () => {}, () => reportUnstoredPayment(req.payload, started))
    return
  }

  if (req.context) {
    req.context[STARTED_PAYMENT_CONTEXT_KEY] = started
  }
}

/** Called once the payment document is inserted: the provider payment has its document. */
export const forgetStartedPayment = (context: RequestContext | undefined): void => {
  if (context) {
    delete context[STARTED_PAYMENT_CONTEXT_KEY]
  }
}

/**
 * Reports the provider payment a failed request started and did not store, if any, and forgets
 * it so that it is reported once.
 */
export const reportStartedPaymentOnError = (payload: Payload, context: RequestContext | undefined): void => {
  const started = context?.[STARTED_PAYMENT_CONTEXT_KEY] as StartedPayment | undefined
  if (!started) {
    return
  }
  forgetStartedPayment(context)
  reportUnstoredPayment(payload, started)
}
