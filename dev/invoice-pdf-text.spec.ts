// How the default invoice template prepares a text for the renderer, without a database:
//
// - where a line may be broken. The renderer (pdfmake) has its own rules for that, the Unicode
//   line breaking algorithm, and those do not break at every space: not at a no-break space,
//   not between two em dashes with a space between them, not before a `!` that follows a space.
//   The template used to split texts on JavaScript's `\s` and so took such a text for short
//   words, while the renderer saw one piece of thousands of characters, which it lays out very
//   slowly and never makes narrower than the page.
// - which characters the font can print. One it has no glyph for is drawn wider than the
//   renderer measured it, over what stands next to it.
import { describe, expect, test } from 'vitest'

import { fontCoverage, printableText } from '../src/pdf/glyphs'
import { loadPdfMake } from '../src/pdf/render'
import { breakable, countWords } from '../src/pdf/text'
import { createFormat } from '../src/pdf/view'

/** pdfmake's own breaker, an internal module: the pieces it returns are what is laid out. */
const loadBreaker = async () => {
  const load = async (file: string) => ((await import(/* @vite-ignore */ file)) as { default: { default?: unknown } }).default
  const unwrap = <T,>(module: unknown): T => ((module as { default?: T }).default ?? module) as T
  const TextBreaker = unwrap<new () => { getBreaks: (texts: unknown, styles: unknown) => { noNewLine?: boolean; text: string }[] }>(
    await load('pdfmake/js/TextBreaker.js'),
  )
  const StyleContextStack = unwrap<new (styles: object, defaults: object) => unknown>(await load('pdfmake/js/StyleContextStack.js'))
  return (value: string, longest: number) => new TextBreaker().getBreaks(breakable(value, longest), new StyleContextStack({}, {}))
}

/**
 * The stretches of a text that the renderer keeps on one line: a piece, together with the pieces
 * before it that are marked as not to be followed by a new line.
 */
const unbreakableStretches = (pieces: { noNewLine?: boolean; text: string }[]): string[] => {
  const stretches: string[] = []
  let current = ''
  for (const piece of pieces) {
    current += piece.text
    if (!piece.noNewLine) {
      stretches.push(current)
      current = ''
    }
  }
  return current ? [...stretches, current] : stretches
}

const words = (count: number, joiner: string) => Array.from({ length: count }, (_, index) => ['alpha', 'bravo', 'delta', 'gamma', 'omega'][index % 5]).join(joiner)

