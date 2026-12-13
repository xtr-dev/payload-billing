// testProvider is what a user wires up before they have Stripe or Mollie credentials, so it is
// the first provider code that ever runs for most people, and until now none of it was tested:
// not the enabled:false contract, not initPayment's validation or the checkoutUrl it builds, not
// the four HTTP handlers onConfig registers. initPayment is synchronous and touches only its
// arguments, module state and process.env, so it needs no real payload instance or database.
// Handlers are pulled straight out of the endpoints array onConfig pushes to and called with a
// hand-built req, the same way dev/test-provider-slug.spec.ts drives /process. Run directly
// (`vitest run dev/test-provider.spec.ts`) — it needs no database.
//
// Out of scope, deliberately: the scenario-to-status mapping inside processTestPayment (the
// setTimeout-scheduled outcome of /process) needs faked timers and a real payload, which is a
// second step from the one this file covers.
import vm from 'node:vm'

import type { Payment } from '../src/plugin/types/payments'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { testProvider } from '../src/providers/test'

const ENV_KEYS = ['PAYLOAD_SERVER_URL', 'NEXT_PUBLIC_SERVER_URL', 'PAYLOAD_PUBLIC_SERVER_URL', 'SERVER_URL'] as const

let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = savedEnv[key]
    }
  }
})

function endpointsFor(provider: ReturnType<typeof testProvider>, pluginConfig: any = {}) {
  const config: any = { endpoints: [] }
  provider!.onConfig!(config, pluginConfig)
  const byPath: Record<string, any> = {}
  for (const endpoint of config.endpoints) {
    byPath[endpoint.path] = endpoint.handler
  }
  return byPath
}

describe('testProvider factory', () => {
  it('returns undefined when disabled, which is how a user turns it off in production', () => {
    expect(testProvider({ enabled: false })).toBeUndefined()
  })
})

describe('initPayment validation', () => {
  it('requires amount', () => {
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { currency: 'EUR' })).toThrow('Amount is required')
  })

  it('requires currency', () => {
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { amount: 1000 })).toThrow('Currency is required')
  })

  it('rejects a fractional amount', () => {
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { amount: 1.5, currency: 'EUR' })).toThrow(
      'Invalid amount: must be a non-negative integer within reasonable limits',
    )
  })

  it('rejects a negative amount', () => {
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { amount: -1, currency: 'EUR' })).toThrow(
      'Invalid amount: must be a non-negative integer within reasonable limits',
    )
  })

  it('rejects an amount over the 99999999999 reasonable-limit ceiling', () => {
    // isValidAmount (src/providers/currency.ts) treats this as the other side of the same
    // boundary as the negative-amount case above — worth pinning independently since a
    // regression narrowing or widening the ceiling wouldn't trip either of the other two.
    const provider = testProvider({ enabled: true })!
    expect(() =>
      provider.initPayment(null as any, { amount: 100000000000, currency: 'EUR' }),
    ).toThrow('Invalid amount: must be a non-negative integer within reasonable limits')
  })

  it('rejects a currency that is not a 3-letter code', () => {
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { amount: 1000, currency: 'EURO' })).toThrow(
      'Invalid currency: must be a 3-letter ISO code',
    )
  })

  it('accepts a lowercase currency code, since isValidCurrencyCode uppercases before matching', () => {
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { amount: 1000, currency: 'eur' })).not.toThrow()
  })

  it('accepts a zero amount, since the guard is == null and isValidAmount(0) is true', () => {
    // The payments collection declares min: 1 on this same field (src/collections/payments.ts),
    // so provider and schema disagree about zero. Pinning this down here makes the provider's
    // answer documented rather than an accident of which file you happened to read.
    const provider = testProvider({ enabled: true })!
    expect(() => provider.initPayment(null as any, { amount: 0, currency: 'EUR' })).not.toThrow()
  })
})

