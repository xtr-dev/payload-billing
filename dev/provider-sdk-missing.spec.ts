import { describe, expect, test } from 'vitest'

import { loadProviderSdk } from '../src/providers/sdk'

// `stripe` and `@mollie/api-client` are optional peer dependencies. Both are installed in this
// repository, so the missing SDK is played by a package name that is not installed: the import
// fails with the module loader's real error. `pnpm test:pack` runs the Stripe and Mollie
// providers themselves in a project that has neither SDK.
describe('loadProviderSdk', () => {
  const notInstalled = '@xtr-dev/payload-billing-sdk-that-is-not-installed'

  test('names the package to install when the SDK is not installed', async () => {
    await expect(loadProviderSdk('Stripe', notInstalled, () => import(notInstalled))).rejects.toThrow(
      `The Stripe provider needs the "${notInstalled}" package, which is not installed. ` +
        `Add it to your project's dependencies, for example with "pnpm add ${notInstalled}".`,
    )
  })

  test('returns the module when the SDK is installed', async () => {
    const sdk = await loadProviderSdk('Stripe', 'stripe', () => import('stripe'))
    expect(typeof sdk.default).toBe('function')
  })

  test('rethrows a missing module that is not the SDK itself, such as one of its dependencies', async () => {
    const error = await loadProviderSdk('Stripe', 'stripe', () => import(notInstalled)).catch((caught) => caught)
    expect(error.code).toBe('ERR_MODULE_NOT_FOUND')
    expect(error.message).toContain(`Cannot find package '${notInstalled}'`)
  })

  test('rethrows any other failure unchanged', async () => {
    const failure = new Error('The SDK threw while loading')
    await expect(loadProviderSdk('Mollie', '@mollie/api-client', () => Promise.reject(failure))).rejects.toBe(failure)
  })
})
