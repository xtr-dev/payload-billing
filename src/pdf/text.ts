/**
 * How the default template keeps a text inside its column, and how the limits count the pieces
 * a text is laid out in. Both live here because they have to agree: the template decides where
 * a text may be broken, and the limits have to count the pieces that makes.
 *
 * The renderer (pdfmake) places a text piece by piece, where a piece is what lies between two
 * places a line may be broken. It never makes a column narrower than its widest piece. So one
 * URL in a line description, wider than the description column, pushed the quantity, price and
 * amount columns to the right and past the edge of the paper. And the time it takes to lay out
 * one piece grows faster than the piece's length: a single piece of 20,000 characters took
 * four to nine seconds.
 *
 * Where pdfmake breaks a line is decided by the Unicode line breaking algorithm (UAX #14), and
 * that is not "at every space". It does not break at a no-break space, not between two em
 * dashes that have a space between them, not before an exclamation mark or a slash that follows
 * a space, not after an opening bracket that is followed by one. A text of thousands of words
 * can so be a single piece. This file therefore does not leave the decision to pdfmake: it
 * cuts a text into runs and gaps by a rule of its own, and for every place where its rule and
 * pdfmake's could differ it tells pdfmake outright that a break is allowed there. The mark for
 * that is `wordBreak: 'break-all'` on a fragment of the text, which pdfmake has had since
 * 0.3.14 and which allows a break after each character of the fragment, whatever follows.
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

/**
 * The longest runs for an invoice that did not fit the page with {@link LONGEST_UNBROKEN}: its
 * figures are so long, or its words so wide, that the columns next to each other need more than
 * the page's width. With runs of at most six characters kept whole, a column of text needs no
 * more than some fifty points, and what is left is the room the figures take. Six still keeps
 * most short words in one piece.
 */
export const LONGEST_UNBROKEN_TIGHT = { number: 6, taxLabel: 6, text: 6 } as const

/** The three lengths of {@link LONGEST_UNBROKEN}, or of its tight variant. */
export type LongestUnbroken = { readonly [Place in keyof typeof LONGEST_UNBROKEN]: number }

/** A piece of a text node as pdfmake takes it: plain text, or text that may be broken after any character. */
export type TextPiece = { text: string; wordBreak: 'break-all' } | string

/**
 * The white space at which a text is cut into runs: the space, the tab, the line breaks and the
 * Unicode spaces of a set width, after each of which a line may end. Written as the inside of
 * a character class.
 *
 * It is JavaScript's `\s` without four characters that look like white space and are not places
 * to break: the no-break space (U+00A0), the narrow no-break space (U+202F), the figure space
 * (U+2007) and the zero width no-break space (U+FEFF). With them in the class, as `\s` has
 * them, words joined by no-break spaces counted as short words while pdfmake laid them out as
 * one piece. The next line character (U+0085) is added because pdfmake breaks the line there.
 */
const BREAKING_SPACE = '\\t\\n\\v\\f\\r \\u0085\\u1680\\u2000-\\u2006\\u2008-\\u200A\\u2028\\u2029\\u205F\\u3000'
/** Splits a text into runs (even positions) and the gaps of white space between them (odd positions). */
const GAPS = new RegExp(`([${BREAKING_SPACE}]+)`, 'u')

/**
 * The spaces that join words: no-break space, figure space and narrow no-break space. They keep
 * what they join on one line, which is right for `1 000 EUR` or `Dr. Jansen` and wrong for a
 * whole sentence pasted from a web page with `&nbsp;` between its words. In a run that is
 * longer than a run may be, they are therefore taken as ordinary spaces, see {@link segments}.
 */
const JOINING_SPACES = /[\u00A0\u2007\u202F]/gu

/**
 * Letters, marks and digits of scripts that are written in words: between two of them a line
 * is never broken. Everything else is counted as a possible place to break. That is true for
 * punctuation and symbols, and for Chinese, Japanese and Korean text, where a line may end
 * after any character; for scripts not listed here it counts too many pieces, never too few.
 * The full-width Latin letters (U+FF00 to U+FFEF) belong to the Latin script but are laid out
 * like ideographs, so they are left out. The replacement character (U+FFFD) is in the class:
 * it is printed in place of a letter the font lacks, see `printableText`, and the renderer
 * keeps a run of them together as it keeps the letters of a word.
 */
