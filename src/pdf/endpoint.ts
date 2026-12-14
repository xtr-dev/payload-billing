import type { Endpoint, PayloadRequest } from 'payload'

import { createHash } from 'node:crypto'
import { APIError } from 'payload'

import type { BillingPluginConfig } from '../plugin/config'
import type { Invoice } from '../plugin/types/index'

import { InvoicePdfBusyError } from './queue'
import { invoicePdfFilename, invoicePdfOptions, renderInvoicePdfInLane, renderQueueFor } from './render'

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
 * Who asks, for the share of the queue that one requester may take: the logged-in user (also
 * one that came with an API key), by collection and id. Requests without a user are one
 * requester together. Nothing else that a request carries says reliably who sent it: an
 * address in a forwarding header is whatever the client wrote there.
 */
const requesterOf = (req: PayloadRequest): string => (req.user ? `user:${req.user.collection}:${String(req.user.id)}` : 'anonymous')

/**
 * The key under which requests share one render: equal for two requests only when they come
 * from the same requester and their own reads returned the same invoice, field for field.
 *
 * It is made from the document as this request read it, with this user's access, and not from
 * the invoice's id and time of change. Field-level read access gives two users different
 * documents for one invoice, and a function of the host may decide access by anything; with
 * the content in the key, a request can only ever be handed a rendering of the very document
 * it was allowed to read a moment ago. The requester is in the key as well, because the
 * option functions and hooks of the host get the request and may print something that depends
 * on its user. So are the locale, the language and the query string, which they may read too;
 * `download` is left out, because it only changes a header of the answer.
 */
const sharingKey = (req: PayloadRequest, requester: string, invoice: Invoice): string => {
  const query = new URLSearchParams(req.searchParams)
  query.delete('download')
  query.sort()
  return createHash('sha256')
    .update(JSON.stringify([requester, req.locale ?? null, req.i18n?.language ?? null, query.toString(), invoice]))
    .digest('base64')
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
 * Renders run one after the other (`invoicePdf.queue`). A request that finds the queue full, or
 * whose requester already holds the places one requester may hold, is answered 503 with a
 * `Retry-After` header, after the read of the invoice and so after the access check: someone
 * who may not read the invoice learns nothing about the server's load and takes no place in
 * the queue.
 *
 * The reads of one requester run a few at a time, see `RenderQueue.reading`; a requester with
 * many connections waits for its own reads and holds up nobody else's.
 *
 * Requests of one requester for the same document are answered from one render: a request
 * that finds such a render waiting or running takes its result and no place of its own. Every
 * request still reads the invoice itself first, so access is checked for each, and a request
 * that read a changed invoice gets a render of its own (see `sharingKey`). Nothing is kept
 * once the render has been answered: the PDF also depends on what the host's option functions
 * and hooks read elsewhere, and the plugin cannot know when that changes.
 */
export const invoicePdfEndpoint = (pluginConfig: BillingPluginConfig, invoicesSlug: string): Omit<Endpoint, 'root'> => ({
  handler: async (req) => {
    const id = routeId(req, invoicesSlug)
    if (id === undefined) {
      throw new APIError('Invoice id is missing', 400)
    }
    const queue = renderQueueFor(pluginConfig)
    const requester = requesterOf(req)
    // A few at a time per requester, so that many connections of one cannot keep the database busy.
    const invoice = await queue.reading(
      requester,
      async () =>
        (await req.payload.findByID({
          id,
          collection: invoicesSlug as never,
          depth: 0,
          overrideAccess: false,
          req,
          user: req.user,
        })) as unknown as Invoice,
    )

    // Before the render: a `filename` function that throws should not cost one.
    const filename = await invoicePdfFilename(invoicePdfOptions(pluginConfig), { invoice, payload: req.payload, req })
    const key = sharingKey(req, requester, invoice)

    let pdf: Buffer
    const underWay = queue.joining<Buffer>(key)
    if (underWay) {
      pdf = await underWay
    } else {
      let leave: () => void
      try {
        leave = queue.admit(requester)
      } catch (error) {
        if (error instanceof InvoicePdfBusyError) {
          // The body has the shape of Payload's own error answers; the header is why this one is built here.
          return Response.json({ errors: [{ message: error.message }] }, { headers: { 'Retry-After': String(error.retryAfterSeconds) }, status: error.status })
        }
        throw error
      }
      pdf = await queue.share(key, async () => {
        try {
          return await renderInvoicePdfInLane({ invoice, req }, 'endpoint')
        } finally {
          leave()
        }
      })
    }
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
