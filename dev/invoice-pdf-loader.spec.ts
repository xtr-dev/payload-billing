import { afterEach, describe, expect, test, vi } from 'vitest'

import { registeredPdfMake, registerPdfMake } from '../src/pdf/registry'
import { loadPdfMake, shippedFontMissing } from '../src/pdf/render'

// Where pdfmake comes from when a PDF is rendered. A host whose build copies only traced files
// (Next.js `output: 'standalone'`) imports `@xtr-dev/payload-billing/pdfmake`, which registers
// imports that the bundler can see; every other host is served by the import that Node resolves
// at run time. No Payload instance is needed: the loader is a function of the process.

const forget = () => registerPdfMake(undefined)

afterEach(() => {
  forget()
  vi.unstubAllEnvs()
})

/** The error Node throws for an import of a package that is not in node_modules. */
const missing = (specifier: string) => Object.assign(new Error(`Cannot find package '${specifier}' imported from /app/server.js`), { code: 'ERR_MODULE_NOT_FOUND' })

describe('loading pdfmake', () => {
  test('without a registration, Node resolves the package at run time', async () => {
    expect(registeredPdfMake()).toBeUndefined()

    const { pdfmake, roboto } = await loadPdfMake()

    expect(typeof pdfmake.constructor).toBe('function')
    expect(Object.keys(roboto)).toEqual(['Roboto'])
  })

  test('registered imports are used first, and the run-time import is not tried', async () => {
    class FakePdfMake {}
    const instance = new FakePdfMake()
    const fonts = { Roboto: { normal: '/fonts/registered.ttf' } }
    const imports = { pdfmake: vi.fn(() => Promise.resolve({ default: instance })), roboto: vi.fn(() => Promise.resolve({ default: fonts })) }
    registerPdfMake(imports)

    const loaded = await loadPdfMake()

    // The real package is installed in this repository: getting the fake back shows that the
    // registration won.
    expect(loaded.pdfmake).toBe(instance)
    expect(loaded.roboto).toBe(fonts)
    expect(imports.pdfmake).toHaveBeenCalledTimes(1)
    expect(imports.roboto).toHaveBeenCalledTimes(1)
  })

  test('a registered import may resolve to the module itself, as a bundler hands over a CommonJS package', async () => {
    class FakePdfMake {}
    const instance = new FakePdfMake()
    const fonts = { Roboto: { normal: '/fonts/registered.ttf' } }
    registerPdfMake({ pdfmake: () => Promise.resolve(instance), roboto: () => Promise.resolve(fonts) })

    const loaded = await loadPdfMake()

    expect(loaded.pdfmake).toBe(instance)
    expect(loaded.roboto).toBe(fonts)
  })

  test('the registration is shared by every copy of the plugin in the process', () => {
    const imports = { pdfmake: () => Promise.resolve({}), roboto: () => Promise.resolve({}) }
    registerPdfMake(imports)

    // A bundler may compile the plugin into more than one bundle, each with module state of its
    // own. The registration is kept on the global object under a symbol from the global
    // registry, which every copy finds.
    expect((globalThis as Record<symbol, unknown>)[Symbol.for('@xtr-dev/payload-billing.pdfmake')]).toBe(imports)
    expect(registeredPdfMake()).toBe(imports)
  })

  test('the /pdfmake entry registers imports of the installed package', async () => {
    await import('../src/exports/pdfmake')
    const registered = registeredPdfMake()
    expect(registered).toBeDefined()

    const { pdfmake, roboto } = await loadPdfMake()

    expect(typeof pdfmake.constructor).toBe('function')
    expect(pdfmake.constructor.name).toBe('pdfmake')
    expect(Object.keys(roboto)).toEqual(['Roboto'])
  })

  test('a registered import of a package that is not installed is the same 501', async () => {
    registerPdfMake({ pdfmake: () => Promise.reject(missing('pdfmake')), roboto: () => Promise.resolve({}) })

    await expect(loadPdfMake()).rejects.toMatchObject({
      isPublic: true,
      message:
        'Invoice PDFs need the "pdfmake" package, which is not installed. ' +
        'Add it to your project\'s dependencies, for example with "pnpm add pdfmake".',
      status: 501,
    })
  })

  test('another failure of a registered import is passed on as it is', async () => {
    const failure = missing('pdfkit')
    registerPdfMake({ pdfmake: () => Promise.reject(failure), roboto: () => Promise.resolve({}) })

    await expect(loadPdfMake()).rejects.toBe(failure)
  })

  test('in a Next.js standalone server, the 501 says that the build left the package out', async () => {
    // What `.next/standalone/server.js` sets before it starts the server.
    vi.stubEnv('__NEXT_PRIVATE_STANDALONE_CONFIG', '{}')
    registerPdfMake({ pdfmake: () => Promise.reject(missing('pdfmake')), roboto: () => Promise.resolve({}) })

    await expect(loadPdfMake()).rejects.toMatchObject({
      isPublic: true,
      message:
        'Invoice PDFs need the "pdfmake" package, which is not installed. ' +
        'Add it to your project\'s dependencies, for example with "pnpm add pdfmake". ' +
        'This server runs from Next.js standalone output, which holds only the packages the build traced: ' +
        'if pdfmake is in your dependencies, import "@xtr-dev/payload-billing/pdfmake" in your Payload config ' +
        'and add pdfmake to serverExternalPackages, see "Deployment" in docs/invoice-pdf.md.',
      status: 501,
    })
  })
})

describe('a render that cannot read a font file pdfmake ships', () => {
  const shipped = new Set(['/app/node_modules/pdfmake/fonts/Roboto/Roboto-Regular.ttf', '/app/node_modules/pdfmake/fonts/Roboto/Roboto-Medium.ttf'])
  /** The error of `fs` for a file that is not there. */
  const notFound = (path: string) => Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT', path })

  test('says that the build left the file out, and which settings bring it back', () => {
    const error = shippedFontMissing(notFound('/app/node_modules/pdfmake/fonts/Roboto/Roboto-Medium.ttf'), shipped)

    expect(error?.message).toBe(
      'Invoice PDFs: a font file that pdfmake ships is not on the disk (/app/node_modules/pdfmake/fonts/Roboto/Roboto-Medium.ttf). ' +
        'The build of this server left it out, or compiled pdfmake into the server bundle. ' +
        'With Next.js, add pdfmake to serverExternalPackages and its fonts to outputFileTracingIncludes, see "Deployment" in docs/invoice-pdf.md.',
    )
  })

  test('leaves every other failure as it is', () => {
    // A font of the host, which the host put where it said, or not.
    expect(shippedFontMissing(notFound('/app/fonts/NotoSansJP-Regular.ttf'), shipped)).toBeNull()
    expect(shippedFontMissing(Object.assign(new Error('EACCES'), { code: 'EACCES', path: [...shipped][0] }), shipped)).toBeNull()
    expect(shippedFontMissing(new Error('Content cannot fit on a page'), shipped)).toBeNull()
    expect(shippedFontMissing(undefined, shipped)).toBeNull()
  })
})
