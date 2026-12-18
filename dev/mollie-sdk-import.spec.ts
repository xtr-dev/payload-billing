// How the Mollie provider finds `createMollieClient` in what `import('@mollie/api-client')`
// returns. The package has no `exports` map, so the two ways it is loaded differ:
// - Node (a `payload` command such as `payload jobs:run`, or a plain Node server) loads the
//   CommonJS build. The module's `default` is the whole `module.exports` object, and
//   `createMollieClient` is a named export.
// - A bundler that reads the package's `module` field (Next.js, Vite) loads the ES build, where
//   `default` is the function itself.
import { spawnSync } from 'node:child_process'

import { expect, test } from 'vitest'

import { mollieClientFactory } from '../src/providers/mollie'

const createMollieClient = () => ({})

test('finds the function in the ES build', () => {
  expect(mollieClientFactory({ default: createMollieClient })).toBe(createMollieClient)
})

test('finds the function in the CommonJS build', () => {
  expect(mollieClientFactory({ createMollieClient, default: { createMollieClient, default: createMollieClient } })).toBe(createMollieClient)
})

test('finds it in the package as Node loads it', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', 'const sdk = await import("@mollie/api-client"); console.log(typeof sdk.default, typeof sdk.createMollieClient)'],
    { encoding: 'utf8' },
  )
  // The shape this test file is about: `default` is not the function under Node.
  expect(result.stdout.trim()).toBe('object function')
})
