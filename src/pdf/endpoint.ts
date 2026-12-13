import type { Endpoint } from 'payload'

import { APIError } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { invoicePdfFilename, renderInvoicePdf } from './render'

/**
 * `GET /api/<invoices slug>/:id/pdf`: the invoice as a PDF, for whoever may read the invoice.
 *
 * The invoice is read with the requesting user and the collection's `read` access, exactly as
 * `GET /api/<invoices slug>/:id` reads it, and what that read throws is what this endpoint
 * answers: 403 for someone who may read no invoices (anonymous, with the default access), 404
 * for an invoice that does not exist or that the user's access leaves out. So the endpoint
 * tells nobody more about an invoice's existence than the collection's own REST API does.
 *
 * `?download=1` asks the browser to save the file instead of showing it.
 */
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
    const options = pluginConfig.invoicePdf === true || !pluginConfig.invoicePdf ? {} : pluginConfig.invoicePdf
    const filename = invoicePdfFilename(options, { invoice, payload: req.payload, req })
    const disposition = req.searchParams?.get('download') ? 'attachment' : 'inline'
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