const WORD_CHARACTER =
  /(?![\uFF00-\uFFEF])[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Thai}\p{M}\p{Nd}\uFFFD]/u
/**
 * A run of such characters, or one character that is not one of them and not breaking white
 * space. A no-break space or a word joiner inside a run is such a character: the renderer may
 * end a piece before it (after a hyphen, for one).
 */
const PIECE = new RegExp(`(?:${WORD_CHARACTER.source})+|[^${BREAKING_SPACE}]`, 'gu')
/**
 * Two things that make one more piece than {@link PIECE} finds. A combining mark at the start
 * of a run belongs, for the renderer, to the white space before it, and the rest of the run is
 * a piece of its own. And after a zero width space the renderer always may break, also before
 * punctuation that otherwise stays with its word.
 */
const LEADING_MARK = /^\p{M}/u
const ZERO_WIDTH_SPACES = /\u200B/g
const LINE_BREAKS = /\r\n|[\n\r\u2028\u2029\v\f\u0085]/g

/**
 * When a gap of white space is certain to be a place where pdfmake breaks: it is made of
 * ordinary spaces and line breaks only, the run before it ends in a letter, a digit or a mark
 * that closes a word or a sentence, and the run after it starts with a letter or digit of a
 * script written in words, or with a mark that opens a word. That is the gap between two words
 * of ordinary prose, and the line breaking rules allow a break after every such gap. A tab or
 * one of the Unicode spaces of a set width is treated differently by those rules (no break
 * between a tab and a quotation mark, for one), so a gap with one of them is not taken as
 * certain. Nor is one after a combining mark that sits on anything but a letter or digit: the
 * mark takes on the nature of the character it sits on, which may be an opening bracket.
 *
 * At any other gap the rules may forbid it: after an opening bracket or quote, before a closing
 * one, before `!`, `?`, `/` and other marks that stay with what precedes them, between two
 * dashes, around a no-break space or a word joiner. Those gaps are not examined one by one;
 * each is handed to pdfmake as a place where a break is allowed, see {@link segments}. Being
 * wrong here in the cautious direction costs one more piece in the count and nothing on paper.
 */
const ORDINARY_GAP = /^[ \n\r\v\f\u0085\u2028\u2029]+$/
const ENDS_A_WORD = /(?:[\p{L}\p{N}\uFFFD]\p{M}*|[.,;:!?%)\]}"'\u2019\u201D\u00BB])$/u
const STARTS_A_WORD = new RegExp(`^(?:(?!\\p{M})${WORD_CHARACTER.source}|[([{"'\\u201C\\u2018\\u00AB])`, 'u')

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

/** A stretch of a text, as the template hands it to pdfmake and as the limits count it. */
interface Segment {
  /** Whether a line may be broken after each of its characters; otherwise pdfmake breaks it by its own rules. */
  anywhere: boolean
  /** Whether it is white space (a gap between runs, or joining spaces inside a long run) and not text. */
  space: boolean
  text: string
}

/**
 * Cuts `value` into the stretches that are laid out differently:
 *
 * - a run of up to `longestUnbroken` characters without breaking white space: kept as it is.
 *   pdfmake may still break it at a hyphen or between two ideographs.
 * - a longer run that holds joining spaces (see {@link JOINING_SPACES}): each of them becomes
 *   an ordinary space, and the run is cut again as the words and gaps it now is. On paper a
 *   no-break space and a space look the same; the difference is that the line may now end
 *   there.
 * - any other longer run: a place to break after each of its characters.
 * - a gap of white space between two runs of ordinary words, and one at the end of the text:
 *   kept as it is.
 * - any other gap, and a gap of more than `longestUnbroken` characters: a place to break after
 *   each of its characters. A piece of pdfmake's is a word with the white space after it, so
 *   thousands of spaces in a row would be one long piece like thousands of letters.
 *
 * The result has every character of `value` in order, but for the joining spaces that became
 * spaces. No stretch that pdfmake keeps on one line is longer than `longestUnbroken` characters
 * plus the one character it is joined to.
 */
