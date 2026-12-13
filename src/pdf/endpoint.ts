import type { Endpoint } from 'payload'

import { APIError } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { invoicePdfFilename, invoicePdfOptions, renderInvoicePdf } from './render'

/**
 * `GET /api/<invoices slug>/:id/pdf`: the invoice as a PDF, for whoever may read the invoice.
 *
 * The invoice is read with the requesting user and the collection's `read` access, exactly as
 * `GET /api/<invoices slug>/:id` reads it, and what that read throws is what this endpoint
 * answers: 403 for someone who may read no invoices (anonymous, with the default access), 404
 * for an invoice that does not exist or that the user's access leaves out. So the endpoint
 * tells nobody more about an invoice's existence than the collection's own REST API does.
 *
 * `?download=1` asks the browser to save the file instead of showing it; see `asksForDownload`.
 *
 * An invoice that cannot be rendered (a field the PDF needs is hidden from this user, the
 * invoice is over `invoicePdf.limits`, the currency is unknown) is answered with the 422 that
 * `renderInvoicePdf` throws, and a server without pdfmake with its 501.
 */
/**
 * Whether the `download` query parameter asks for the file to be saved. `?download`,
 * `?download=1` and any other value do; `?download=0` and `?download=false` say no, as a
 * client that builds the URL from a boolean would write them, and so does leaving it out.
 */
const asksForDownload = (value: null | string | undefined): boolean =>
  value !== null && value !== undefined && !['0', 'false'].includes(value.toLowerCase())

export const invoicePdfEndpoint = (pluginConfig: BillingPluginConfig, invoicesSlug: string): Omit<Endpoint, 'root'> => ({
  handler: async (req) => {
    const id = req.routeParams?.id
    if (typeof id !== 'string' && typeof id !== 'number') {
      throw new APIError('Invoice id is missing', 400)
    }
    const invoice = (await req.payload.findByID({
      id,
      collection: invoicesSlug as never,
      depth: 0,
      overrideAccess: false,
      req,
      user: req.user,
    })) as unknown as Invoice

    const pdf = await renderInvoicePdf({ invoice, req })
    const filename = invoicePdfFilename(invoicePdfOptions(pluginConfig), { invoice, payload: req.payload, req })
    const disposition = asksForDownload(req.searchParams?.get('download')) ? 'attachment' : 'inline'
    return new Response(new Uint8Array(pdf), {
      headers: {
        // An invoice is personal: it must not be kept by a cache between the user and the server.
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `${disposition}; filename="${filename}"`,
        'Content-Length': String(pdf.length),
        'Content-Type': 'application/pdf',
      },
    })
  },
  method: 'get',
  path: '/:id/pdf',
})
