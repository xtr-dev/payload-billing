// For hosts whose build ships only the files it traced: Next.js with `output: 'standalone'`
// (the usual Docker image) and serverless targets. Imported for its effect, once, in the Payload
// config:
//
//   import '@xtr-dev/payload-billing/pdfmake'
//
// The plugin itself imports pdfmake in a way bundlers skip, because the package is optional and
// a host without it must still build. A skipped import is also invisible to the file tracing
// that decides what such a build ships, so the server starts without pdfmake and every invoice
// PDF answers 501. The two imports below are plain ones: the bundler and the tracer follow them,
// with pdfmake's own dependencies and its font files, and the plugin renders with what they
// resolve to instead of importing the package itself.
//
// Only a host that has pdfmake installed can import this file: a bundler fails the build on an
// import of a package that is not there. The imports are still lazy, so pdfmake is loaded when
// the first PDF is rendered and not when the server starts.
import { registerPdfMake } from '../pdf/registry'

registerPdfMake({
  pdfmake: () => import('pdfmake'),
  roboto: () => import('pdfmake/fonts/Roboto.js'),
})
