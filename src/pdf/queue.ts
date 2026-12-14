import { APIError } from 'payload'

import type { InvoicePdfQueueOptions } from './check'

/** HTTP 503: the server is able to render this invoice, only not now. */
const SERVICE_UNAVAILABLE = 503

/**
 * The error an endpoint request gets when it finds no place in the queue: either all places
 * are taken, or the requester holds as many as one requester may (`ownLimit`). The message
 * tells the two apart, because the second is the requester's own doing. `retryAfterSeconds`
 * is for the `Retry-After` header: the time the renders ahead are expected to take.
 */
export class InvoicePdfBusyError extends APIError {
  retryAfterSeconds: number

  constructor(retryAfterSeconds: number, ownLimit = false) {
    super(
      ownLimit
        ? 'The server is already rendering other invoice PDFs for you. Try again in a moment.'
        : 'The server is rendering other invoice PDFs. Try again in a moment.',
      SERVICE_UNAVAILABLE,
      null,
      true,
    )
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
 * After a render the queue also lets the event loop go round a number of times before it
 * starts another, however short the rest is: once for every {@link RENDER_MS_PER_TURN}
 * milliseconds the render took, and at most {@link MOST_TURNS_BETWEEN_RENDERS} times.
 *
 * Time alone does not serve other requests when the requests that came with the render are
 * heavy themselves. Node.js takes one new connection per round of the loop, and with renders
 * of 0.7 s back to back the loop went round about twice per render, so that sixty connections
 * opened at once were taken in over half a minute and a connection opened after them waited
 * that long for its first answer. On an idle server the rounds take no measurable time.
 *
 * The number follows the render's time because on a server that is busy with other work a
 * round can take tens of milliseconds: thirty of them after every small PDF would hold up the
 * next one for seconds, where the render itself kept the thread for 40 ms.
 */
const RENDER_MS_PER_TURN = 20
const MOST_TURNS_BETWEEN_RENDERS = 30

/**
 * How many requests of one requester read their invoice at the same time; the requester's
 * others wait for one of those reads to end. A read is the work a request costs before it has
 * a place in the queue or is refused one, and nothing else bounds it: sixty connections of one
 * customer that kept asking for an invoice of a thousand lines kept the database and the
 * thread so busy with reads that another customer's request took half a minute. Four at a
 * time leave a browser that asks twice, or a page that loads a few invoices, unhindered.
 */
const READS_AT_ONCE_PER_REQUESTER = 4

/**
 * Who a render is for: a request to the endpoint, or a call of `renderInvoicePdf` by host code.
 * The two wait in lines of their own and take turns, so that a job of the host that renders a
 * thousand invoices does not keep every request to the endpoint waiting until it is done, and
 * requests to the endpoint do not stop the job.
 */
export type RenderLane = 'endpoint' | 'host'

/**
 * Lets a set number of renders run at a time in this process, the others in the order they
 * came, and bounds how many endpoint requests may be inside at once, in all and per requester.
 *
 * Why renders wait for each other: a render is synchronous work on the one thread of the
 * process. Fifty that are started together do not finish sooner than fifty in a row; they take
 * turns at pdfmake's few asynchronous steps, so the first answer leaves when the last render is
 * done, nothing else is served in between, and the documents of all fifty are in memory at once.
 * One after the other, each answer leaves when its render is done, and between two renders the
 * process gets to its other requests: after a render the queue rests, see {@link REST_SHARE}.
 *
 * Why a share per requester: with first come first served alone, whoever asks most gets the
 * queue. One customer with twelve connections looping on their own invoice held every place,
 * and every other reader was refused for as long as the loop ran. A requester therefore holds
 * at most `perRequester` places, and requests for the very same document are answered from
 * one render, see {@link share}.
 *
 * The queue is per process. Several server processes each have their own.
 */
export class RenderQueue {
  /** Renders running now. */
  private active = 0
  /** Endpoint requests that were admitted and have not left: waiting or rendering. */
  private admitted = 0
  /** The same count per requester; a requester without a place has no entry. */
  private readonly admittedBy = new Map<string, number>()
  /** A moving average of how long a render took, in milliseconds, for `Retry-After`. Starts at a typical small invoice. */
  private averageMs = 100
  /** The lane of the render that was started last: the next one comes from the other lane when one waits there. */
  private lastLane: RenderLane = 'host'
  private readonly options: InvoicePdfQueueOptions
  /** Per requester: how many reads run now, and the reads that wait for one of them to end, oldest first. */
  private readonly reads = new Map<string, { running: number; waiting: (() => void)[] }>()
  /** The time, on the clock of `performance.now()`, before which no render is started: the rest after the last one. */
  private restUntil = 0
  /** Whether a timer is set that calls {@link next} when the rest is over, so that only one is. */
  private resting = false
  /** How many renders have ended whose rounds of the event loop, see {@link MOST_TURNS_BETWEEN_RENDERS}, are not over. */
  private turning = 0
  /** The work that is under way per key of {@link share}. */
  private readonly underWay = new Map<string, Promise<unknown>>()
  /** The renders that wait for a free place, oldest first. Each entry starts its render. */
  private readonly waiting: { lane: RenderLane; start: () => void }[] = []

  constructor(options: InvoicePdfQueueOptions) {
    this.options = options
  }

  /** Gives a waiting render its place, once the rest after the last render is over. */
  private next(): void {
    if (this.active >= this.options.concurrent || this.waiting.length === 0 || this.turning > 0) {
      return
    }
    const rest = this.restUntil - performance.now()
    if (rest <= 0) {
      // The oldest of the lane that did not have the last turn, or else the oldest of all.
      const other = this.waiting.findIndex((entry) => entry.lane !== this.lastLane)
      this.waiting.splice(Math.max(other, 0), 1)[0]?.start()
    } else if (!this.resting) {
      this.resting = true
      setTimeout(() => {
        this.resting = false
        this.next()
      }, rest)
    }
  }

  /** The whole seconds that `ahead` renders are expected to take, each with the rest after it; at least one. */
  private secondsFor(ahead: number): number {
    return Math.max(1, Math.ceil((ahead * this.averageMs * (1 + REST_SHARE)) / this.options.concurrent / 1000))
  }

  /**
   * Lets one endpoint request of `requester` in, or throws {@link InvoicePdfBusyError} when the
   * requester holds `perRequester` places already or `concurrent + waiting` requests are
   * inside. Returns the function that marks the request as gone, to be called once whatever
   * its outcome.
   *
   * Only the endpoint asks for admission. Code of the host that calls `renderInvoicePdf` waits
   * in {@link run} for as long as it takes: a job that renders a hundred invoices must not have
   * most of them refused, and decides itself how many it starts.
   */
  admit(requester: string): () => void {
    const own = this.admittedBy.get(requester) ?? 0
    if (own >= this.options.perRequester) {
      throw new InvoicePdfBusyError(this.secondsFor(own), true)
    }
    if (this.admitted >= this.options.concurrent + this.options.waiting) {
      // The renders ahead of a request that came now.
      throw new InvoicePdfBusyError(this.secondsFor(Math.max(this.admitted, this.active + this.waiting.length)))
    }
    this.admitted++
    this.admittedBy.set(requester, own + 1)
    let left = false
    return () => {
      if (!left) {
        left = true
        this.admitted--
        const remaining = (this.admittedBy.get(requester) ?? 1) - 1
        if (remaining > 0) {
          this.admittedBy.set(requester, remaining)
        } else {
          this.admittedBy.delete(requester)
        }
      }
    }
  }

  /**
   * Runs `read`, the reading of an invoice for a request of `requester`, when fewer than
   * {@link READS_AT_ONCE_PER_REQUESTER} reads of that requester are running; until then it
   * waits behind the requester's earlier ones. Requests of other requesters are not held up.
   */
  async reading<T>(requester: string, read: () => Promise<T>): Promise<T> {
    let turns = this.reads.get(requester)
    if (!turns) {
      turns = { running: 0, waiting: [] }
      this.reads.set(requester, turns)
    }
    if (turns.running >= READS_AT_ONCE_PER_REQUESTER) {
      // The read that ends hands its turn to this one and leaves `running` as it is.
      await new Promise<void>((start) => turns.waiting.push(start))
    } else {
      turns.running++
    }
    try {
      return await read()
    } finally {
      const following = turns.waiting.shift()
      if (following) {
        following()
      } else if (--turns.running === 0) {
        this.reads.delete(requester)
      }
    }
  }

  /** The work that was started under `key` with {@link share} and has not ended, if any. */
  joining<T>(key: string): Promise<T> | undefined {
    return this.underWay.get(key) as Promise<T> | undefined
  }

  /**
   * Starts `work` and keeps its promise under `key` until it has ended, so that a request for
   * the same thing that arrives meanwhile can take the same result (see {@link joining})
   * instead of a place and a render of its own.
   *
   * The key is the caller's statement of what makes two requests the same. The endpoint builds
   * it from the requester and from the invoice as that requester's own read returned it, so
   * what is shared is never a document that the second request would not have got itself.
   */
  share<T>(key: string, work: () => Promise<T>): Promise<T> {
    const promise = work().finally(() => {
      this.underWay.delete(key)
    })
    this.underWay.set(key, promise)
    return promise
  }

  /**
   * Runs `render` when a place is free. Renders of one lane run in the order they came; the
   * two lanes take turns while both have renders waiting, see {@link RenderLane}.
   */
  async run<T>(render: () => Promise<T>, lane: RenderLane = 'host'): Promise<T> {
    if (this.active >= this.options.concurrent || this.waiting.length > 0 || this.turning > 0 || performance.now() < this.restUntil) {
      await new Promise<void>((start) => {
        this.waiting.push({ lane, start })
        // With a render running, its end starts this one. Without, the queue is resting and
        // nothing else would.
        this.next()
      })
    }
    this.active++
    this.lastLane = lane
    const startedAt = performance.now()
    try {
      return await render()
    } finally {
      this.active--
      const endedAt = performance.now()
      this.averageMs = this.averageMs * 0.8 + (endedAt - startedAt) * 0.2
      this.restUntil = endedAt + Math.min(LONGEST_REST_MS, (endedAt - startedAt) * REST_SHARE)
      // Not started from here, also without a rest: the event loop first delivers this render's
      // answer and serves what arrived while the render kept the thread.
      this.turning++
      let turns = Math.min(MOST_TURNS_BETWEEN_RENDERS, Math.ceil((endedAt - startedAt) / RENDER_MS_PER_TURN))
      const turn = (): void => {
        if (--turns > 0) {
          setImmediate(turn)
        } else {
          this.turning--
          this.next()
        }
      }
      setImmediate(turn)
    }
  }
}