describe('initPayment writes back', () => {
  it('sets providerId, checkoutUrl and providerData on the payment it was given', () => {
    const provider = testProvider({ enabled: true, baseUrl: 'https://shop.example' })!
    const payment: Partial<Payment> = { amount: 1999, currency: 'EUR' }
    const result = provider.initPayment(null as any, payment) as Payment

    expect(result.providerId).toMatch(/^test_pay_\d+_[a-z0-9]+$/)
    // Assigned from one variable in the source (paymentUrl) — a regression that splits them
    // would redirect the user somewhere other than where the record says.
    expect(result.checkoutUrl).toBe((result.providerData as any).raw.paymentUrl)
    expect((result.providerData as any).provider).toBe('test')
    expect((result.providerData as any).raw.testMode).toBe(true)
    // Pins the full default scenario list surfaced to the checkout UI, not just its length —
    // a regression reordering or dropping one wouldn't be caught by a count alone.
    expect((result.providerData as any).raw.scenarios.map((s: { id: string }) => s.id)).toEqual([
      'instant-success',
      'delayed-success',
      'cancelled-payment',
      'declined-payment',
      'expired-payment',
      'pending-payment',
    ])
    // initPayment mutates its argument in place; the payments beforeChange hook discards
    // whatever initProviderPayment returns and relies on that mutation.
    expect(payment).toBe(result)
  })
})

describe('checkoutUrl construction', () => {
  it('uses customUiRoute directly when configured', () => {
    const provider = testProvider({ enabled: true, baseUrl: 'https://shop.example', customUiRoute: '/test-payment' })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl).toBe(`https://shop.example/test-payment/${payment.providerId}`)
  })

  it('falls back to the built-in /api endpoint when customUiRoute is unset', () => {
    // dev/payload.config.ts always sets customUiRoute, so this branch is otherwise never run.
    const provider = testProvider({ enabled: true, baseUrl: 'https://shop.example' })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl).toBe(`https://shop.example/api/payload-billing/test/payment/${payment.providerId}`)
  })
})

describe('baseUrl precedence', () => {
  it('prefers testConfig.baseUrl over every env var', () => {
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://next-public.example'
    process.env.PAYLOAD_PUBLIC_SERVER_URL = 'https://payload-public.example'
    process.env.SERVER_URL = 'https://server.example'
    const provider = testProvider({ enabled: true, baseUrl: 'https://config.example' })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://config.example/')).toBe(true)
  })

  it('prefers PAYLOAD_SERVER_URL over every other env var', () => {
    process.env.PAYLOAD_SERVER_URL = 'https://payload-runtime.example'
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://next-public.example'
    process.env.PAYLOAD_PUBLIC_SERVER_URL = 'https://payload-public.example'
    process.env.SERVER_URL = 'https://server.example'
    const provider = testProvider({ enabled: true })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://payload-runtime.example/')).toBe(true)
  })

  it('prefers the runtime env vars over the build-time NEXT_PUBLIC_SERVER_URL', () => {
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://next-public.example'
    process.env.SERVER_URL = 'https://server.example'
    const provider = testProvider({ enabled: true })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://server.example/')).toBe(true)
  })

  it('still falls back to NEXT_PUBLIC_SERVER_URL when it is the only one set', () => {
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://next-public.example'
    const provider = testProvider({ enabled: true })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://next-public.example/')).toBe(true)
  })

  it('prefers PAYLOAD_PUBLIC_SERVER_URL over SERVER_URL', () => {
    process.env.PAYLOAD_PUBLIC_SERVER_URL = 'https://payload-public.example'
    process.env.SERVER_URL = 'https://server.example'
    const provider = testProvider({ enabled: true })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://payload-public.example/')).toBe(true)
  })

  it('falls back to SERVER_URL when it is the only one set', () => {
    process.env.SERVER_URL = 'https://server.example'
    const provider = testProvider({ enabled: true })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://server.example/')).toBe(true)
  })

  it('reads the environment when a payment is created, not when the provider is built', () => {
    const provider = testProvider({ enabled: true })!
    process.env.PAYLOAD_SERVER_URL = 'https://set-after-config.example'
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('https://set-after-config.example/')).toBe(true)
  })

  it('fills {returnToken} in a returnUrl built on the runtime server URL', async () => {
    process.env.PAYLOAD_SERVER_URL = 'https://runtime.example'
    const provider = testProvider({ enabled: true, returnUrl: '/thanks/{returnToken}' })!
    const payment: any = { amount: 500, currency: 'EUR', returnToken: 'tok123' }
    provider.initPayment(null as any, payment)
    const { '/payload-billing/test/payment/:id': handler } = endpointsFor(provider)
    const response = await handler({ url: `/api/payload-billing/test/payment/${payment.providerId}` })
    expect(await response.text()).toContain('https://runtime.example/thanks/tok123')
  })

  it('falls back to http://localhost:3000 when nothing is set', () => {
    const provider = testProvider({ enabled: true })!
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    expect(payment.checkoutUrl?.startsWith('http://localhost:3000/')).toBe(true)
  })
})

