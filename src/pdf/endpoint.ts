import type { Endpoint, PayloadRequest } from 'payload'

import { APIError } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { InvoicePdfBusyError } from './queue'
import { invoicePdfFilename, invoicePdfOptions, renderInvoicePdf, renderQueueFor } from './render'

/**
 * Whether the `download` query parameter asks for the file to be saved. `?download`,
 * `?download=1` and any other value do; `?download=0` and `?download=false` say no, as a
 * client that builds the URL from a boolean would write them, and so does leaving it out.
 */
const asksForDownload = (value: null | string | undefined): boolean =>
  value !== null && value !== undefined && !['0', 'false'].includes(value.toLowerCase())

/**
 * The id of the route as Payload's own `GET /api/<slug>/:id` reads it: with numeric ids the
 * text is parsed with `parseFloat`. Handing the text itself to `findByID` lets the database
 * adapter convert it with `Number()`, which reads `0x1` as 1 and a number of thousands of
 * digits as a value the database rejects; the endpoint then answered 200 or 500 where the
 * document's own URL answers 404.
 */
const routeId = (req: PayloadRequest, invoicesSlug: string): number | string | undefined => {
  const id = req.routeParams?.id
  if (typeof id !== 'string') {
    return undefined
  }
  const collection = (req.payload.collections as Record<string, { customIDType?: string } | undefined>)[invoicesSlug]
  const numericIds = req.payload.db.defaultIDType === 'number' && collection?.customIDType !== 'text'
  return numericIds ? Number.parseFloat(id) : id
}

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
 *
 * Renders run one after the other (`invoicePdf.queue`). A request that finds the queue full is
 * answered 503 with a `Retry-After` header, after the read of the invoice and so after the
 * access check: someone who may not read the invoice learns nothing about the server's load
 * and takes no place in the queue.
 */
export const invoicePdfEndpoint = (pluginConfig: BillingPluginConfig, invoicesSlug: string): Omit<Endpoint, 'root'> => ({
  handler: async (req) => {
    const id = routeId(req, invoicesSlug)
    if (id === undefined) {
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

    let leave: () => void
    try {
      leave = renderQueueFor(pluginConfig).admit()
    } catch (error) {
      if (error instanceof InvoicePdfBusyError) {
        // The body has the shape of Payload's own error answers; the header is why this one is built here.
        return Response.json({ errors: [{ message: error.message }] }, { headers: { 'Retry-After': String(error.retryAfterSeconds) }, status: error.status })
      }
      throw error
    }
    try {
      // Before the render: a `filename` function that throws should not cost one.
      const filename = await invoicePdfFilename(invoicePdfOptions(pluginConfig), { invoice, payload: req.payload, req })
      const pdf = await renderInvoicePdf({ invoice, req })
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
    } finally {
      leave()
    }
  },
  method: 'get',
  path: '/:id/pdf',
})
