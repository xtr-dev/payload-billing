// The PDF endpoint when one reader asks for much more than the others, with the queue's
// defaults. The queue renders one PDF at a time and holds a set number of requests. Shared
// first come first served, twelve connections of one customer looping on their own invoice
// took every place, and every other reader, the staff included, was answered 503 for as long
// as the loop ran. So each requester gets a share: one render and one waiting, requests for
// the same document by the same requester are answered from one render, and the places are
// enough for ten customers at once.
//
// In a file of its own because `handleEndpoints` keeps one Payload instance per process, and
// these requests need the default queue.
import type { CollectionConfig, Field, Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { extractText, getDocumentProxy } from 'unpdf'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice } from '../src/plugin/types/index'

import { defineInvoicePdf, renderInvoicePdf } from '../src/exports/pdf'
import { billingPlugin } from '../src/plugin'
import { testEmailAdapter } from './helpers/testEmailAdapter'

let payload: Payload
let config: Awaited<ReturnType<typeof buildConfig>>
let adminToken: string
/** Ten customers, each with a token and two invoices of their own. */
const customers: { email: string; invoices: Invoice[]; token: string }[] = []

/**
 * Held by every render before it starts, through a `beforeRender` hook. A test closes it to keep
 * the requests that were let in inside the queue for as long as it needs.
 */
let gate: Promise<void> = Promise.resolve()
/** The invoice numbers the hook saw, one entry per render that was started. */
const rendered: string[] = []
/** Closes the gate and returns the function that opens it. */
const closeGate = (): (() => void) => {
  let open!: () => void
  gate = new Promise<void>((resolve) => {
    open = resolve
  })
  return open
}

const get = (url: string, token?: string) =>
  handleEndpoints({ config, request: new Request(`http://localhost/api${url}`, { headers: token ? { Authorization: `JWT ${token}` } : {} }) })
const pdfOf = (invoice: Invoice, token?: string) => get(`/invoices/${invoice.id}/pdf`, token)

/** The PDF's text with runs of white space as one space. */
const read = async (response: Response) => {
  // drizzle-kit, which the SQL adapters load to push the schema in tests, adds an enumerable
  // `random` to `Array.prototype`, and pdf.js refuses to start when it finds one.
  if (Object.prototype.propertyIsEnumerable.call(Array.prototype, 'random')) {
    Object.defineProperty(Array.prototype, 'random', { enumerable: false })
  }
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(await response.arrayBuffer())), { mergePages: true })
  return text.replace(/\s+/g, ' ')
}

