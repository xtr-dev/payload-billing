import type { InvoicePdfOption } from '../plugin/config'
import type { InvoicePdfConfig } from './types'

/**
 * Types the plugin's `invoicePdf` option. It returns the object it was given.
 *
 * `billingPlugin` accepts any object for `invoicePdf`, because the precise type needs pdfmake's
 * types and the main entry point stays free of them. Writing the option through this function
 * checks every option and types the arguments of `hooks.beforeRender` and `template`:
 *
 * ```typescript
 * billingPlugin({
 *   invoicePdf: defineInvoicePdf({
 *     seller: { name: 'Example Studio B.V.' },
 *     hooks: { beforeRender: [({ sections, view }) => { ... }] },
 *   }),
 * })
 * ```
 */
export const defineInvoicePdf = (config: InvoicePdfConfig): InvoicePdfOption => config as unknown as InvoicePdfOption
