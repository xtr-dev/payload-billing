/**
 * Which characters the font of a document can print, and what is printed for the others.
 *
 * A character the font has no glyph for is not just an empty box. pdfmake measures it with the
 * width of the font's "missing glyph" box (in Roboto, less than half the font size), and a PDF
 * viewer draws it a full font size wide. A text that pdfmake aligned by its measured width is
 * then drawn over what stands to its right: a tax label in Japanese was printed over the
 * line's amount, an invoice number in Chinese past the edge of the paper. So such characters
 * are replaced, before the text is laid out, by one the font does have, and measured and drawn
 * widths agree again.
 */

/** Whether the font has a glyph for a code point. */
export type HasGlyph = (codePoint: number) => boolean

/** The part of a pdfmake instance this file uses. */
interface FontSource {
  createPdf: (definition: { content: string[]; defaultStyle: { font: string } }) => { getStream: () => Promise<unknown> }
}

/** The document pdfmake builds, as far as its fonts are concerned: pdfmake's own subclass of pdfkit's document. */
interface FontProvider {
  end?: () => void
  on?: (event: string, listener: () => void) => void
  provideFont?: (family: string, bold: boolean, italics: boolean) => { font?: { hasGlyphForCodePoint?: (codePoint: number) => boolean } }
  resume?: () => void
}

/**
 * Asks pdfmake which characters the fonts of `family` have a glyph for: a function that is true
 * for a code point that both the regular and the bold face can print, the two faces the default
 * template uses. `null` when it cannot be found out.
 *
 * pdfmake opens the font files itself and has no call that tells what is in them. This function
 * makes an empty document and asks the font objects that pdfmake's document gives out
 * (`provideFont`, a method of pdfmake's document class, returning pdfkit's font with the parsed
 * file in `font`). Both are internal to pdfmake and pdfkit. When a version no longer has them,
 * or the font is one of the 14 built-in PDF fonts, which have no file to look into, the answer
 * is `null` and the caller falls back to what it knows without the font.
 */
export const fontCoverage = async (pdfmake: FontSource, family: string): Promise<HasGlyph | null> => {
  try {
    const document = (await pdfmake.createPdf({ content: [''], defaultStyle: { font: family } }).getStream()) as FontProvider
    const faces = [document.provideFont?.(family, false, false), document.provideFont?.(family, true, false)].map((face) => face?.font)
    // The document is a stream that was never read: ending it and letting its output flow away frees it.
    document.on?.('error', () => undefined)
    document.resume?.()
    document.end?.()
    if (faces.every((face) => typeof face?.hasGlyphForCodePoint === 'function')) {
      return (codePoint) => faces.every((face) => face!.hasGlyphForCodePoint!(codePoint))
    }
  } catch {
    // Not knowing the font's coverage is not a reason to fail a render.
  }
  return null
}

/**
 * What the bundled default font, Roboto, can print, for when {@link fontCoverage} could not
 * ask the font: its three scripts, digits, punctuation, currency signs and spaces. An
 * approximation: Roboto lacks a few characters of these classes and has a few outside them.
 */
const IN_DEFAULT_FONT = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\d\p{P}\p{Sc}\p{Zs}\uFFFD]$/u
export const defaultFontCoverage: HasGlyph = (codePoint) => IN_DEFAULT_FONT.test(String.fromCodePoint(codePoint))

/** The line breaks: pdfmake starts a new line for them and prints no glyph. */
const LINE_BREAK = /^[\n\r\v\f\u0085\u2028\u2029]$/
/** White space other than line breaks, and among it the spaces that join what stands around them. */
const SPACE = /^[\t\p{Zs}]$/u
const JOINING_SPACE = /^[\u00A0\u2007\u202F]$/
/**
 * Characters that show nothing in any font: joiners, direction marks, variation selectors, the
 * soft hyphen. pdfkit prints no glyph for them, so they need no replacement and are dropped
 * when the font does not have them.
 */
const INVISIBLE = /^\p{Default_Ignorable_Code_Point}$/u
/** The Unicode replacement character, a question mark in a diamond, and what is used when the font lacks that too. */
const REPLACEMENT = 0xfffd
const LAST_RESORT = '?'

/**
 * `value` with every character the font cannot print replaced by one it can, so that the text
 * is drawn as wide as it was measured:
 *
 * - a letter, digit, symbol, emoji or control character becomes the replacement character
 *   U+FFFD, one per character, or a question mark when the font has no U+FFFD either. The
 *   reader sees that something is missing, and how much;
 * - a space or tab becomes an ordinary space, and a joining space an ordinary no-break space;
 * - a character that is invisible by nature is dropped.
 *
 * Line breaks stay. A text the font can print whole is returned as it is.
 */
export const printableText = (value: string, has: HasGlyph): string => {
  let result = ''
  let changed = false
  // By code point: a character outside the Basic Multilingual Plane is two UTF-16 units and one
  // glyph. Half of such a pair on its own is a character no font has.
  for (const character of value) {
    const codePoint = character.codePointAt(0)!
    if (LINE_BREAK.test(character) || has(codePoint)) {
      result += character
      continue
    }
    changed = true
    if (SPACE.test(character)) {
      const space = JOINING_SPACE.test(character) && has(0xa0) ? '\u00A0' : ' '
      result += has(space.codePointAt(0)!) ? space : ' '
    } else if (!INVISIBLE.test(character)) {
      result += has(REPLACEMENT) ? String.fromCodePoint(REPLACEMENT) : LAST_RESORT
    }
  }
  return changed ? result : value
}

/**
 * Whether the font can print `value` as it is: every character has a glyph, or is one that
 * {@link printableText} replaces without loss (a space, a line break, an invisible character).
 * `false` means a letter, digit or symbol would become a replacement character.
 */
export const canPrint = (value: string, has: HasGlyph): boolean => {
  for (const character of value) {
    if (!has(character.codePointAt(0)!) && !LINE_BREAK.test(character) && !SPACE.test(character) && !INVISIBLE.test(character)) {
      return false
    }
  }
  return true
}
