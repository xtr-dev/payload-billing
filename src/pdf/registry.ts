/**
 * Imports of pdfmake that a host handed to the plugin, see `src/exports/pdfmake.ts`. Each is
 * called when the first PDF is rendered. What they resolve to is not typed: its wrapping differs
 * by who ran the import (Node or a bundler), which `moduleValue` in render.ts takes off.
 */
export interface PdfMakeImports {
  /** `import('pdfmake')`. */
  pdfmake: () => Promise<unknown>
  /** `import('pdfmake/fonts/Roboto.js')`, the font the package ships. */
  roboto: () => Promise<unknown>
}

/**
 * Where the registration is kept: on the global object, under a symbol from the global symbol
 * registry. A variable of this module would not do. A bundler may compile the plugin more than
 * once into one server (Next.js builds route handlers and pages as separate bundles, and a
 * package can be bundled in one place and loaded from node_modules in another), and each copy
 * has module variables of its own: the copy that registered would not be the copy that renders.
 * Every copy in the process finds the same symbol.
 */
const REGISTRATION = Symbol.for('@xtr-dev/payload-billing.pdfmake')

/** Sets the imports that `loadPdfMake` uses in place of its own; `undefined` removes them. */
export const registerPdfMake = (imports: PdfMakeImports | undefined): void => {
  ;(globalThis as { [REGISTRATION]?: PdfMakeImports })[REGISTRATION] = imports
}

/** The imports a host registered, or `undefined` when it registered none. */
export const registeredPdfMake = (): PdfMakeImports | undefined => (globalThis as { [REGISTRATION]?: PdfMakeImports })[REGISTRATION]
