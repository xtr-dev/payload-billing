import type { SelectFieldSingleValidation } from 'payload'
import { validations } from 'payload'

/**
 * Validator for a `status` select that always has a value but is not marked `required`.
 *
 * The status fields have a default, so a create may leave them out. Payload's generated types
 * follow a field's `required` flag and take no notice of its default: with `required: true` a
 * host had to pass `status` on every typed create although the default would have filled it in.
 * Without the flag nothing stops an update from clearing the status, and the plugin's status
 * rules have no meaning for a document without one. This validator keeps that rule: it is
 * Payload's own select validation (the value has to be one of the options) with `required`
 * switched on, so an empty value is refused as it was before.
 */
export const validateStatus: SelectFieldSingleValidation = (value, options) =>
  validations.select(value, { ...options, required: true })
