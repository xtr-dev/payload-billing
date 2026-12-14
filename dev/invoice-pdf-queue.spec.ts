// Invoice PDFs when many are asked for at once. A render is synchronous work on the one thread
// of the process, so renders that are started together finish together: fifty requests for a
// large invoice kept the server from answering anything for most of a minute and held the
// documents of all fifty in memory. The plugin therefore renders one PDF at a time and lets a
// set number of endpoint requests wait; the ones beyond that are told to come back (503 with
// `Retry-After`).
//
// The endpoint tests are in a file of their own because `handleEndpoints` keeps one Payload
// instance per process, and these requests need a configuration with a small queue.
import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Invoice } from '../src/plugin/types/index'

import { defineInvoicePdf, renderInvoicePdf } from '../src/exports/pdf'
import { InvoicePdfBusyError, RenderQueue } from '../src/pdf/queue'
import { billingPlugin } from '../src/plugin'
import { testEmailAdapter } from './helpers/testEmailAdapter'

/** A promise that settles on a later turn of the event loop, after timers and I/O callbacks had theirs. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('the render queue', () => {
  test('runs one render at a time, in the order they came', async () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 10 })
    const events: string[] = []
    let running = 0
    let mostAtOnce = 0
    const render = (name: string) => async () => {
      running++
      mostAtOnce = Math.max(mostAtOnce, running)
      events.push(`start ${name}`)
      await nextTurn()
      events.push(`end ${name}`)
      running--
      return name
    }

    const results = await Promise.all(['a', 'b', 'c', 'd'].map((name) => queue.run(render(name))))

    expect(results).toEqual(['a', 'b', 'c', 'd'])
    expect(mostAtOnce).toBe(1)
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c', 'start d', 'end d'])
  })

  test('between two renders the event loop gets a turn, so other requests are served', async () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 10 })
    const events: string[] = []
    const render = (name: string) => () => {
      // What a request that arrived during the render is: a callback waiting for the thread.
      setImmediate(() => events.push(`other work after ${name}`))
      events.push(`render ${name}`)
      return Promise.resolve()
    }

    await Promise.all(['a', 'b', 'c'].map((name) => queue.run(render(name))))

    expect(events.slice(0, 5)).toEqual(['render a', 'other work after a', 'render b', 'other work after b', 'render c'])
  })

  test('after a render the queue rests, so that a request of several steps is answered before the next render', async () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 10 })
    const events: string[] = []
    /** A render that keeps the thread for 200 ms, as laying out a large invoice does. */
    const render = (name: string) => () => {
      events.push(`render ${name}`)
      const until = performance.now() + 200
      while (performance.now() < until) {
        // busy on purpose
      }
      return Promise.resolve()
    }
    /** A request that needs the thread six times, as one with five database calls does. */
    const otherRequest = async () => {
      for (let step = 0; step < 6; step++) {
        await nextTurn()
      }
      events.push('other request answered')
    }

    const renders = [queue.run(render('a')), queue.run(render('b')), queue.run(render('c'))]
    const other = otherRequest()
    await Promise.all([...renders, other])

    // Without the rest the request got one step per render and was answered after the last.
    expect(events).toEqual(['render a', 'other request answered', 'render b', 'render c'])
  })

  test('a render that comes while the queue rests waits for the end of the rest', async () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 10 })
    await queue.run(() => {
      const until = performance.now() + 100
      while (performance.now() < until) {
        // busy on purpose
      }
      return Promise.resolve()
    })
    const endedAt = performance.now()

    await queue.run(() => Promise.resolve())

    // A quarter of 100 ms; timers may fire a millisecond early.
    expect(performance.now() - endedAt).toBeGreaterThanOrEqual(20)
  })

  test('a render that fails gives its place to the next', async () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 10 })
    const failing = queue.run(() => Promise.reject(new Error('no font')))
    const next = queue.run(() => Promise.resolve('next'))

    await expect(failing).rejects.toThrow('no font')
    await expect(next).resolves.toBe('next')
  })

  test('concurrent: 2 lets two run together and no more', async () => {
    const queue = new RenderQueue({ concurrent: 2, waiting: 10 })
    let running = 0
    let mostAtOnce = 0
    const render = async () => {
      running++
      mostAtOnce = Math.max(mostAtOnce, running)
      await nextTurn()
      await nextTurn()
      running--
    }

    await Promise.all(Array.from({ length: 7 }, () => queue.run(render)))

    expect(mostAtOnce).toBe(2)
  })

  test('admits as many endpoint requests as render and wait, and refuses the next with the seconds to wait', () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 2 })
    const leave = [queue.admit(), queue.admit(), queue.admit()]

    let refusal: unknown
    try {
      queue.admit()
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(InvoicePdfBusyError)
    expect((refusal as InvoicePdfBusyError).status).toBe(503)
    expect((refusal as InvoicePdfBusyError).retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(Number.isInteger((refusal as InvoicePdfBusyError).retryAfterSeconds)).toBe(true)

    // A request that left makes room for one, also when it reports leaving twice.
    leave[0]!()
    leave[0]!()
    leave.push(queue.admit())
    expect(() => queue.admit()).toThrow(InvoicePdfBusyError)
  })

  test('waiting: 0 admits only what is rendered at once', () => {
    const queue = new RenderQueue({ concurrent: 1, waiting: 0 })
    queue.admit()

    expect(() => queue.admit()).toThrow('The server is rendering other invoice PDFs. Try again in a moment.')
  })
})

