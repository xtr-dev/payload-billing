// `@types/pdfmake` describes the package's entry point but not the font file it ships. This
// is the shape of `pdfmake/fonts/Roboto.js`: one family with the paths of its four TTF files.
declare module 'pdfmake/fonts/Roboto.js' {
  import type { TFontDictionary } from 'pdfmake/interfaces'

  const fonts: TFontDictionary
  export default fonts
}