describe('/payload-billing/test/config', () => {
  it('defaults testModeIndicators to true and defaultDelay to 1000', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/config': handler } = endpointsFor(provider)
    const response = await handler()
    const body = await response.json()

    expect(body.testModeIndicators).toEqual({
      showWarningBanners: true,
      showTestBadges: true,
      consoleWarnings: true,
    })
    expect(body.defaultDelay).toBe(1000)
  })

  it('lets showWarningBanners: false survive, which ?? permits and || would silently flip back to true', async () => {
    const provider = testProvider({ enabled: true, testModeIndicators: { showWarningBanners: false } })!
    const { '/payload-billing/test/config': handler } = endpointsFor(provider)
    const response = await handler()
    const body = await response.json()

    expect(body.testModeIndicators.showWarningBanners).toBe(false)
  })

  it('lets defaultDelay: 0 survive instead of falling back to 1000', async () => {
    const provider = testProvider({ enabled: true, defaultDelay: 0 })!
    const { '/payload-billing/test/config': handler } = endpointsFor(provider)
    const body = await (await handler()).json()

    expect(body.defaultDelay).toBe(0)
  })
})

describe('/payload-billing/test/status/:id and /payload-billing/test/payment/:id', () => {
  it('status: returns 404 for an unknown but well-formed id', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/status/:id': handler } = endpointsFor(provider)
    const response = await handler({ url: '/api/payload-billing/test/status/test_pay_unknown' } as any)
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body.error).toBe('Payment session not found')
  })

  it('status: returns 400 for an id missing the test_pay_ prefix', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/status/:id': handler } = endpointsFor(provider)
    const response = await handler({ url: '/api/payload-billing/test/status/pay_123' } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toMatch(/^Invalid payment ID format/)
  })

  it('payment: returns 404 for an unknown but well-formed id', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/payment/:id': handler } = endpointsFor(provider)
    const response = await handler({ url: '/api/payload-billing/test/payment/test_pay_unknown' } as any)
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body.error).toBe('Payment session not found')
  })

  it('payment: returns 400 for an id missing the test_pay_ prefix', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/payment/:id': handler } = endpointsFor(provider)
    const response = await handler({ url: '/api/payload-billing/test/payment/pay_123' } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toMatch(/^Invalid payment ID format/)
  })

  it('status: strips the query string before looking up the session', async () => {
    // The status handler extracts the id by splitting the raw URL on '/' then on '?'
    // (test.ts around the status handler). A well-formed-but-unknown id would 404 whether
    // or not the query string was stripped, so this drives a real session through instead —
    // only correct stripping finds it.
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/status/:id': statusHandler } = endpointsFor(provider)
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment

    const response = await statusHandler({
      url: `/api/payload-billing/test/status/${payment.providerId}?foo=bar`,
    } as any)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.status).toBe('pending')
  })

  it('payment: strips the query string before looking up the session', async () => {
    // /payment/:id copies the same split-on-'/' then split-on-'?' extraction (test.ts around
    // the payment handler, not a shared helper). Its 404 for a well-formed unknown id still
    // 404s if '?foo=bar' is left on, because validatePaymentId only checks the test_pay_
    // prefix. A real session looked up as `${providerId}?foo=bar` is the matching pin —
    // only correct stripping finds it and returns the HTML checkout page.
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/payment/:id': paymentHandler } = endpointsFor(provider)
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment

    const response = await paymentHandler({
      url: `/api/payload-billing/test/payment/${payment.providerId}?foo=bar`,
    } as any)
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/html')
    // the checkout page writes the id as a JSON string literal (jsString), not single-quoted
    expect(html).toContain(`providerId: ${JSON.stringify(payment.providerId)}`)
    expect(html).not.toContain(`${payment.providerId}?foo=bar`)
  })
})