describe('what the template takes for a place to break is one for the renderer too', () => {
  const NO_BREAK_SPACES = { 'figure space U+2007': '\u2007', 'narrow no-break space U+202F': '\u202F', 'no-break space U+00A0': '\u00A0' }

  test.each(Object.entries(NO_BREAK_SPACES))('83 characters of five-letter words joined by a %s are not one piece', async (_name, space) => {
    const pieces = await loadBreaker()
    const name = words(14, space)

    const stretches = unbreakableStretches(pieces(name, 30))
    // Each word with the space after it, and no stretch longer than a word that is kept whole.
    expect(stretches.length).toBeGreaterThanOrEqual(14)
    expect(Math.max(...stretches.map((stretch) => stretch.trimEnd().length))).toBeLessThanOrEqual(31)
    // Every word is still there, in its order, now with an ordinary space where the line may end.
    expect(stretches.join('')).toBe(words(14, ' '))
  })

  test('a few no-break spaces in a short stretch keep their meaning: the words stay together', async () => {
    const pieces = await loadBreaker()

    // French punctuation, a phone number, an amount: each joined stretch is shorter than 30 characters.
    for (const value of ['Bonjour\u00A0! Montant\u00A0: 1\u202F234,56\u00A0€', 'Tel. +31\u00A020\u00A0123\u00A04567']) {
      expect(breakable(value, 30)).toBe(value)
      expect(unbreakableStretches(pieces(value, 30)).some((stretch) => stretch.includes('1\u202F234,56\u00A0€') || stretch.includes('+31\u00A020\u00A0123\u00A04567'))).toBe(true)
    }
  })

  test.each([
    ['word joiner U+2060', '\u2060'],
    ['zero width no-break space U+FEFF', '\uFEFF'],
    ['zero width joiner U+200D', '\u200D'],
    ['non-breaking hyphen U+2011', '‑'],
  ])('words joined by a %s are a long word: broken after any character, and counted so', async (_name, joiner) => {
    const pieces = await loadBreaker()
    const value = words(14, joiner)

    const stretches = unbreakableStretches(pieces(value, 30))
    expect(Math.max(...stretches.map((stretch) => stretch.length))).toBeLessThanOrEqual(31)
    expect(countWords(value, 30)).toBeGreaterThanOrEqual(pieces(value, 30).length)
    expect(countWords(value, 30)).toBeGreaterThan(value.length)
  })

  test('a space where the renderer does not break is made a place to break', async () => {
    const pieces = await loadBreaker()

    // Em dashes with a space between them, exclamation marks after spaces, opening brackets
    // before spaces: the line breaking rules of Unicode keep each of these together.
    for (const value of [`${'—'.repeat(30)} ${'—'.repeat(30)}`, '! '.repeat(60).trim(), '( '.repeat(60).trim(), '« '.repeat(40).trim(), 'a / b / c / d / e / f / g / h / i / j / k / l / m / n / o / p']) {
      const stretches = unbreakableStretches(pieces(value, 30))
      expect(Math.max(...stretches.map((stretch) => stretch.trimEnd().length)), JSON.stringify(value.slice(0, 20))).toBeLessThanOrEqual(31)
      expect(countWords(value, 30), JSON.stringify(value.slice(0, 20))).toBeGreaterThanOrEqual(pieces(value, 30).length)
    }
  })

  test('a long run of spaces is counted per space, like a long word', async () => {
    const pieces = await loadBreaker()
    const value = `a${' '.repeat(19_990)}b`

    expect(countWords(value, 30)).toBeGreaterThanOrEqual(19_990)
    expect(Math.max(...unbreakableStretches(pieces(value, 30)).map((stretch) => stretch.length))).toBeLessThanOrEqual(31)
    // A few spaces in a row are what a text may have.
    expect(countWords('a   b', 30)).toBe(2)
  })

  test('20,000 characters of words joined by no-break spaces are laid out in pieces of a word each', async () => {
    const pieces = await loadBreaker()
    const value = words(3334, '\u00A0').slice(0, 20_000)

    const laidOut = pieces(value, 30)
    expect(Math.max(...laidOut.map((piece) => piece.text.length))).toBeLessThanOrEqual(30)
    expect(countWords(value, 30)).toBeGreaterThanOrEqual(laidOut.length)
  })

  test('random texts of spaces, joiners and punctuation: no stretch is longer than allowed, and the count is never too low', async () => {
    const pieces = await loadBreaker()
    // A small linear congruential generator: the same texts on every run.
    let seed = 20261214
    const random = (below: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * below)
    }
    const alphabet = [
      ...'ab1Z9éж',
      ...' \t\n',
      ' ',
      ' ',
      '\u00A0',
      '\u202F',
      '\u2007',
      '\u2060',
      '\uFEFF',
      '\u200B',
      '\u200D',
      '\u00AD',
      '‑',
      '\u2003',
      '\u2009',
      '\u3000',
      '\u0085',
      '\u2028',
      ...'-/.,;:!?%()[]{}"\'',
      ...'—–…«»“”‘’¡¿„',
      ...'€$#@&+*=<>',
      ...'漢かっー々。、「」',
      ...'שלוםمرحباสวัสดี',
      '́',
      '\u{1F600}',
      // What is printed for a letter the font lacks: twice, so that runs of it come up.
      '\uFFFD',
      '\uFFFD',
    ]
    for (let round = 0; round < 4000; round++) {
      const value = Array.from({ length: 1 + random(90) }, () => alphabet[random(alphabet.length)]).join('')
      for (const longest of [30, 16, 6]) {
        const laidOut = pieces(value, longest)
        const where = `${JSON.stringify(value)} at ${longest}`
        for (const stretch of unbreakableStretches(laidOut)) {
          // A stretch is at most a run that is kept whole and the one character it is joined to;
          // white space at its end takes no room at the end of a line.
          expect(stretch.replace(/[\s\u0085]+$/, '').length, `a stretch of ${where}: ${JSON.stringify(stretch)}`).toBeLessThanOrEqual(longest + 2)
          expect(stretch.length, `a stretch of ${where} with its white space: ${JSON.stringify(stretch)}`).toBeLessThanOrEqual(2 * longest + 2)
        }
        expect(countWords(value, longest), `the count of ${where}`).toBeGreaterThanOrEqual(laidOut.length)
      }
    }
  })
})