/** Waits until `done` holds, looking every 20 ms, for at most 20 seconds. */
const until = async (done: () => boolean) => {
  for (let waited = 0; !done() && waited < 20_000; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
/** Lets requests that are on their way read their invoice and reach the queue. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 400))

const createInvoice = (email: string, extra: Record<string, unknown> = {}) =>
  payload.create({
    collection: 'invoices',
    data: {
      billingAddress: { city: 'Paris', country: 'FR', line1: '12 Rue Exemple', postalCode: '75001' },
      currency: 'EUR',
      customerInfo: { email, name: 'Customer' },
      items: [{ description: 'Line', quantity: 1, unitAmount: 100 }],
      ...extra,
    } as never,
  }) as unknown as Promise<Invoice>

/** Hides the invoice's `customerNotes` from everyone but the staff. */
const hideNotesFromCustomers = (fields: Field[]): Field[] =>
  fields.map((field) =>
    'name' in field && field.name === 'customerNotes'
      ? ({ ...field, access: { ...(field as { access?: object }).access, read: ({ req }) => req.user?.collection === 'users' } } as Field)
      : field,
  )

beforeAll(async () => {
  config = await buildConfig({
    admin: { user: 'users' },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'customers', auth: true, fields: [] },
    ],
    db: testDatabaseAdapter({ name: 'pdf-fairness' }),
    email: testEmailAdapter,
    graphQL: { disable: true },
    plugins: [
      billingPlugin({
        collections: {
          invoices: {
            access: {
              read: ({ req }) =>
                req.user?.collection === 'users' ? true : req.user?.collection === 'customers' ? { 'customerInfo.email': { equals: req.user.email } } : false,
            },
            extend: (collection: CollectionConfig) => ({ ...collection, fields: hideNotesFromCustomers(collection.fields) }),
          },
        },
        // No `queue` option: these tests are about its defaults.
        invoicePdf: defineInvoicePdf({
          hooks: {
            beforeRender: [
              async ({ view }) => {
                rendered.push(view.number)
                await gate
              },
            ],
          },
          seller: { name: 'Seller' },
        }),
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
  payload = await getPayload({ config, key: 'pdf-fairness' })
  await payload.create({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } as never })
  adminToken = (await payload.login({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } } as never)).token!
  for (let index = 0; index < 10; index++) {
    const email = `customer${index}@example.com`
    await payload.create({ collection: 'customers' as never, data: { email, password: 'test-password' } as never })
    const { token } = await payload.login({ collection: 'customers', data: { email, password: 'test-password' } } as never)
    customers.push({ email, invoices: [await createInvoice(email), await createInvoice(email)], token: token! })
  }
  // The first render loads pdfmake; done here so that the tests meet a warm renderer.
  expect((await pdfOf(customers[0]!.invoices[0]!, adminToken)).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await payload.db.destroy?.()
})

describe('one customer asks again and again for one invoice of their own', () => {
  test('twelve requests at once are answered from one render, and another customer and the staff get their PDFs meanwhile', async () => {
    const [looping, other] = customers
    const open = closeGate()
    rendered.length = 0

    const loop = Array.from({ length: 12 }, () => pdfOf(looping!.invoices[0]!, looping!.token))
    await until(() => rendered.length >= 1)
    await settle()
    const others = [pdfOf(other!.invoices[0]!, other!.token), pdfOf(other!.invoices[0]!, adminToken)]
    await settle()
    open()
    const answers = await Promise.all([...loop, ...others])

    expect(answers.map((answer) => answer.status)).toEqual(Array.from({ length: 14 }, () => 200))
    // One render for the twelve, one for the other customer and one for the staff member:
    // two requesters never share a render, also not for the same invoice.
    expect(rendered.filter((number) => number === looping!.invoices[0]!.number)).toHaveLength(1)
    expect(rendered.filter((number) => number === other!.invoices[0]!.number)).toHaveLength(2)
    for (const answer of answers) {
      expect(Buffer.from(await answer.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-')
    }
  })

  test('a loop that goes on for a while never costs another customer a 503', async () => {
    const [looping, other] = customers
    gate = Promise.resolve()
    let stop = false
    const loops = Array.from({ length: 12 }, async () => {
      const statuses: number[] = []
      while (!stop) {
        statuses.push((await pdfOf(looping!.invoices[0]!, looping!.token)).status)
      }
      return statuses
    })

    const seen: number[] = []
    for (let round = 0; round < 15; round++) {
      seen.push((await pdfOf(other!.invoices[0]!, other!.token)).status)
      seen.push((await pdfOf(other!.invoices[1]!, adminToken)).status)
    }
    stop = true
    const looped = (await Promise.all(loops)).flat()

    expect(seen).toEqual(Array.from({ length: 30 }, () => 200))
    // The looping customer is served too: every answer is the PDF.
    expect(new Set(looped)).toEqual(new Set([200]))
  })
})

describe('one requester asks for several different invoices at once', () => {
  test('two are taken, one to render and one to wait; the third is told to come back, and others are not affected', async () => {
    const [greedy, other] = customers
    const third = await createInvoice(greedy!.email)
    const open = closeGate()

    const first = pdfOf(greedy!.invoices[0]!, greedy!.token)
    await settle()
    const second = pdfOf(greedy!.invoices[1]!, greedy!.token)
    await settle()
    const refused = await pdfOf(third, greedy!.token)
    const others = [pdfOf(other!.invoices[0]!, other!.token), pdfOf(other!.invoices[1]!, adminToken)]
    await settle()
    open()

    expect(refused.status).toBe(503)
    expect(refused.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
    expect(await refused.json()).toEqual({
      errors: [{ message: 'The server is already rendering other invoice PDFs for you. Try again in a moment.' }],
    })
    expect((await Promise.all([first, second, ...others])).map((answer) => answer.status)).toEqual([200, 200, 200, 200])
    // With its two requests answered, the same customer is served again.
    expect((await pdfOf(third, greedy!.token)).status).toBe(200)
  })
})

describe('ten customers download at the same moment', () => {
  test('each asks for two invoices, and all twenty requests get their PDF', async () => {
    const open = closeGate()
    const requests = customers.flatMap((customer) => customer.invoices.map((invoice) => pdfOf(invoice, customer.token)))
    await settle()
    await settle()
    open()
    const answers = await Promise.all(requests)

    expect(answers.map((answer) => answer.status)).toEqual(Array.from({ length: 20 }, () => 200))
  })
})

describe('a render is shared only between requests that would get the same document', () => {
  test('a customer from whom a field is hidden and a staff member each get their own rendering of one invoice', async () => {
    const customer = customers[2]!
    const invoice = await createInvoice(customer.email, { customerNotes: 'NOTEFORSTAFFONLY' })
    const open = closeGate()
    rendered.length = 0

    const requests = [pdfOf(invoice, adminToken), pdfOf(invoice, customer.token), pdfOf(invoice, adminToken), pdfOf(invoice, customer.token)]
    await settle()
    open()
    const [staff, own, staffAgain, ownAgain] = await Promise.all(requests)

    expect([staff!.status, own!.status, staffAgain!.status, ownAgain!.status]).toEqual([200, 200, 200, 200])
    expect(rendered.filter((number) => number === invoice.number)).toHaveLength(2)
    expect(await read(staff!)).toContain('NOTEFORSTAFFONLY')
    expect(await read(staffAgain!)).toContain('NOTEFORSTAFFONLY')
    expect(await read(own!)).not.toContain('NOTEFORSTAFFONLY')
    expect(await read(ownAgain!)).not.toContain('NOTEFORSTAFFONLY')
  })

  test('a request that read the invoice after it was changed gets the new document, not the render that is waiting', async () => {
    const invoice = await createInvoice(customers[3]!.email, { items: [{ description: 'BEFORECHANGE', quantity: 1, unitAmount: 100 }] })
    const open = closeGate()

    const before = pdfOf(invoice, adminToken)
    await settle()
    await payload.update({ id: invoice.id, collection: 'invoices', data: { items: [{ description: 'AFTERCHANGE', quantity: 1, unitAmount: 100 }] } as never })
    const after = pdfOf(invoice, adminToken)
    await settle()
    open()

    expect(await read(await before)).toContain('BEFORECHANGE')
    const changed = await read(await after)
    expect(changed).toContain('AFTERCHANGE')
    expect(changed).not.toContain('BEFORECHANGE')
  })

  test('a download and a view share a render, another query string gets its own, and who may not read the invoice is refused while it waits', async () => {
    const customer = customers[4]!
    const invoice = customer.invoices[0]!
    const open = closeGate()
    rendered.length = 0

    const plain = pdfOf(invoice, customer.token)
    await settle()
    const download = get(`/invoices/${invoice.id}/pdf?download=1`, customer.token)
    const other = get(`/invoices/${invoice.id}/pdf?variant=2`, customer.token)
    // Another customer asks for the invoice that is being rendered: the answer is the document's own 404.
    const stranger = await pdfOf(invoice, customers[5]!.token)
    const anonymous = await pdfOf(invoice)
    await settle()
    open()

    expect(stranger.status).toBe(404)
    expect(anonymous.status).toBe(403)
    expect((await plain).headers.get('Content-Disposition')).toMatch(/^inline;/)
    expect((await download).headers.get('Content-Disposition')).toMatch(/^attachment;/)
    expect((await other).status).toBe(200)
    expect(rendered.filter((number) => number === invoice.number)).toHaveLength(2)
  })
})

describe('host code that renders many invoices', () => {
  test('a request to the endpoint is served between the renders of the job, not after all of them', async () => {
    gate = Promise.resolve()
    const jobInvoice = customers[6]!.invoices[0]!
    let jobRendersDone = 0

    const job = Promise.all(
      Array.from({ length: 60 }, () =>
        renderInvoicePdf({ id: jobInvoice.id, payload }).then(() => {
          jobRendersDone++
        }),
      ),
    )
    // The job's calls have read their invoices and stand in the queue when the request comes.
    await until(() => jobRendersDone >= 1)
    const answer = await pdfOf(customers[7]!.invoices[0]!, customers[7]!.token)
    const doneWhenAnswered = jobRendersDone
    await job

    expect(answer.status).toBe(200)
    // First come first served, the request was answered after the sixtieth render.
    expect(doneWhenAnswered).toBeLessThan(45)
    expect(jobRendersDone).toBe(60)
  })
})