describe('/payload-billing/test/process', () => {
  function fakePayload() {
    return {
      find: async () => ({ docs: [] }),
      update: async () => ({}),
    } as any
  }

  it('rejects a non-object body', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const response = await handler({ payload: fakePayload(), json: async () => 'not-an-object' } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('Request body must be a valid JSON object')
  })

  it('rejects a missing paymentId', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const response = await handler({
      payload: fakePayload(),
      json: async () => ({ scenarioId: 'instant-success', method: 'ideal' }),
    } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toMatch(/^providerId is required and must be a string/)
  })

  it('rejects a missing scenarioId', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const response = await handler({
      payload: fakePayload(),
      json: async () => ({ paymentId: 'test_pay_1', method: 'ideal' }),
    } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('scenarioId is required and must be a string')
  })

  it('rejects a missing method', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const response = await handler({
      payload: fakePayload(),
      json: async () => ({ paymentId: 'test_pay_1', scenarioId: 'instant-success' }),
    } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('method is required and must be a string')
  })

  it('rejects a method outside the five valid payment methods', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const response = await handler({
      payload: fakePayload(),
      json: async () => ({ paymentId: 'test_pay_1', scenarioId: 'instant-success', method: 'bitcoin' }),
    } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('method must be one of: ideal, creditcard, paypal, applepay, banktransfer')
  })

  it('rejects an unknown scenarioId for an existing session', async () => {
    const provider = testProvider({ enabled: true })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment

    const response = await handler({
      payload: fakePayload(),
      json: async () => ({ paymentId: payment.providerId, scenarioId: 'nope', method: 'ideal' }),
    } as any)
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.error).toBe('Invalid scenario ID')
  })

  it('accepts a valid scenario, returning the scenario delay', async () => {
    const provider = testProvider({
      enabled: true,
      scenarios: [{ id: 'quick', name: 'Quick', description: 'quick', outcome: 'paid', delay: 5 }],
    })!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment

    // Gives processTestPayment a matching doc to update once its setTimeout fires, so the
    // background run this schedules settles cleanly instead of logging a "not found" error.
    const paymentDoc = { id: 1, provider: 'test', providerId: payment.providerId, status: 'pending' }
    // What the guarded status update (updatePaymentStatus) reads and writes: the payment by
    // provider id and by id, and an adapter without transactions or SQL access.
    const payloadForTimer = {
      db: { beginTransaction: async () => null },
      find: async () => ({ docs: [paymentDoc] }),
      findByID: async () => paymentDoc,
      update: async ({ data }: any) => Object.assign(paymentDoc, data),
    } as any

    const response = await handler({
      payload: payloadForTimer,
      json: async () => ({ paymentId: payment.providerId, scenarioId: 'quick', method: 'ideal' }),
    } as any)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ success: true, status: 'processing', delay: 5 })

    // Let the scheduled processTestPayment settle so no timer is left pending when this test
    // (or the file) finishes.
    await new Promise((resolve) => setTimeout(resolve, 50))
  })

  // Schedules /process with the given provider config and scenario and reports the delay
  // both in the response and in the setTimeout call that processes the payment.
  async function processDelay(config: Parameters<typeof testProvider>[0], scenarioId: string) {
    const provider = testProvider(config)!
    const { '/payload-billing/test/process': handler } = endpointsFor(provider)
    const payment = provider.initPayment(null as any, { amount: 500, currency: 'EUR' }) as Payment
    const paymentDoc = { id: 1, provider: 'test', providerId: payment.providerId, status: 'pending' }
    // What the guarded status update (updatePaymentStatus) reads and writes: the payment by
    // provider id and by id, and an adapter without transactions or SQL access.
    const payloadForTimer = {
      db: { beginTransaction: async () => null },
      find: async () => ({ docs: [paymentDoc] }),
      findByID: async () => paymentDoc,
      update: async ({ data }: any) => Object.assign(paymentDoc, data),
    } as any

    const realSetTimeout = globalThis.setTimeout
    const scheduled: (number | undefined)[] = []
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      scheduled.push(ms)
      return realSetTimeout(fn, 0)
    }) as any)
    try {
      const response = await handler({
        payload: payloadForTimer,
        json: async () => ({ paymentId: payment.providerId, scenarioId, method: 'ideal' }),
      } as any)
      const body = await response.json()
      return { body, scheduled, paymentDoc }
    } finally {
      spy.mockRestore()
      await new Promise((resolve) => realSetTimeout(resolve, 20))
    }
  }

  it('processes the built-in Instant Success scenario (delay 0) without waiting', async () => {
    const { body, scheduled, paymentDoc } = await processDelay({ enabled: true }, 'instant-success')

    expect(body.delay).toBe(0)
    expect(scheduled).toEqual([0])
    expect(paymentDoc.status).toBe('succeeded')
  })

  it('uses delay 0 from a custom scenario over defaultDelay', async () => {
    const { body, scheduled } = await processDelay(
      {
        enabled: true,
        defaultDelay: 4000,
        scenarios: [{ id: 'now', name: 'Now', description: 'now', outcome: 'paid', delay: 0 }],
      },
      'now',
    )

    expect(body.delay).toBe(0)
    expect(scheduled).toEqual([0])
  })

  it('falls back to defaultDelay when a scenario has no delay, and to 1000 without either', async () => {
    const scenario = { id: 'nodelay', name: 'No delay', description: 'none', outcome: 'paid' as const }

    const withDefault = await processDelay({ enabled: true, defaultDelay: 250, scenarios: [scenario] }, 'nodelay')
    expect(withDefault.body.delay).toBe(250)

    const withZeroDefault = await processDelay({ enabled: true, defaultDelay: 0, scenarios: [scenario] }, 'nodelay')
    expect(withZeroDefault.body.delay).toBe(0)

    const without = await processDelay({ enabled: true, scenarios: [scenario] }, 'nodelay')
    expect(without.body.delay).toBe(1000)
  })
})

