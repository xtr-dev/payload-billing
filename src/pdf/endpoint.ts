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
 * What a request asks for, as far as that is known before the invoice is read: who asks, the
 * invoice's id, and the locale, the language and the query string, which the option functions
 * and hooks of the host get with the request and may print. `download` is left out of the
 * query string, because it only changes a header of the answer.
 *
 * Two requests with the same description that also read the same document get the same PDF,
 * see {@link sharingKey}. The description decides nothing about a requester's places: a
 * request that is the only one with its description needs a place like any other, so a
 * different query string on every request gets a requester no more than its places.
 */
const descriptionOf = (req: PayloadRequest, requester: string, id: number | string): string => {
  const query = new URLSearchParams(req.searchParams)
  query.delete('download')
  query.sort()
  return JSON.stringify([requester, id, req.locale ?? null, req.i18n?.language ?? null, query.toString()])
}

/**
 * The key under which requests share one render: equal for two requests only when they have
 * the same description, so come from the same requester, and their own reads returned the
 * same invoice, field for field.
 *
 * It is made from the document as this request read it, with this user's access, and not from
 * the invoice's id and time of change. Field-level read access gives two users different
 * documents for one invoice, and a function of the host may decide access by anything; with
 * the content in the key, a request can only ever be handed a rendering of the very document
 * it was allowed to read a moment ago. The requester is in the key as well, because the
 * option functions and hooks of the host get the request and may print something that depends
 * on its user.
 */
const sharingKey = (description: string, invoice: Invoice): string =>
  createHash('sha256')
    .update(JSON.stringify([description, invoice]))
    .digest('base64')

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
 * Renders run one after the other (`invoicePdf.queue`), and a requester holds a set number of
 * places. The order of a request:
 *
 * 1. It takes one of its requester's places, before anything is read for it. A requester that
 *    holds all its places is answered 503 with a `Retry-After` header here, also for an
 *    invoice that does not exist or that the requester may not read: the refusal says
 *    something about the requester's own requests only, and it costs the server no read.
 * 2. It reads the invoice, once. What that read throws is the answer (403, 404).
 * 3. It takes one of the queue's places, or is answered 503 when all are taken. This comes
 *    after the read and so after the access check: someone who may not read the invoice
 *    takes no place of the queue and does not learn that it is full.
 * 4. It renders, and gives both places back when it is answered.
 *
 * Requests of one requester for the same document are answered from one render. A request
 * that arrives while one with the same description (see `descriptionOf`) holds a place takes
 * no place of its own: it reads the invoice itself, so access is checked for each, and when
 * that read returned the same document as the request it found, it takes that request's
 * result (see `sharingKey`). When it read something else, because the invoice was changed in
 * between, it goes on from step 1 with the document it has. The reads of such requests run a
 * few at a time per requester, see `RenderQueue.reading`; a requester with many connections
 * waits for its own reads and holds up nobody else's. Nothing is kept once the render has
 * been answered: the PDF also depends on what the host's option functions and hooks read
 * elsewhere, and the plugin cannot know when that changes.
 */
export const invoicePdfEndpoint = (pluginConfig: BillingPluginConfig, invoicesSlug: string): Omit<Endpoint, 'root'> => ({
  handler: async (req) => {
    const id = routeId(req, invoicesSlug)
    if (id === undefined) {
      throw new APIError('Invoice id is missing', 400)
    }
    const queue = renderQueueFor(pluginConfig)
    const requester = requesterOf(req)
    const description = descriptionOf(req, requester, id)
    const read = async () =>
      (await req.payload.findByID({
        id,
        collection: invoicesSlug as never,
        depth: 0,
        overrideAccess: false,
        req,
        user: req.user,
      })) as unknown as Invoice

    /** What this request holds and has to give back when it is over: its requester's place, its announcement, the queue's place. */
    const held: (() => void)[] = []
    /** Set once this request holds a place of its requester: tells the requests that wait for it that its render is under way. */
    let settle: (() => void) | undefined
    const takeOwnPlace = (): void => {
      held.push(queue.hold(requester))
      const announcement = queue.announce(description)
      held.push(announcement.withdraw)
      settle = announcement.settle
    }

    try {
      let invoice: Invoice
      const sameUnderWay = queue.expecting(description)
      if (sameUnderWay) {
        // Its own read, for its own access, and then the document of the request it may share with.
        invoice = await queue.reading(requester, read)
        await sameUnderWay
      } else {
        takeOwnPlace()
        invoice = await read()
      }

      // Before the render: a `filename` function that throws should not cost one.
      const filename = await invoicePdfFilename(invoicePdfOptions(pluginConfig), { invoice, payload: req.payload, req })
      const key = sharingKey(description, invoice)

      let pdf: Buffer
      const underWay = queue.joining<Buffer>(key)
      if (underWay) {
        pdf = await underWay
      } else {
        if (!settle) {
          // The request it could have shared with rendered another document, or is over.
          takeOwnPlace()
        }
        held.push(queue.admit())
        const rendering = queue.share(key, () => renderInvoicePdfInLane({ invoice, req }, 'endpoint'))
        settle?.()
        pdf = await rendering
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
    } catch (error) {
      if (error instanceof InvoicePdfBusyError) {
        // The body has the shape of Payload's own error answers; the header is why this one is built here.
        return Response.json({ errors: [{ message: error.message }] }, { headers: { 'Retry-After': String(error.retryAfterSeconds) }, status: error.status })
      }
      throw error
    } finally {
      for (const giveBack of held) {
        giveBack()
      }
    }
  },
  method: 'get',
  path: '/:id/pdf',
})
