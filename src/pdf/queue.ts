import { APIError } from 'payload'

import type { InvoicePdfQueueOptions } from './check'

/** HTTP 503: the server is able to render this invoice, only not now. */
const SERVICE_UNAVAILABLE = 503

/**
 * The error an endpoint request gets when as many requests as `queue.waiting` allows are
 * already waiting for a render. `retryAfterSeconds` is for the `Retry-After` header: the time
 * the renders that are running and waiting are expected to take.
 */
export class InvoicePdfBusyError extends APIError {
  retryAfterSeconds: number

  constructor(retryAfterSeconds: number) {
    super('The server is rendering other invoice PDFs. Try again in a moment.', SERVICE_UNAVAILABLE, null, true)
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * After a render the queue starts no other for this share of the time the render took, and for
 * at most {@link LONGEST_REST_MS}. A request for something else needs the thread several times,
 * once after each of its database calls. If the next render started on the very next turn of
 * the event loop, such a request would get one step done per render and be answered only after
 * several of them (measured: a request for the current user took 2.4 s behind renders of 0.75 s).
 * With a rest of a quarter, other requests get a fifth of the time while PDFs are queued.
 */
const REST_SHARE = 0.25
const LONGEST_REST_MS = 250

/**
 * Lets a set number of renders run at a time in this process, the others in the order they
 * came, and bounds how many endpoint requests may be inside at once.
 *
 * Why renders wait for each other: a render is synchronous work on the one thread of the
 * process. Fifty that are started together do not finish sooner than fifty in a row; they take
 * turns at pdfmake's few asynchronous steps, so the first answer leaves when the last render is
 * done, nothing else is served in between, and the documents of all fifty are in memory at once.
 * One after the other, each answer leaves when its render is done, and between two renders the
 * process gets to its other requests: after a render the queue rests, see {@link REST_SHARE}.
 *
 * The queue is per process. Several server processes each have their own.
 */
export class RenderQueue {
  /** Renders running now. */
  private active = 0
  /** Endpoint requests that were admitted and have not left: reading, waiting or rendering. */
  private admitted = 0
  /** A moving average of how long a render took, in milliseconds, for `Retry-After`. Starts at a typical small invoice. */
  private averageMs = 100
  private readonly options: InvoicePdfQueueOptions
  /** The time, on the clock of `performance.now()`, before which no render is started: the rest after the last one. */
  private restUntil = 0
  /** Whether a timer is set that calls {@link next} when the rest is over, so that only one is. */
  private resting = false
  /** The renders that wait for a free place, oldest first. Each entry starts its render. */
  private readonly waiting: (() => void)[] = []

  constructor(options: InvoicePdfQueueOptions) {
    this.options = options
  }

  /** Gives the next waiting render its place, once the rest after the last render is over. */
  private next(): void {
    if (this.active >= this.options.concurrent || this.waiting.length === 0) {
      return
    }
    const rest = this.restUntil - performance.now()
    if (rest <= 0) {
      this.waiting.shift()?.()
    } else if (!this.resting) {
      this.resting = true
      setTimeout(() => {
        this.resting = false
        this.next()
      }, rest)
    }
  }

  /**
   * Lets one endpoint request in, or throws {@link InvoicePdfBusyError} when `concurrent +
   * waiting` requests are inside already. Returns the function that marks the request as gone,
   * to be called once whatever its outcome.
   *
   * Only the endpoint asks for admission. Code of the host that calls `renderInvoicePdf` waits
   * in {@link run} for as long as it takes: a job that renders a hundred invoices must not have
   * most of them refused, and decides itself how many it starts.
   */
  admit(): () => void {
    if (this.admitted >= this.options.concurrent + this.options.waiting) {
      // The renders ahead of a request that came now, each with the rest after it.
      const ahead = Math.max(this.admitted, this.active + this.waiting.length)
      const seconds = (ahead * this.averageMs * (1 + REST_SHARE)) / this.options.concurrent / 1000
      throw new InvoicePdfBusyError(Math.max(1, Math.ceil(seconds)))
    }
    this.admitted++
    let left = false
    return () => {
      if (!left) {
        left = true
        this.admitted--
      }
    }
  }

  /** Runs `render` when a place is free, after the renders that were waiting before it. */
  async run<T>(render: () => Promise<T>): Promise<T> {
    if (this.active >= this.options.concurrent || this.waiting.length > 0 || performance.now() < this.restUntil) {
      await new Promise<void>((start) => {
        this.waiting.push(start)
        // With a render running, its end starts this one. Without, the queue is resting and
        // nothing else would.
        this.next()
      })
    }
    this.active++
    const startedAt = performance.now()
    try {
      return await render()
    } finally {
      this.active--
      const endedAt = performance.now()
      this.averageMs = this.averageMs * 0.8 + (endedAt - startedAt) * 0.2
      this.restUntil = endedAt + Math.min(LONGEST_REST_MS, (endedAt - startedAt) * REST_SHARE)
      // Not started from here, also without a rest: a new turn of the event loop first delivers
      // this render's answer and serves what arrived while the render kept the thread.
      setImmediate(() => this.next())
    }
  }
}