// Runs the checkout page's inline script against a minimal stand-in DOM and calls its
// pollStatus() with a stubbed status response, to see where the page sends the customer.
describe('checkout page outcome handling', () => {
  async function pageAfterOutcome(outcomeStatus: string) {
    const provider = testProvider({ enabled: true })!
    const payment: any = { amount: 500, currency: 'EUR', redirectUrl: 'https://shop.example/checkout/return?t=abc' }
    provider.initPayment(null as any, payment)
    const { '/payload-billing/test/payment/:id': uiHandler } = endpointsFor(provider)
    const html = await (await uiHandler({ url: `/api/payload-billing/test/payment/${payment.providerId}` })).text()
    // The page has a single inline script block (dev/test-provider-ui-escape.spec.ts checks that)
    const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'))

    const element = () => ({ addEventListener() {}, appendChild() {}, className: '', disabled: false, innerHTML: '', style: {}, textContent: '' })
    // The form answers that no radio button is checked: these tests start at the status poll
    const checkoutForm = { ...element(), querySelector: () => null }
    const elements: Record<string, any> = { checkoutForm, processBtn: element(), status: element() }
    const location = { href: '' }
    const timers: (() => void)[] = []
    const context: any = {
      console: { error() {}, warn() {} },
      document: { getElementById: (id: string) => elements[id] },
      encodeURIComponent,
      fetch: async () => ({ json: async () => ({ status: outcomeStatus }) }),
      // Queue page timers so the test can run the ones pollStatus scheduled, once.
      setTimeout: (fn: () => void) => timers.push(fn),
      window: { location },
    }
    vm.createContext(context)
    new vm.Script(script).runInContext(context)
    await vm.runInContext('pollStatus()', context)
    return { location, status: elements.status, timers }
  }

  for (const outcome of ['paid', 'failed', 'cancelled', 'expired']) {
    it(`returns the customer to the redirect URL after a ${outcome} outcome`, async () => {
      const { location, timers } = await pageAfterOutcome(outcome)
      expect(location.href).toBe('')
      timers.forEach((fn) => fn())
      expect(location.href).toBe('https://shop.example/checkout/return?t=abc')
    })
  }

  it('keeps polling and stays on the page while the payment is pending', async () => {
    const { location, status, timers } = await pageAfterOutcome('pending')

    expect(location.href).toBe('')
    expect(status.className).toBe('status processing')
    // The only scheduled timer is the next poll, not a redirect.
    expect(timers).toHaveLength(1)
  })
})