const segments = (value: string, longestUnbroken: number): Segment[] => {
  const parts = value.split(GAPS)
  const result: Segment[] = []
  parts.forEach((part, index) => {
    if (part === '') {
      return
    }
    if (index % 2 === 1) {
      const atTheEnd = index === parts.length - 2 && parts[index + 1] === ''
      const betweenWords = ORDINARY_GAP.test(part) && ENDS_A_WORD.test(parts[index - 1] ?? '') && (atTheEnd || STARTS_A_WORD.test(parts[index + 1] ?? ''))
      result.push({ anywhere: part.length > longestUnbroken || !betweenWords, space: true, text: part })
    } else if (part.length <= longestUnbroken) {
      result.push({ anywhere: false, space: false, text: part })
    } else {
      const loosened = part.replace(JOINING_SPACES, ' ')
      if (loosened === part) {
        result.push({ anywhere: true, space: false, text: part })
      } else {
        result.push(...segments(loosened, longestUnbroken))
      }
    }
  })
  return result
}

/**
 * `value` in the form the default template hands to pdfmake: a string when pdfmake's own line
 * breaking keeps every stretch of it short enough, which is the case for nearly every text of
 * an invoice. Otherwise a list of pieces in which the stretches that need it are marked as
 * breakable after any character (`wordBreak: 'break-all'`), see {@link segments}.
 */
export const breakable = (value: string, longestUnbroken: number = LONGEST_UNBROKEN.text): string | TextPiece[] => {
  // A text as short as the limit holds no longer run, and a gap in it that pdfmake does not
  // break at cannot make a stretch longer than the text.
  if (value.length <= longestUnbroken) {
    return value
  }
  const pieces: TextPiece[] = []
  let plain = ''
  let anywhere = ''
  for (const segment of segments(value, longestUnbroken)) {
    if (segment.anywhere) {
      if (plain) {
        pieces.push(plain)
        plain = ''
      }
      anywhere += segment.text
    } else {
      if (anywhere) {
        pieces.push({ text: anywhere, wordBreak: 'break-all' })
        anywhere = ''
      }
      plain += segment.text
    }
  }
  // Not `value`: joining spaces of a long run have become ordinary spaces on the way.
  if (pieces.length === 0 && !anywhere) {
    return plain
  }
  if (anywhere) {
    pieces.push({ text: anywhere, wordBreak: 'break-all' })
  }
  if (plain) {
    pieces.push(plain)
  }
  return pieces
}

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
 *   character, because {@link breakable} lets it break after each of them. When such a run is
 *   made of words joined by no-break spaces, it counts as those words: the no-break spaces are
 *   printed as spaces.
 * - White space between two ordinary words counts nothing: it belongs to the word before it.
 *   A gap of more than `longestUnbroken` characters, and a gap next to punctuation where the
 *   renderer would not break the line by itself, counts once per character.
 *
 * The count is what bounds the time of a render. pdfmake's layout of one text takes time that
 * grows with the square of its pieces, so 20,000 single letters or ideographs in one text cost
 * hundreds of times what the same number of characters in ordinary words cost, and a count of
 * characters alone says nothing about it. The length of each piece is bounded by
 * {@link segments}, so the pieces are all that is left to count.
 */
export const countWords = (value: string, longestUnbroken: number = LONGEST_UNBROKEN.text): number => {
  let words = 0
  for (const { anywhere, space, text } of segments(value, longestUnbroken)) {
    if (anywhere) {
      // One per character. A long run that is not white space gets one more for the white
      // space after it, which the renderer places on its own because it belongs to the next
      // piece of the text.
      words += text.length + (space ? 0 : 1)
    } else if (space) {
      // The white space itself belongs to the word before it, but each line break in it is a
      // piece of its own to the renderer. `\r\n` is one line break.
      words += text.match(LINE_BREAKS)?.length ?? 0
    } else {
      // A run of punctuation only, such as `...`, is one piece.
      words += text.replace(LEADING_PUNCTUATION, '').replace(TRAILING_PUNCTUATION, '').match(PIECE)?.length ?? 1
      words += (LEADING_MARK.test(text) ? 1 : 0) + (text.match(ZERO_WIDTH_SPACES)?.length ?? 0)
    }
  }
  return words
}
