/**
 * How the default template keeps a long word inside its column, and how the limits count the
 * pieces a text is laid out in. Both live here because they have to agree: the template turns
 * every character of a long word into a piece of its own, and the limits have to count it so.
 *
 * The renderer (pdfmake) places a text piece by piece, where a piece is what lies between two
 * places a line may be broken: a word with the white space after it, in most scripts. It never
 * makes a column narrower than its widest piece. So one URL in a line description, wider than
 * the description column, pushed the quantity, price and amount columns to the right and past
 * the edge of the paper. The remedy is to allow a break after every character of a word that is
 * longer than a set number of characters; such a word then needs no more room than one letter
 * and is continued on the next line where its column ends.
 */

/**
 * The longest run of characters without white space that is kept whole, per kind of place. A
 * longer run may be broken after any of its characters.
 *
 * The numbers decide how narrow a column can become, because a column is at least as wide as
 * its longest unbreakable run: 30 characters of body text are some 150 points of the 515 an A4
 * page offers, which leaves room for the other columns of the lines table next to a description
 * and for the invoice's number and dates next to the customer. Ordinary words, also long German
 * compounds and most email addresses, are shorter and stay whole.
 *
 * - `text`: descriptions, names, address lines, notes and every other running text.
 * - `taxLabel`: the lines' tax column and the label cells of the totals, both narrow.
 * - `number`: the invoice number, which is printed whole on one line up to this length and
 *   broken anywhere when it is longer.
 */
export const LONGEST_UNBROKEN = { number: 24, taxLabel: 16, text: 30 } as const

/** A piece of a text node as pdfmake takes it: plain text, or text that may be broken after any character. */
export type TextPiece = { text: string; wordBreak: 'break-all' } | string

/**
 * `value` in the form the default template hands to pdfmake. A text whose runs without white
 * space are all `longestUnbroken` characters or shorter comes back as it is, a string. Otherwise
 * the result is a list of pieces in which each longer run is marked as breakable after any
 * character (`wordBreak: 'break-all'`, which pdfmake has had since 0.3.14) and the text around
 * it is left to break between words as usual.
 */
export const breakable = (value: string, longestUnbroken: number = LONGEST_UNBROKEN.text): string | TextPiece[] => {
  // A text as short as the limit holds no longer run; most texts of an invoice end here.
  if (value.length <= longestUnbroken) {
    return value
  }
  const pieces: TextPiece[] = []
  let plain = ''
  // Splitting on white space with a capture group keeps the white space: runs and gaps alternate.
  for (const part of value.split(/(\s+)/)) {
    if (part.length > longestUnbroken && !/^\s/.test(part)) {
      if (plain) {
        pieces.push(plain)
        plain = ''
      }
      pieces.push({ text: part, wordBreak: 'break-all' })
    } else {
      plain += part
    }
  }
  if (pieces.length === 0) {
    return value
  }
  if (plain) {
    pieces.push(plain)
  }
  return pieces
}

/**
 * Letters, marks and digits of scripts that are written in words: between two of them a line
 * is never broken. Everything else is counted as a possible place to break. That is true for
 * punctuation and symbols, and for Chinese, Japanese and Korean text, where a line may end
 * after any character; for scripts not listed here it counts too many pieces, never too few.
 * The full-width Latin letters (U+FF00 to U+FFEF) belong to the Latin script but are laid out
 * like ideographs, so they are left out.
 */
const WORD_CHARACTER =
  /(?![\uFF00-\uFFEF])[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Thai}\p{M}\p{Nd}]/u
/** A run of such characters, or one character that is not one of them and not white space. */
const PIECE = new RegExp(`(?:${WORD_CHARACTER.source})+|\\S`, 'gu')

/**
 * Punctuation at the start and at the end of a run without white space: opening brackets and
 * quotes before the first word, and closing brackets, quotes and sentence marks after the last.
 * The line breaking rules of Unicode (UAX #14, rules LB13, LB14 and LB19) allow no break after
 * the former or before the latter, so `(see` and `below).` are one piece each. Without this,
 * ordinary prose would count a tenth more words than it is laid out in. Inside a run the same
 * marks do count, since `a!b` and `a)(b` may be broken.
 */
const LEADING_PUNCTUATION = /^[([{"'\u201C\u2018\u00AB]+/
const TRAILING_PUNCTUATION = /[.,;:!?)\]}"'\u201D\u2019\u00BB]+$/

/**
 * How many pieces the renderer lays `value` out in, at most: the "words" that
 * `invoicePdf.limits.words` and `wordsPerText` count.
 *
 * - A run of letters and digits is one word.
 * - Every other character that is not white space is one: a symbol, a punctuation mark inside
 *   a word, a Chinese, Japanese or Korean character. Punctuation around a word belongs to it,
 *   see {@link LEADING_PUNCTUATION}.
 * - Every line break is one, because the renderer starts a new line for it.
 * - A run without white space of more than `longestUnbroken` characters counts once per
 *   character, because {@link breakable} lets it break after each of them.
 *
 * The count is what bounds the time of a render. pdfmake's layout of one text takes time that
 * grows with the square of its pieces, so 20,000 single letters or ideographs in one text cost
 * hundreds of times what the same number of characters in ordinary words cost, and a count of
 * characters alone says nothing about it.
 */
export const countWords = (value: string, longestUnbroken: number = LONGEST_UNBROKEN.text): number => {
  let words = 0
  for (const run of value.split(/\s+/)) {
    if (run.length > longestUnbroken) {
      // One per character, and one for the white space after the run, which the renderer
      // places on its own because it belongs to the next piece of the text.
      words += run.length + 1
    } else if (run !== '') {
      // A run of punctuation only, such as `...`, is one piece.
      words += run.replace(LEADING_PUNCTUATION, '').replace(TRAILING_PUNCTUATION, '').match(PIECE)?.length ?? 1
    }
  }
  // A line break is white space to the split above, and a piece of its own to the renderer.
  // `\r\n` is one line break.
  return words + (value.match(/\r\n|[\n\r\u2028\u2029\v\f\u0085]/g)?.length ?? 0)
}
