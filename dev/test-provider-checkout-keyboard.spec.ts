import vm from 'node:vm'
import { describe, expect, test } from 'vitest'

import { testProvider } from '../src/providers/test.js'

// The checkout page of the test provider has to work without a mouse: choosing a payment method
// and a scenario is the only way to enable "Process Test Payment". The choices are therefore
// native radio buttons in a form, which a browser puts in the tab order, moves between with the
// arrow keys, checks with Space and submits with Enter, and which a screen reader announces with
// their label and group. These tests read the page the endpoint serves and run its script; what
// a browser does with native controls is not tested here.

// The delay keeps the provider from writing the outcome during a test: there is no database here
const never = 999_999_999
const scenarios = [
  { id: 'instant-success', name: 'Instant Success', description: 'Payment succeeds immediately', outcome: 'paid' as const, delay: never },
  { id: 'declined-payment', name: 'Declined Payment', description: 'Payment is declined by the provider', outcome: 'failed' as const, delay: never },
]
const methods = [
  ['ideal', 'iDEAL'],
  ['creditcard', 'Credit Card'],
  ['paypal', 'PayPal'],
  ['applepay', 'Apple Pay'],
  ['banktransfer', 'Bank Transfer'],
]

/** The checkout page of a new test payment, with the endpoint that the page posts to. */
const checkoutPage = async () => {
  const provider = testProvider({ enabled: true, scenarios })!
  const payment: any = { amount: 1234, currency: 'eur' }
  // initPayment does not use its payload argument; it sets payment.providerId
  await provider.initPayment(null as any, payment)
  const config: any = { endpoints: [] }
  provider.onConfig!(config, { collections: {} } as any)
  const endpoint = (path: string) => config.endpoints.find((candidate: any) => candidate.path === path)
  const response: Response = await endpoint('/payload-billing/test/payment/:id').handler({
    url: `/api/payload-billing/test/payment/${payment.providerId}`,
  })
  return { html: await response.text(), payment, processEndpoint: endpoint('/payload-billing/test/process') }
}

/** Every `<label>` of the page with the given class, as its whole markup. */
const labels = (html: string, className: string) =>
  [...html.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/g)].map((match) => match[0]).filter((label) => label.includes(`class="${className}"`))

describe('the markup of the checkout page', () => {
  test('every payment method is a labelled radio button of one group', async () => {
    const { html } = await checkoutPage()
    const found = labels(html, 'method')
    expect(found).toHaveLength(methods.length)
    for (const [id, name] of methods) {
      const label = found.find((candidate) => candidate.includes(`data-method="${id}"`))
      expect(label, `label of ${id}`).toBeDefined()
      expect(label).toContain(`<input type="radio" name="method" value="${id}">`)
      expect(label).toContain(name)
    }
  })

  test('every scenario is a labelled radio button of one group, with its name and description', async () => {
    const { html } = await checkoutPage()
    const found = labels(html, 'scenario')
    expect(found).toHaveLength(scenarios.length)
    for (const scenario of scenarios) {
      const label = found.find((candidate) => candidate.includes(`data-scenario="${scenario.id}"`))
      expect(label, `label of ${scenario.id}`).toBeDefined()
      expect(label).toContain(`<input type="radio" name="scenario" value="${scenario.id}">`)
      expect(label).toContain(scenario.name)
      expect(label).toContain(scenario.description)
    }
  })

  test('each group is a fieldset with a legend, inside a form with a submit button', async () => {
    const { html } = await checkoutPage()
    const form = /<form\b[^>]*id="checkoutForm"[^>]*>([\s\S]*?)<\/form>/.exec(html)?.[1]
    expect(form).toBeDefined()
    const fieldsets = [...form!.matchAll(/<fieldset\b[^>]*>([\s\S]*?)<\/fieldset>/g)].map((match) => match[1])
    expect(fieldsets).toHaveLength(2)
    expect(fieldsets[0]).toMatch(/<legend\b[^>]*>[\s\S]*Select Payment Method[\s\S]*<\/legend>/)
    expect(fieldsets[0]).toContain('name="method"')
    expect(fieldsets[1]).toMatch(/<legend\b[^>]*>[\s\S]*Select Test Scenario[\s\S]*<\/legend>/)
    expect(fieldsets[1]).toContain('name="scenario"')
    expect(form).toMatch(/<button type="submit"[^>]*id="processBtn"[^>]*disabled>/)
  })

  test('the radio buttons stay focusable and the focused choice is outlined', async () => {
    const { html } = await checkoutPage()
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1]
    // display: none, visibility: hidden and the hidden attribute take a control out of the tab
    // order, and a negative tabindex does the same
    const inputRule = /\.method input, \.scenario input \{([^}]*)\}/.exec(css)?.[1]
    expect(inputRule).toBeDefined()
    expect(inputRule).not.toMatch(/display:\s*none|visibility:\s*hidden/)
    expect(html).not.toMatch(/<input[^>]*\s(hidden|tabindex="-1")/)

    const focusRule = /([^{}]*:focus-visible[^{}]*)\{([^}]*)\}/.exec(css)
    expect(focusRule?.[1]).toContain('.method input:focus-visible + .method-card')
    expect(focusRule?.[1]).toContain('.scenario input:focus-visible + .scenario-card')
    expect(focusRule?.[1]).toContain('.process-btn:focus-visible')
    expect(focusRule?.[2]).toMatch(/outline:\s*3px solid/)
  })

  test('the result of processing is announced: the status element is a live region', async () => {
    const { html } = await checkoutPage()
    expect(html).toMatch(/<div id="status"[^>]*role="status"/)
  })
})