describe('characters the font has no glyph for', () => {
  test('the coverage of the default font is read from the font pdfmake renders with', async () => {
    const { pdfmake, roboto } = await loadPdfMake()
    const instance = new pdfmake.constructor()
    instance.setFonts(roboto)
    instance.setUrlAccessPolicy(() => false)
    instance.setLocalAccessPolicy(() => true)

    const has = await fontCoverage(instance, 'Roboto')

    expect(has).not.toBeNull()
    // Latin, Greek and Cyrillic letters, digits, the euro sign and the replacement character are in Roboto.
    for (const character of 'AzéΩж7€\uFFFD\u00A0') {
      expect(has!(character.codePointAt(0)!), `U+${character.codePointAt(0)!.toString(16)}`).toBe(true)
    }
    // Ideographs, Hebrew, Arabic, Thai, a check mark, the baht sign and emoji are not.
    for (const character of ['消', 'מ', 'م', 'ส', '✓', '฿', '\u{1F600}', '\u202F']) {
      expect(has!(character.codePointAt(0)!), `U+${character.codePointAt(0)!.toString(16)}`).toBe(false)
    }
  })

  test('a character without a glyph becomes the replacement character, the others stay', () => {
    const latinOnly = (codePoint: number) => (codePoint >= 0x20 && codePoint < 0x7f) || (codePoint >= 0xa0 && codePoint < 0x250) || codePoint === 0xfffd
    const print = (value: string) => printableText(value, latinOnly)

    expect(print('VAT 21% Zoë')).toBe('VAT 21% Zoë')
    expect(print('消費税 10%')).toBe('\uFFFD\uFFFD\uFFFD 10%')
    expect(print('מע"מ 17%')).toBe('\uFFFD\uFFFD"\uFFFD 17%')
    // One replacement per character, also for one that takes two UTF-16 units and for half of such a pair.
    expect(print('ok \u{1F600}\u{1F601} \uD83D')).toBe('ok \uFFFD\uFFFD \uFFFD')
    // Control characters print as boxes too.
    expect(print('a\u0001b\u007Fc')).toBe('a\uFFFDb\uFFFDc')
  })

  test('prose in a script the font lacks is laid out in its words, not in its characters', () => {
    const latinOnly = (codePoint: number) => (codePoint >= 0x20 && codePoint < 0x7f) || codePoint === 0xfffd
    const arabic = Array.from({ length: 900 }, () => '\u0645\u0631\u062D\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645 \u0641\u0627\u062A\u0648\u0631\u0629').join(' ')
    const printed = printableText(arabic, latinOnly)

    expect(printed.slice(0, 13)).toBe('\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD')
    // 2,700 words as stored and as printed: the text is handed to the renderer whole, with no
    // place to break added, and the limits count the same number for both.
    expect(countWords(arabic)).toBe(2700)
    expect(countWords(printed)).toBe(2700)
    expect(breakable(printed)).toBe(printed)
    // A run of replacement characters that is too long for a line is broken like a long word.
    expect(breakable('\uFFFD'.repeat(31))).toEqual([{ text: '\uFFFD'.repeat(31), wordBreak: 'break-all' }])
  })

  test('line breaks stay, a space the font lacks becomes one it has, and invisible characters are dropped', () => {
    const latinOnly = (codePoint: number) => (codePoint >= 0x20 && codePoint < 0x7f) || (codePoint >= 0xa0 && codePoint < 0x250) || codePoint === 0xfffd
    const print = (value: string) => printableText(value, latinOnly)

    expect(print('one\ntwo\r\nthree')).toBe('one\ntwo\r\nthree')
    expect(print('a\tb\u2003c\u3000d')).toBe('a b c d')
    // The no-break spaces stay no-break.
    expect(print('1\u202F234\u2007567')).toBe('1\u00A0234\u00A0567')
    // A word joiner, a zero width space or joiner, a direction mark and a variation selector show nothing in any font.
    expect(print('a\u2060b\u200Bc\u200Dd\u200Ee️f')).toBe('abcdef')
  })

  test('a font that has the characters is left alone, and without a replacement character a question mark is used', () => {
    const everything = () => true
    expect(printableText('消費税 \u{1F600} מע"מ\u200D', everything)).toBe('消費税 \u{1F600} מע"מ\u200D')

    const asciiOnly = (codePoint: number) => codePoint < 0x80
    expect(printableText('消費税 10%', asciiOnly)).toBe('??? 10%')
  })

  test('an amount whose currency symbol the font lacks is written with the currency code', () => {
    const noBaht = (text: string) => !text.includes('฿')
    const baht = createFormat('THB', 'th-TH', 'UTC', true, noBaht)
    const euro = createFormat('EUR', 'th-TH', 'UTC', true, noBaht)

    expect(baht.money(123_456)).toMatch(/^THB\s1,234\.56$/)
    expect(euro.money(123_456)).toBe('€1,234.56')
  })
})
