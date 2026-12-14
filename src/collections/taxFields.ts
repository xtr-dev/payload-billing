import type { Field } from 'payload'

import type { BillingPluginConfig, TaxCategoryConfig } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { rateUnits } from '../utils/tax'
import { refusal } from '../utils/refusal'

/**
 * The `taxBreakdown` array that invoices and refunds both store: one row per tax category or
 * rate. The plugin writes it; it is read-only in the admin panel.
 */
export const taxBreakdownField = (description: string): Field => ({
  name: 'taxBreakdown',
  type: 'array',
  admin: {
    description,
    readOnly: true,
  },
  fields: [
    { name: 'taxCategory', type: 'text', admin: { description: 'Tax category key', width: '15%' } },
    { name: 'rate', type: 'number', admin: { description: 'Rate in percent', width: '10%' }, required: true },
    { name: 'label', type: 'text', admin: { width: '20%' } },
    { name: 'reason', type: 'text', admin: { description: 'Why no tax is charged', width: '25%' } },
    { name: 'netAmount', type: 'number', admin: { description: 'Amount without tax, in cents', width: '15%' }, required: true },
    { name: 'taxAmount', type: 'number', admin: { description: 'Tax in cents', width: '15%' }, required: true },
  ],
})

/**
 * Checks the `tax.categories` option when the plugin is configured, so a rate with a typing
 * error stops Payload at startup and not the first invoice that uses the category.
 */
export const validateTaxCategories = (pluginConfig: BillingPluginConfig): Record<string, TaxCategoryConfig> => {
  const categories = pluginConfig.tax?.categories ?? {}
  for (const [key, category] of Object.entries(categories)) {
    if (rateUnits(category?.rate) === null) {
      throw new Error(
        `tax.categories.${key}.rate must be a percentage from 0 to 100 with at most four decimals, got ${String(category?.rate)}`,
      )
    }
  }
  return categories
}

/**
 * The message for a rate that `rateUnits` refused. It repeats the value, because the usual
 * cause is a rate the caller calculated: `0.07 * 100` is 7.000000000000001 in floating point,
 * and a caller who believes to have sent 7 cannot tell that from the rule alone. A rate is
 * never rounded here: the stored line would show another number than the one that was sent.
 */
export const taxRateMessage = (rate: unknown): string => {
  const shown = typeof rate === 'number' ? String(rate) : JSON.stringify(rate)
  const calculated = typeof rate === 'number' && rate >= 0 && rate <= 100
  return (
    `Tax rate must be a percentage from 0 to 100 with at most four decimals, got ${shown}` +
    (calculated ? '. Round a calculated rate to four decimals before sending it, for example Number(rate.toFixed(4))' : '')
  )
}

type InvoiceLine = Invoice['items'][number]

/**
 * Settles the tax fields of the invoice lines that are about to be stored.
 *
 * A line with a `taxCategory` gets the category's rate, label and reason copied onto it, once:
 * a stored line that keeps its category keeps the copy it has, so a rate that is changed in the
 * plugin options afterwards does not reach invoices that exist. A stored line is recognised by
 * its row `id`, which the admin panel sends back and the Local API accepts. A line without a
 * category may carry a plain `taxRate`, with a label and reason of the host's own.
 *
 * Refuses a category that is not configured and a rate the plugin cannot calculate with.
 */
export const resolveLineTax = (
  items: InvoiceLine[],
  storedItems: InvoiceLine[] | null | undefined,
  categories: Record<string, TaxCategoryConfig>,
): InvoiceLine[] =>
  items.map((item, index) => {
    // A category that is not text (a number, an object) is a mistake in the request. Dropping
    // it would store the line without tax and answer as if all were well.
    if (item.taxCategory !== null && item.taxCategory !== undefined && typeof item.taxCategory !== 'string') {
      throw refusal('Tax category must be the key of a tax category, as text', { path: `items.${index}.taxCategory` })
    }
    const taxCategory = typeof item.taxCategory === 'string' && item.taxCategory.trim() !== '' ? item.taxCategory.trim() : null

    if (taxCategory !== null) {
      const stored = item.id ? storedItems?.find((candidate) => candidate.id === item.id) : undefined
      if (stored && stored.taxCategory === taxCategory && typeof stored.taxRate === 'number') {
        return {
          ...item,
          taxCategory,
          taxLabel: stored.taxLabel ?? null,
          taxRate: stored.taxRate,
          taxReason: stored.taxReason ?? null,
        }
      }
      // Own property only: a key such as `constructor` must not find something on the prototype.
      const category = Object.prototype.hasOwnProperty.call(categories, taxCategory) ? categories[taxCategory] : undefined
      if (!category) {
        throw refusal(`Unknown tax category "${taxCategory}"`, { path: `items.${index}.taxCategory` })
      }
      return {
        ...item,
        taxCategory,
        taxLabel: category.label ?? null,
        taxRate: category.rate,
        taxReason: category.reason ?? null,
      }
    }

    if (item.taxRate === null || item.taxRate === undefined) {
      return { ...item, taxCategory: null, taxRate: null }
    }
    if (rateUnits(item.taxRate) === null) {
      throw refusal(taxRateMessage(item.taxRate), { path: `items.${index}.taxRate` })
    }
    return { ...item, taxCategory: null }
  })
