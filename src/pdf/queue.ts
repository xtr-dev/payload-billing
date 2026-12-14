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
 *
 * Neither fewer rounds nor a bound on their time serves as well; measured on SQLite with an
 * invoice of a thousand lines, whose render takes 0.5 s. While one customer kept asking for
 * it over sixty connections, another customer's small PDF took up to 39 s with one round per
 * render and up to 15 s with four, and 200 connections opened at once were all answered after
 * 37 s and 29 s; with thirty rounds that is 1.5 s at the median, 3.7 s at most, and 9 s.
 * Rounds that end once they have taken as long as the render gave 24 s in the first case. What the rounds
 * are for is exactly the work that makes them long: the reads of the requests that came in.
 * What keeps them short is that a requester's request beyond its places is refused before it
 * reads anything, see {@link RenderQueue.hold}.
 */
const RENDER_MS_PER_TURN = 20
const MOST_TURNS_BETWEEN_RENDERS = 30

/**
 * How many requests of one requester that hold no place read their invoice at the same time;
 * the requester's others wait for one of those reads to end. These are the requests that may
 * be answered from a render that is under way for the same requester and the same URL: each
 * reads the invoice itself, because only its own read says whether it may have that document.
 * Nothing else bounds that work: sixty connections of one customer that kept asking for an
 * invoice of a thousand lines kept the database and the thread so busy with reads that
 * another customer's request took half a minute. Four at a time leave a browser that asks
 * twice, or a page that loads a few invoices, unhindered.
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
 * came, and bounds how many endpoint requests may be inside at once, in all ({@link admit})
 * and per requester ({@link hold}).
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
 * one render, see {@link share}. A request takes its requester's place before anything is
 * read for it, see {@link hold}.
 *
 * The queue is per process. Several server processes each have their own.
 */
export class RenderQueue {
  /** Renders running now. */
  private active = 0
  /** Endpoint requests that were admitted and have not left: waiting or rendering. */
  private admitted = 0
  /**
   * Per description of a request (see {@link announce}): for every request with that description
   * that holds a place, a promise that settles once that request knows which document it renders.
   */
  private readonly announced = new Map<string, Set<Promise<void>>>()
  /** The places held per requester, see {@link hold}; a requester without a place has no entry. */
  private readonly heldBy = new Map<string, number>()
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
   * Lets one endpoint request into the queue, or throws {@link InvoicePdfBusyError} when
   * `concurrent + waiting` requests are inside. Returns the function that marks the request
   * as gone, to be called once whatever its outcome.
   *
   * Only the endpoint asks for admission, for a request that holds a place of its requester
   * (see {@link hold}) and has read its invoice. Code of the host that calls `renderInvoicePdf`
   * waits in {@link run} for as long as it takes: a job that renders a hundred invoices must
   * not have most of them refused, and decides itself how many it starts.
   */
  admit(): () => void {
    if (this.admitted >= this.options.concurrent + this.options.waiting) {
      // The renders ahead of a request that came now.
      throw new InvoicePdfBusyError(this.secondsFor(Math.max(this.admitted, this.active + this.waiting.length)))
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

  /**
   * Says that a request which holds a place is about to read and render what `description`
   * names: who asks, for which invoice, and with what else of the request the PDF may depend
   * on. While it is announced, a request with the same description is one that may be answered
   * from the same render, see {@link expecting}.
   *
   * Returns two functions. `settle` is to be called when the request has started its render
   * with {@link share}, so that the requests that wait in {@link expecting} find it there.
   * `withdraw` is to be called once when the request is over, whatever its outcome; it settles
   * too.
   */
  announce(description: string): { settle: () => void; withdraw: () => void } {
    let settle!: () => void
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    let requests = this.announced.get(description)
    if (!requests) {
      requests = new Set()
      this.announced.set(description, requests)
    }
    requests.add(settled)
    return {
      settle,
      withdraw: () => {
        settle()
        requests.delete(settled)
        if (requests.size === 0 && this.announced.get(description) === requests) {
          this.announced.delete(description)
        }
      },
    }
  }

  /**
   * Whether a request with this description holds a place now, see {@link announce}: undefined
   * when none does, and otherwise a promise that is fulfilled when each of them has started
   * its render or is over. A request that waited for it and then looks with {@link joining}
   * finds every render it could share.
   */
  expecting(description: string): Promise<void> | undefined {
    const requests = this.announced.get(description)
    return requests ? Promise.all(requests).then(() => undefined) : undefined
  }

  /**
   * Gives one endpoint request of `requester` one of the requester's places, or throws
   * {@link InvoicePdfBusyError} when the requester holds `perRequester` already. Returns the
   * function that gives the place back, to be called once whatever the request's outcome.
   *
   * The endpoint asks for the place before it reads the invoice, and the place is held while
   * the invoice is read, while the request waits for its render and during the render. So a
   * requester's request beyond its places costs the server no more than its refusal. When the
   * invoice was read first, one customer who sent a different query string with every request
   * over twelve connections always had four reads of a thousand lines under way, and that
   * work between the renders made another customer's small PDF take 14 s on SQLite and 6 s on
   * Postgres and MongoDB, where it takes 0.04 s on its own.
   */
  hold(requester: string): () => void {
    const own = this.heldBy.get(requester) ?? 0
    if (own >= this.options.perRequester) {
      throw new InvoicePdfBusyError(this.secondsFor(own), true)
    }
    this.heldBy.set(requester, own + 1)
    let left = false
    return () => {
      if (!left) {
        left = true
        const remaining = (this.heldBy.get(requester) ?? 1) - 1
        if (remaining > 0) {
          this.heldBy.set(requester, remaining)
        } else {
          this.heldBy.delete(requester)
        }
      }
    }
  }

  /**
   * Runs `read`, the reading of an invoice for a request of `requester` that holds no place,
   * when fewer than {@link READS_AT_ONCE_PER_REQUESTER} such reads of that requester are
   * running; until then it waits behind the requester's earlier ones. Requests of other
   * requesters are not held up.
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
   * it from the request's description (see {@link announce}) and from the invoice as that
   * request's own read returned it, so what is shared is never a document that the second
   * request would not have got itself.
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