describe('GET /api/invoices/:id/pdf when more is asked than the queue holds', () => {
  let payload: Payload
  let config: Awaited<ReturnType<typeof buildConfig>>
  let adminToken: string
  let invoice: Invoice

  const customer = {
    billingAddress: { city: 'Paris', country: 'FR', line1: '12 Rue Exemple', postalCode: '75001' },
    currency: 'EUR',
    customerInfo: { email: 'zoe@example.com', name: 'Zoe Example' },
  }
  /**
   * Held by every render before it starts, through a `beforeRender` hook. A test closes it to
   * keep the admitted requests inside the queue for as long as it needs: without it, how many
   * of a burst are still inside when the last one arrives depends on how fast the database
   * answers each read.
   */
  let gate: Promise<void> = Promise.resolve()
  const get = (url: string, token?: string) =>
    handleEndpoints({ config, request: new Request(`http://localhost/api${url}`, { headers: token ? { Authorization: `JWT ${token}` } : {} }) })

  beforeAll(async () => {
    config = await buildConfig({
      admin: { user: 'users' },
      collections: [{ slug: 'users', auth: true, fields: [] }],
      db: testDatabaseAdapter({ name: 'pdf-queue' }),
      email: testEmailAdapter,
      graphQL: { disable: true },
      plugins: [
        billingPlugin({
          collections: { invoices: { access: { read: ({ req }) => Boolean(req.user) } } },
          // One render at a time and two requests waiting: the fourth request of a burst is refused.
          invoicePdf: defineInvoicePdf({
            hooks: {
              beforeRender: [
                async () => {
                  await gate
                },
              ],
            },
            queue: { concurrent: 1, waiting: 2 },
            seller: { name: 'Seller' },
          }),
        }),
      ],
      secret: 'test-secret_key',
      typescript: { autoGenerate: false },
    })
    payload = await getPayload({ config, key: 'pdf-queue' })
    await payload.create({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } as never })
    adminToken = (await payload.login({ collection: 'users', data: { email: 'admin@example.com', password: 'test-password' } } as never)).token!
    invoice = (await payload.create({
      collection: 'invoices',
      data: { ...customer, items: [{ description: 'Line', quantity: 1, unitAmount: 100 }] } as never,
    })) as unknown as Invoice
    // The first render loads pdfmake; done here so that the burst below meets a warm renderer.
    expect((await get(`/invoices/${invoice.id}/pdf`, adminToken)).status).toBe(200)
  })

  afterAll(async () => {
    await payload.db.destroy?.()
  })

  test('three of eight requests at once get the PDF, five get 503 with Retry-After, and then the endpoint answers again', async () => {
    let open!: () => void
    gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const answered: number[] = []
    const requests = Array.from({ length: 8 }, () =>
      get(`/invoices/${invoice.id}/pdf`, adminToken).then((answer) => {
        answered.push(answer.status)
        return answer
      }),
    )
    // The three that were admitted wait at the gate; the other five are answered meanwhile.
    for (let waited = 0; answered.length < 5 && waited < 20_000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(answered).toEqual([503, 503, 503, 503, 503])
    open()
    const answers = await Promise.all(requests)

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 200, 503, 503, 503, 503, 503])
    for (const answer of answers) {
      if (answer.status === 200) {
        expect(answer.headers.get('Content-Type')).toBe('application/pdf')
        expect(Buffer.from(await answer.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-')
      } else {
        expect(answer.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
        expect(await answer.json()).toEqual({ errors: [{ message: 'The server is rendering other invoice PDFs. Try again in a moment.' }] })
      }
    }

    // Every request has left the queue: the next burst of three is served whole.
    const after = await Promise.all(Array.from({ length: 3 }, () => get(`/invoices/${invoice.id}/pdf`, adminToken)))
    expect(after.map((answer) => answer.status)).toEqual([200, 200, 200])
  })

  test('a request that may not read the invoice gets its 403 or 404 during a burst, not a 503, and takes no place', async () => {
    const [anonymous, missing, ...burst] = await Promise.all([
      get(`/invoices/${invoice.id}/pdf`),
      get('/invoices/999999/pdf', adminToken),
      ...Array.from({ length: 3 }, () => get(`/invoices/${invoice.id}/pdf`, adminToken)),
    ])

    expect(anonymous!.status).toBe(403)
    expect(missing!.status).toBe(404)
    expect(burst.map((answer) => answer.status)).toEqual([200, 200, 200])
  })

  test('an invoice that cannot be rendered frees its place', async () => {
    const unknownCurrency = (await payload.create({
      collection: 'invoices',
      data: { ...customer, items: [{ description: 'Line', quantity: 1, unitAmount: 100 }] } as never,
    })) as unknown as Invoice
    await payload.db.updateOne({ id: unknownCurrency.id, collection: 'invoices', data: { currency: 'ZZ' } })

    for (let round = 0; round < 5; round++) {
      expect((await get(`/invoices/${unknownCurrency.id}/pdf`, adminToken)).status).toBe(422)
    }
    expect((await get(`/invoices/${invoice.id}/pdf`, adminToken)).status).toBe(200)
  })

  test('renderInvoicePdf calls of the host wait their turn without a limit: twelve at once give twelve PDFs', async () => {
    const pdfs = await Promise.all(Array.from({ length: 12 }, () => renderInvoicePdf({ id: invoice.id, payload })))

    expect(pdfs).toHaveLength(12)
    for (const pdf of pdfs) {
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    }
  })
})