describe('the script of the checkout page', () => {
  /**
   * Runs the page's script against the few DOM members it uses. `checked` stands for the radio
   * buttons that are checked, by group name; the test changes it and fires the form's events.
   */
  const runScript = async () => {
    const { html, payment, processEndpoint } = await checkoutPage()
    // The page has a single inline script block (dev/test-provider-ui-escape.spec.ts checks that)
    const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'))

    const element = () => {
      const listeners: Record<string, (event?: any) => any> = {}
      return {
        addEventListener: (type: string, listener: (event?: any) => any) => void (listeners[type] = listener),
        appendChild() {},
        className: '',
        disabled: false,
        innerHTML: '',
        listeners,
        style: {} as Record<string, string>,
        textContent: '',
      }
    }
    const checked: Record<string, string | undefined> = {}
    const checkoutForm = Object.assign(element(), {
      querySelector: (selector: string) => {
        const name = /^input\[name="(\w+)"\]:checked$/.exec(selector)?.[1]
        if (!name) {throw new Error(`unexpected selector ${selector}`)}
        return checked[name] === undefined ? null : { value: checked[name] }
      },
    })
    const processBtn = Object.assign(element(), { disabled: true })
    const status = element()
    const elements: Record<string, unknown> = { checkoutForm, processBtn, status }
    const posted: unknown[] = []
    const sandbox = {
      console,
      document: {
        createTextNode: (text: string) => ({ textContent: text }),
        getElementById: (id: string) => elements[id],
      },
      fetch: async (url: string, options: { body: string }) => {
        if (url !== '/api/payload-billing/test/process') {throw new Error(`unexpected fetch to ${url}`)}
        posted.push(JSON.parse(options.body))
        const response: Response = await processEndpoint.handler({ json: () => Promise.resolve(JSON.parse(options.body)) })
        const data = await response.json()
        return { json: () => Promise.resolve(data) }
      },
      setTimeout() {},
    }
    vm.createContext(sandbox)
    new vm.Script(script).runInContext(sandbox)
    return { checked, checkoutForm, payment, posted, processBtn }
  }

  test('enables the button only when a method and a scenario are both chosen', async () => {
    const { checked, checkoutForm, processBtn } = await runScript()
    expect(processBtn.disabled).toBe(true)

    checked.method = 'paypal'
    checkoutForm.listeners.change()
    expect(processBtn.disabled).toBe(true)

    checked.scenario = 'declined-payment'
    checkoutForm.listeners.change()
    expect(processBtn.disabled).toBe(false)
  })

  test('submitting the form, which Enter does as well as the button, sends the chosen method and scenario', async () => {
    const { checked, checkoutForm, payment, posted, processBtn } = await runScript()
    checked.method = 'paypal'
    checked.scenario = 'declined-payment'
    checkoutForm.listeners.change()

    let defaultPrevented = false
    await checkoutForm.listeners.submit({ preventDefault: () => void (defaultPrevented = true) })

    // Without preventDefault the browser would navigate away with the form's fields in the URL
    expect(defaultPrevented).toBe(true)
    expect(posted).toEqual([{ method: 'paypal', providerId: payment.providerId, scenarioId: 'declined-payment' }])
    // Disabled while the payment is processed, so a second Enter does not submit again
    expect(processBtn.disabled).toBe(true)
  })

  test('submitting with nothing chosen sends nothing', async () => {
    const { checkoutForm, posted } = await runScript()
    await checkoutForm.listeners.submit({ preventDefault() {} })
    expect(posted).toEqual([])
  })
})
