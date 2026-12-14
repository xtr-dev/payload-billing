// The tax arithmetic on its own, without a database: rounding, the discount spread, both price
// modes, the refund split, and the invariants over random invoices.
import { describe, expect, test } from 'vitest'

import type { TaxableLine } from '../src/utils/tax'

import {
  allocate,
  calculateInvoiceTotals,
  calculateRefundTax,
  rateUnits,
  roundDivide,
  taxInGross,
  taxOnNet,
} from '../src/utils/tax'

describe('rateUnits', () => {
  test('reads a percentage as whole ten-thousandths of a percent', () => {
    expect(rateUnits(21)).toBe(210000n)
    expect(rateUnits(9)).toBe(90000n)
    expect(rateUnits(0)).toBe(0n)
    expect(rateUnits(100)).toBe(1000000n)
    // Rates that binary floating point cannot hold exactly.
    expect(rateUnits(9.975)).toBe(99750n)
    expect(rateUnits(8.875)).toBe(88750n)
    expect(rateUnits(5.5)).toBe(55000n)
    expect(rateUnits(0.1)).toBe(1000n)
    expect(rateUnits(8.1)).toBe(81000n)
    expect(rateUnits(19.6)).toBe(196000n)
    expect(rateUnits(0.0001)).toBe(1n)
  })

  test('refuses what is not a rate', () => {
    for (const rate of [-1, 100.0001, 21.00001, Number.NaN, Number.POSITIVE_INFINITY, '21', null, undefined]) {
      expect(rateUnits(rate)).toBeNull()
    }
  })

  test('refuses a number that is only close to a rate with four decimals', () => {
    // Each of these is stored on the line as sent, so accepting it would calculate with one
    // rate (0.3, 21, 21, 0) and store another.
    for (const rate of [0.1 + 0.2, 21.00000000001, 20.99999999999, 1e-9, 5e-324, 99.99995]) {
      expect(rateUnits(rate)).toBeNull()
    }
    expect(rateUnits(0.3)).toBe(3000n)
    expect(rateUnits(-0)).toBe(0n)
  })

  test('every rate with up to four decimals survives being stored as a number', () => {
    // 0.0000 to 100.0000 in steps that hit awkward binary fractions.
    for (let units = 0; units <= 1_000_000; units += 137) {
      const rate = Number((units / 10_000).toFixed(4))
      expect(rateUnits(rate)).toBe(BigInt(units))
      // What a database hands back after a round trip through JSON.
      expect(rateUnits(JSON.parse(JSON.stringify(rate)))).toBe(BigInt(units))
    }
  })
})

describe('rounding', () => {
  test('rounds a half away from zero, on both sides of zero', () => {
    expect(roundDivide(1n, 2n)).toBe(1n)
    expect(roundDivide(-1n, 2n)).toBe(-1n)
    expect(roundDivide(3n, 2n)).toBe(2n)
    expect(roundDivide(-3n, 2n)).toBe(-2n)
    expect(roundDivide(149n, 100n)).toBe(1n)
    expect(roundDivide(150n, 100n)).toBe(2n)
    expect(roundDivide(-149n, 100n)).toBe(-1n)
    expect(roundDivide(-150n, 100n)).toBe(-2n)
  })

  test('tax on exactly half a cent goes up', () => {
    // 21% of 0.50 is 10.5 cents
    expect(taxOnNet(50, rateUnits(21)!)).toBe(11)
    // 2.5% of 0.20 is 0.5 cent
    expect(taxOnNet(20, rateUnits(2.5)!)).toBe(1)
    // 9% of 0.05 is 0.45 cent
    expect(taxOnNet(5, rateUnits(9)!)).toBe(0)
  })

  test('a negative amount is the mirror image of the positive one', () => {
    for (const net of [1, 50, 101, 999, 12345, 5997]) {
      for (const rate of [21, 9, 9.975, 2.5]) {
        expect(taxOnNet(-net, rateUnits(rate)!)).toBe(0 - taxOnNet(net, rateUnits(rate)!))
        expect(taxInGross(-net, rateUnits(rate)!)).toBe(0 - taxInGross(net, rateUnits(rate)!))
      }
    }
  })

  test('tax contained in a gross amount', () => {
    expect(taxInGross(12100, rateUnits(21)!)).toBe(2100)
    // 999 × 21 / 121 = 173.38
    expect(taxInGross(999, rateUnits(21)!)).toBe(173)
    // 1090 × 9 / 109 = 90
    expect(taxInGross(1090, rateUnits(9)!)).toBe(90)
    expect(taxInGross(500, 0n)).toBe(0)
  })

  test('amounts beyond what floating point multiplies exactly', () => {
    // 90 billion in cents times 21% needs more than 53 bits on the way.
    expect(taxOnNet(9_000_000_000_001, rateUnits(21)!)).toBe(1_890_000_000_000)
  })
})

describe('allocate (largest remainder)', () => {
  test('parts add up to the total and follow the weights', () => {
    expect(allocate(1000, [10000, 5000, 2500])).toEqual([571, 286, 143])
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33])
    expect(allocate(1, [1, 1, 1])).toEqual([1, 0, 0])
    expect(allocate(2, [1, 1, 1])).toEqual([1, 1, 0])
    expect(allocate(0, [3, 4])).toEqual([0, 0])
    expect(allocate(500, [0, 250, 750])).toEqual([0, 125, 375])
  })

  test('edge cases', () => {
    expect(allocate(100, [])).toEqual([])
    expect(allocate(100, [0, 0])).toEqual([100, 0])
    expect(allocate(-100, [1, 1, 1])).toEqual([-34, -33, -33])
  })
})

const line = (amount: number, tax: Partial<TaxableLine> = {}): TaxableLine => ({ amount, ...tax })

describe('calculateInvoiceTotals', () => {
  test('without rates: the tax is the figure that was passed, as before', () => {
    expect(calculateInvoiceTotals({ discountAmount: 500, lines: [line(6000)], taxAmountOverride: 1155 })).toEqual({
      amount: 6655,
      subtotal: 6000,
      taxAmount: 1155,
      taxBreakdown: [],
    })
    expect(calculateInvoiceTotals({ lines: [line(6000)] })).toEqual({ amount: 6000, subtotal: 6000, taxAmount: 0, taxBreakdown: [] })
  })

  test('worked example 1, prices excluding tax: 3 × 19.99 at 21%', () => {
    const totals = calculateInvoiceTotals({ lines: [line(5997, { taxRate: 21 })] })

    // 5997 × 21% = 1259.37
    expect(totals).toEqual({
      amount: 7256,
      subtotal: 5997,
      taxAmount: 1259,
      taxBreakdown: [{ label: null, netAmount: 5997, rate: 21, reason: null, taxAmount: 1259, taxCategory: null }],
    })
  })

  test('worked example 2, prices including tax: 9.99 at 21% and 10.90 at 9%', () => {
    const totals = calculateInvoiceTotals({
      lines: [line(999, { taxRate: 21 }), line(1090, { taxRate: 9 })],
      pricesIncludeTax: true,
    })

    // 999 × 21 / 121 = 173.38, net 826. 1090 × 9 / 109 = 90, net 1000.
    expect(totals.subtotal).toBe(2089)
    expect(totals.amount).toBe(2089)
    expect(totals.taxAmount).toBe(263)
    expect(totals.taxBreakdown.map(({ netAmount, rate, taxAmount }) => [rate, netAmount, taxAmount])).toEqual([
      [21, 826, 173],
      [9, 1000, 90],
    ])
  })

  test('worked example 3, three rates and a discount that does not divide', () => {
    const totals = calculateInvoiceTotals({
      discountAmount: 1000,
      lines: [
        line(10000, { taxCategory: 'high', taxLabel: 'VAT 21%', taxRate: 21 }),
        line(5000, { taxCategory: 'low', taxLabel: 'VAT 9%', taxRate: 9 }),
        line(2500, { taxCategory: 'zero', taxLabel: 'VAT 0%', taxRate: 0, taxReason: 'Export' }),
      ],
    })

    // Discount shares 571.43 / 285.71 / 142.86: rounded down 571 + 285 + 142 = 998, and the
    // two cents left go to the largest fractions, .86 (zero) and .71 (low).
    // Net 9429 / 4714 / 2357. Tax 1980.09 → 1980, 424.26 → 424, 0.
    expect(totals.taxBreakdown).toEqual([
      { label: 'VAT 21%', netAmount: 9429, rate: 21, reason: null, taxAmount: 1980, taxCategory: 'high' },
      { label: 'VAT 9%', netAmount: 4714, rate: 9, reason: null, taxAmount: 424, taxCategory: 'low' },
      { label: 'VAT 0%', netAmount: 2357, rate: 0, reason: 'Export', taxAmount: 0, taxCategory: 'zero' },
    ])
    expect(totals.subtotal).toBe(17500)
    expect(totals.taxAmount).toBe(2404)
    expect(totals.amount).toBe(17500 - 1000 + 2404)
  })

  test('the same three rates and discount with prices including tax', () => {
    const totals = calculateInvoiceTotals({
      discountAmount: 1000,
      lines: [line(10000, { taxRate: 21 }), line(5000, { taxRate: 9 }), line(2500, { taxRate: 0 })],
      pricesIncludeTax: true,
    })

    // Gross after discount 9429 / 4714 / 2357. Tax 9429 × 21/121 = 1636.44 → 1636,
    // 4714 × 9/109 = 389.23 → 389, 0.
    expect(totals.taxBreakdown.map(({ netAmount, taxAmount }) => [netAmount, taxAmount])).toEqual([
      [7793, 1636],
      [4325, 389],
      [2357, 0],
    ])
    expect(totals.amount).toBe(16500)
    expect(totals.taxAmount).toBe(2025)
  })

  test('tax is rounded once per rate, not per line', () => {
    // Three lines of 1.01 at 21%: per line 21.21 → 21 each, 63 together. Per rate: 303 × 21% =
    // 63.63 → 64.
    const totals = calculateInvoiceTotals({ lines: [line(101, { taxRate: 21 }), line(101, { taxRate: 21 }), line(101, { taxRate: 21 })] })
    expect(totals.taxAmount).toBe(64)

    // The other direction: three lines of 0.50 at 21% are 10.5 → 11 each per line, 33 together.
    // Per rate: 150 × 21% = 31.5 → 32.
    const halves = calculateInvoiceTotals({ lines: [line(50, { taxRate: 21 }), line(50, { taxRate: 21 }), line(50, { taxRate: 21 })] })
    expect(halves.taxAmount).toBe(32)
  })

  test('lines of one category are one row; a plain rate equal to a category rate is another', () => {
    const totals = calculateInvoiceTotals({
      lines: [
        line(1000, { taxCategory: 'high', taxLabel: 'VAT 21%', taxRate: 21 }),
        line(2000, { taxRate: 21 }),
        line(3000, { taxCategory: 'high', taxLabel: 'VAT 21%', taxRate: 21 }),
        line(500, { taxRate: 21 }),
      ],
    })

    expect(totals.taxBreakdown.map(({ netAmount, taxCategory }) => [taxCategory, netAmount])).toEqual([
      ['high', 4000],
      [null, 2500],
    ])
  })

  test('a line without a rate next to rated lines is a row at 0%', () => {
    const totals = calculateInvoiceTotals({ lines: [line(1000, { taxRate: 21 }), line(700)] })

    expect(totals.taxBreakdown).toEqual([
      { label: null, netAmount: 1000, rate: 21, reason: null, taxAmount: 210, taxCategory: null },
      { label: null, netAmount: 700, rate: 0, reason: null, taxAmount: 0, taxCategory: null },
    ])
    expect(totals.amount).toBe(1910)
  })

  test('a supplied tax total replaces the calculation and leaves no breakdown', () => {
    const lines = [line(1000, { taxRate: 21 }), line(1000, { taxRate: 9 })]

    expect(calculateInvoiceTotals({ lines, taxAmountOverride: 299 })).toEqual({
      amount: 2299,
      subtotal: 2000,
      taxAmount: 299,
      taxBreakdown: [],
    })
    // With prices including tax the total does not move: the figure only says how much of it is tax.
    expect(calculateInvoiceTotals({ lines, pricesIncludeTax: true, taxAmountOverride: 299 }).amount).toBe(2000)
  })

  test('a discount of the whole subtotal leaves nothing to tax', () => {
    const totals = calculateInvoiceTotals({ discountAmount: 1500, lines: [line(1000, { taxRate: 21 }), line(500, { taxRate: 9 })] })

    expect(totals.amount).toBe(0)
    expect(totals.taxAmount).toBe(0)
    expect(totals.taxBreakdown.map((row) => row.netAmount)).toEqual([0, 0])
  })
})

/** A small deterministic random number generator (mulberry32), so a failure can be replayed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe('calculateInvoiceTotals: the order of the lines', () => {
  const totalsOf = (lines: TaxableLine[], discountAmount: number, pricesIncludeTax = false) =>
    calculateInvoiceTotals({ discountAmount, lines, pricesIncludeTax })
  /** Rows by group, so two results can be compared whatever order their rows are in. */
  const byGroup = (totals: ReturnType<typeof calculateInvoiceTotals>) =>
    totals.taxBreakdown
      .map((row) => `${row.taxCategory ?? ''}|${row.rate}|${row.netAmount}|${row.taxAmount}`)
      .sort()

  test('two groups that lose the same fraction of the discount: the lower rate gets the cent, in either order', () => {
    // 1000 at 21% and 1000 at 9% with a discount of 5: both shares are exactly 2.5.
    const forward = totalsOf([line(1000, { taxRate: 21 }), line(1000, { taxRate: 9 })], 5)
    const backward = totalsOf([line(1000, { taxRate: 9 }), line(1000, { taxRate: 21 })], 5)

    // 9%: 1000 − 3 = 997, tax 89.73 → 90. 21%: 1000 − 2 = 998, tax 209.58 → 210.
    expect(forward).toMatchObject({ amount: 2295, taxAmount: 300 })
    expect(backward).toMatchObject({ amount: 2295, taxAmount: 300 })
    expect(byGroup(forward)).toEqual(byGroup(backward))
  })

  test('between equal rates: the plain rate before a category, and categories by key', () => {
    const lines = [line(1000, { taxCategory: 'b', taxRate: 21 }), line(1000, { taxCategory: 'a', taxRate: 21 }), line(1000, { taxRate: 21 })]
    // A discount of 4 over three equal groups: 1 each, and one cent left for the first by rule.
    const net = (totals: ReturnType<typeof calculateInvoiceTotals>) =>
      Object.fromEntries(totals.taxBreakdown.map((row) => [row.taxCategory ?? 'plain', row.netAmount]))

    expect(net(totalsOf(lines, 4))).toEqual({ a: 999, b: 999, plain: 998 })
    expect(net(totalsOf([...lines].reverse(), 4))).toEqual({ a: 999, b: 999, plain: 998 })
    // Two cents left: the plain rate, then category "a".
    expect(net(totalsOf(lines, 5))).toEqual({ a: 998, b: 999, plain: 998 })
  })

  test('3000 random invoices give the same total and the same rows in reversed and shuffled order', () => {
    const next = random(777)
    const integer = (max: number) => Math.floor(next() * (max + 1))
    const rates = [0, 9, 21, 9.975, 100, 5.5]
    const keys = [undefined, undefined, 'high', 'low']

    for (let run = 0; run < 3000; run += 1) {
      // Small equal amounts and small discounts make equal fractions common.
      const lines: TaxableLine[] = Array.from({ length: 2 + integer(5) }, () => {
        const taxCategory = keys[integer(keys.length - 1)]
        return line(integer(3) === 0 ? 1000 : integer(2000), { taxRate: rates[integer(rates.length - 1)], ...(taxCategory ? { taxCategory } : {}) })
      })
      const subtotal = lines.reduce((sum, { amount }) => sum + amount, 0)
      const discountAmount = Math.min(subtotal, integer(9))
      const pricesIncludeTax = integer(1) === 1
      const shuffled = [...lines].sort(() => next() - 0.5)
      const context = JSON.stringify({ discountAmount, lines, pricesIncludeTax })

      const totals = totalsOf(lines, discountAmount, pricesIncludeTax)
      for (const other of [totalsOf([...lines].reverse(), discountAmount, pricesIncludeTax), totalsOf(shuffled, discountAmount, pricesIncludeTax)]) {
        expect([other.amount, other.taxAmount], context).toEqual([totals.amount, totals.taxAmount])
        expect(byGroup(other), context).toEqual(byGroup(totals))
      }
    }
  })
})

describe('calculateInvoiceTotals: input it cannot calculate with', () => {
  const MAX = Number.MAX_SAFE_INTEGER

  test('throws instead of returning a plausible total', () => {
    const bad: [string, Parameters<typeof calculateInvoiceTotals>[0]][] = [
      ['a rate that is text', { lines: [{ amount: 10000, taxRate: '21' as never }] }],
      ['a rate above 100', { lines: [line(10000, { taxRate: 150 })] }],
      ['a rate below 0', { lines: [line(10000, { taxRate: -5 })] }],
      ['a rate with five decimals', { lines: [line(10000, { taxRate: 21.00001 })] }],
      ['a category that is not text', { lines: [{ amount: 100, taxCategory: 123 as never }] }],
      ['an amount that is NaN', { lines: [line(Number.NaN, { taxRate: 21 })] }],
      ['an amount with a fraction, with a rate', { lines: [line(499.5, { taxRate: 21 })] }],
      ['an amount with a fraction, without a rate', { lines: [line(499.5)] }],
      ['an amount of 2^53', { lines: [line(2 ** 53, { taxRate: 21 })] }],
      ['an amount of 1e20', { lines: [line(1e20, { taxRate: 21 })] }],
      ['a discount with a fraction', { discountAmount: 0.5, lines: [line(100, { taxRate: 21 }), line(100, { taxRate: 9 })] }],
      ['a discount above the subtotal', { discountAmount: 500, lines: [line(100, { taxRate: 21 }), line(100, { taxRate: 9 })] }],
      ['a discount on no lines', { discountAmount: 100, lines: [] }],
      ['a negative discount', { discountAmount: -51, lines: [line(100, { taxRate: 21 })] }],
      ['a discount on lines with a negative group', { discountAmount: 100, lines: [line(1000, { taxRate: 21 }), line(-400, { taxRate: 9 })] }],
      ['an override with a fraction', { lines: [line(1000)], taxAmountOverride: 0.5 }],
      ['a subtotal above the maximum', { lines: [line(9e15, { taxRate: 21 }), line(9e15, { taxRate: 9 })] }],
      ['tax that pushes the total above the maximum', { lines: [line(MAX, { taxRate: 21 })] }],
    ]
    for (const [name, input] of bad) {
      expect(() => calculateInvoiceTotals(input), name).toThrow(RangeError)
    }
  })

  test('sums are exact up to the maximum, where floating point addition is not', () => {
    // 2^52 + 1 three times: every partial sum as a float would be even, the exact sum is odd.
    const amount = 2 ** 51 + 1
    const totals = calculateInvoiceTotals({ lines: [line(amount, { taxRate: 21 }), line(amount, { taxRate: 21 }), line(amount, { taxRate: 21 })] })

    expect(BigInt(totals.subtotal)).toBe(3n * BigInt(amount))
    // 21% of 6755399441055747 is 1418633882621706.87
    expect(totals.taxAmount).toBe(1418633882621707)
    expect(BigInt(totals.amount)).toBe(3n * BigInt(amount) + 1418633882621707n)
    expect(calculateInvoiceTotals({ lines: [line(MAX)] })).toMatchObject({ amount: MAX, subtotal: MAX })
  })

  test('negative amounts, for a credit, mirror the positive ones when there is no discount', () => {
    const positive = calculateInvoiceTotals({ lines: [line(1050, { taxRate: 21 }), line(333, { taxRate: 9 })] })
    const negative = calculateInvoiceTotals({ lines: [line(-1050, { taxRate: 21 }), line(-333, { taxRate: 9 })] })

    expect(negative.amount).toBe(0 - positive.amount)
    expect(negative.taxAmount).toBe(0 - positive.taxAmount)
    expect(negative.taxBreakdown.map((row) => [row.netAmount, row.taxAmount])).toEqual(
      positive.taxBreakdown.map((row) => [0 - row.netAmount, 0 - row.taxAmount]),
    )
  })
})

describe('invariants over random invoices', () => {
  const rates = [0, 2.5, 5.5, 6, 8.1, 8.875, 9, 9.975, 19, 20, 21, 25, undefined]

  test('the documented equations hold for 5000 random invoices in both price modes', () => {
    const next = random(20261213)
    const integer = (max: number) => Math.floor(next() * (max + 1))

    for (let run = 0; run < 5000; run += 1) {
      const lines: TaxableLine[] = Array.from({ length: 1 + integer(7) }, () => {
        const taxRate = rates[integer(rates.length - 1)]
        return line(integer(4) === 0 ? 0 : integer(250_000), taxRate === undefined ? {} : { taxRate })
      })
      const subtotal = lines.reduce((sum, { amount }) => sum + amount, 0)
      const discountAmount = integer(3) === 0 ? integer(subtotal) : 0
      const pricesIncludeTax = integer(1) === 1
      const totals = calculateInvoiceTotals({ discountAmount, lines, pricesIncludeTax })
      const context = JSON.stringify({ discountAmount, lines, pricesIncludeTax })

      expect(totals.subtotal, context).toBe(subtotal)
      const rated = lines.some((candidate) => candidate.taxRate !== undefined)
      if (!rated) {
        expect(totals.taxBreakdown, context).toEqual([])
        expect(totals.amount, context).toBe(subtotal - discountAmount)
        continue
      }

      const net = totals.taxBreakdown.reduce((sum, row) => sum + row.netAmount, 0)
      const tax = totals.taxBreakdown.reduce((sum, row) => sum + row.taxAmount, 0)
      // The rows' tax is the invoice's tax, and net plus tax is what the customer pays.
      expect(tax, context).toBe(totals.taxAmount)
      expect(net + tax, context).toBe(totals.amount)
      if (pricesIncludeTax) {
        expect(totals.amount, context).toBe(subtotal - discountAmount)
      } else {
        expect(totals.amount, context).toBe(subtotal - discountAmount + totals.taxAmount)
        expect(net, context).toBe(subtotal - discountAmount)
      }
      for (const row of totals.taxBreakdown) {
        // No row goes below zero, and each row's tax is the rate applied to that row alone.
        expect(row.netAmount, context).toBeGreaterThanOrEqual(0)
        expect(row.taxAmount, context).toBeGreaterThanOrEqual(0)
        const units = rateUnits(row.rate)!
        expect(row.taxAmount, context).toBe(
          pricesIncludeTax ? taxInGross(row.netAmount + row.taxAmount, units) : taxOnNet(row.netAmount, units),
        )
      }
      // One row per rate (these lines have no category), in the order the rates first appear.
      expect(new Set(totals.taxBreakdown.map((row) => row.rate)).size, context).toBe(totals.taxBreakdown.length)

      // A full refund returns the breakdown; any partial refund adds up to its amount.
      if (totals.amount > 0) {
        const full = calculateRefundTax(totals.amount, totals)!
        expect(full.taxAmount, context).toBe(totals.taxAmount)
        expect(full.taxBreakdown.map((row) => [row.netAmount, row.taxAmount]), context).toEqual(
          totals.taxBreakdown.map((row) => [row.netAmount, row.taxAmount]),
        )
        const partial = 1 + integer(totals.amount - 1)
        const split = calculateRefundTax(partial, totals)!
        expect(split.taxBreakdown.reduce((sum, row) => sum + row.netAmount + row.taxAmount, 0), context).toBe(partial)
        expect(split.taxAmount, context).toBeLessThanOrEqual(totals.taxAmount)
      }
    }
  })
})

describe('calculateRefundTax', () => {
  const invoice = calculateInvoiceTotals({
    discountAmount: 1000,
    lines: [line(10000, { taxRate: 21 }), line(5000, { taxRate: 9 }), line(2500, { taxRate: 0 })],
  })

  test('half of an invoice with three rates', () => {
    // Invoice: gross 11409 / 5138 / 2357 = 18904. Refund 9452.
    // Shares 5704.5 / 2569 / 1178.5 → rounded down 5704 + 2569 + 1178 = 9451, one cent left for
    // the first of the two equal fractions.
    const split = calculateRefundTax(9452, invoice)!

    expect(split.taxBreakdown.map((row) => [row.rate, row.netAmount, row.taxAmount])).toEqual([
      // 5705 × 1980 / 11409 = 990.09
      [21, 4715, 990],
      // 2569 × 424 / 5138 = 212
      [9, 2357, 212],
      [0, 1178, 0],
    ])
    expect(split.taxAmount).toBe(1202)
  })

  test('an invoice with one tax figure and no rates: the same share of the tax, and no rows', () => {
    // A third of 6655 refunded; 2218 × 1155 / 6655 = 384.94
    expect(calculateRefundTax(2218, { amount: 6655, taxAmount: 1155, taxBreakdown: [] })).toEqual({
      taxAmount: 385,
      taxBreakdown: [],
    })
    expect(calculateRefundTax(1000, { amount: 5000, taxAmount: 0 })).toEqual({ taxAmount: 0, taxBreakdown: [] })
  })

  test('nothing to be in proportion to', () => {
    expect(calculateRefundTax(1000, { amount: 0, taxAmount: 0 })).toBeNull()
  })

  test('refuses an amount it cannot split', () => {
    for (const amount of [-100, 10.5, Number.NaN, 2 ** 53]) {
      expect(() => calculateRefundTax(amount, invoice), String(amount)).toThrow(RangeError)
    }
    expect(() => calculateRefundTax(100, invoice, { paymentAmount: -1 })).toThrow(RangeError)
    expect(() => calculateRefundTax(100, invoice, { earlierRefunds: [{ amount: 0.5 }] })).toThrow(RangeError)
  })

  test('a refund of more than the invoice carries the tax of the invoice and no more', () => {
    const split = calculateRefundTax(invoice.amount * 2, invoice)!

    expect(split.taxAmount).toBe(invoice.taxAmount)
    expect(split.taxBreakdown.map((row) => [row.netAmount, row.taxAmount])).toEqual(
      invoice.taxBreakdown.map((row) => [row.netAmount, row.taxAmount]),
    )
    expect(calculateRefundTax(200, { amount: 100, taxAmount: 21 })).toEqual({ taxAmount: 21, taxBreakdown: [] })
  })

  /**
   * Refunds `amounts` one after another, each knowing the ones before it, and returns what
   * they recorded together.
   */
  const refundInParts = (source: Parameters<typeof calculateRefundTax>[1], amounts: number[], paymentAmount?: number) => {
    const earlierRefunds: NonNullable<Parameters<typeof calculateRefundTax>[2]>['earlierRefunds'] = []
    let taxAmount = 0
    const rows: [number, number][] = []
    for (const amount of amounts) {
      const split = calculateRefundTax(amount, source, { earlierRefunds: [...earlierRefunds], paymentAmount })!
      taxAmount += split.taxAmount
      split.taxBreakdown.forEach((row, index) => {
        expect(row.netAmount).toBeGreaterThanOrEqual(0)
        expect(row.taxAmount).toBeGreaterThanOrEqual(0)
        rows[index] = [(rows[index]?.[0] ?? 0) + row.netAmount, (rows[index]?.[1] ?? 0) + row.taxAmount]
      })
      if (split.taxBreakdown.length > 0 && paymentAmount === undefined) {
        expect(split.taxBreakdown.reduce((sum, row) => sum + row.netAmount + row.taxAmount, 0)).toBe(amount)
      }
      earlierRefunds.push({ amount, taxAmount: split.taxAmount, taxBreakdown: split.taxBreakdown })
    }
    return { rows, taxAmount }
  }
  const equalParts = (amount: number, count: number) => {
    const each = Math.floor(amount / count)
    return Array.from({ length: count }, (_, index) => (index === count - 1 ? amount - each * (count - 1) : each))
  }

  test('refunds that return the whole payment add up to the invoice, in any number of parts', () => {
    const inclusive = calculateInvoiceTotals({ lines: [line(999, { taxRate: 21 }), line(1090, { taxRate: 9 })], pricesIncludeTax: true })
    const overridden = calculateInvoiceTotals({ lines: [line(10000, { taxRate: 21 })], taxAmountOverride: 1999 })

    for (const source of [invoice, inclusive, overridden]) {
      const expected = {
        rows: source.taxBreakdown.map((row) => [row.netAmount, row.taxAmount]),
        taxAmount: source.taxAmount,
      }
      // The invoice of 20.89 is also refunded one cent at a time.
      for (const count of [1, 2, 3, 7, 40, 100, ...(source === inclusive ? [source.amount] : [])]) {
        expect(refundInParts(source, equalParts(source.amount, count)), `${source.amount} in ${count} parts`).toEqual(expected)
      }
    }
  })

  test('the same for 300 random invoices refunded in random parts', () => {
    const next = random(4242)
    const integer = (max: number) => Math.floor(next() * (max + 1))
    const rates = [0, 9, 21, 9.975, 100]

    for (let run = 0; run < 300; run += 1) {
      const source = calculateInvoiceTotals({
        lines: Array.from({ length: 1 + integer(4) }, () => line(1 + integer(30_000), { taxRate: rates[integer(rates.length - 1)] })),
        pricesIncludeTax: integer(1) === 1,
      })
      const amounts: number[] = []
      let left = source.amount
      while (left > 0) {
        const amount = integer(3) === 0 ? left : 1 + integer(left - 1)
        amounts.push(amount)
        left -= amount
      }

      expect(refundInParts(source, amounts), JSON.stringify({ amounts, source })).toEqual({
        rows: source.taxBreakdown.map((row) => [row.netAmount, row.taxAmount]),
        taxAmount: source.taxAmount,
      })
    }
  })

  test('a payment of part of the invoice: its refunds return that part of the tax', () => {
    // 9452 of 18904 was paid: 5705 / 2569 / 1178 including 990 / 212 / 0 tax.
    const share = { rows: [[4715, 990], [2357, 212], [1178, 0]], taxAmount: 1202 }

    expect(refundInParts(invoice, [9452], 9452)).toEqual(share)
    expect(refundInParts(invoice, equalParts(9452, 7), 9452)).toEqual(share)
  })

  test('a payment of more than the invoice: what was paid on top carries no tax', () => {
    // 20000 paid for 18904. Half of it refunded is half of every row and half of the 1096 on top.
    const half = calculateRefundTax(10000, invoice, { paymentAmount: 20000 })!
    expect(half.taxAmount).toBe(1202)
    expect(half.taxBreakdown.reduce((sum, row) => sum + row.netAmount + row.taxAmount, 0)).toBe(9452)

    expect(refundInParts(invoice, equalParts(20000, 7), 20000)).toEqual({
      rows: invoice.taxBreakdown.map((row) => [row.netAmount, row.taxAmount]),
      taxAmount: invoice.taxAmount,
    })
  })

  test('one tax figure and a payment above the invoice: the refunds still return all of the tax', () => {
    // The payment paid 12100 for an invoice of 6050 with 1050 tax, so half of every refund
    // comes out of what was paid on top and carries no tax. The second refund has to count
    // the first one the same way: 3025 of it came out of the invoice, not all 6050.
    const oneFigure = { amount: 6050, taxAmount: 1050, taxBreakdown: [] }
    const first = calculateRefundTax(6050, oneFigure, { paymentAmount: 12100 })!
    expect(first.taxAmount).toBe(525)
    const second = calculateRefundTax(6050, oneFigure, {
      earlierRefunds: [{ amount: 6050, taxAmount: first.taxAmount, taxBreakdown: [] }],
      paymentAmount: 12100,
    })!
    expect(second.taxAmount).toBe(525)

    // And in uneven parts, each stored split fed back as an earlier refund.
    const earlierRefunds: { amount: number; taxAmount: number; taxBreakdown: never[] }[] = []
    let returned = 0
    for (const amount of [1, 4033, 17, 5000, 3049]) {
      const split = calculateRefundTax(amount, oneFigure, { earlierRefunds: [...earlierRefunds], paymentAmount: 12100 })!
      returned += split.taxAmount
      earlierRefunds.push({ amount, taxAmount: split.taxAmount, taxBreakdown: [] })
    }
    expect(returned).toBe(1050)
  })

  test('an earlier refund without a split counts as if it had been split at the time', () => {
    // 1000 of 6776 with 1176 tax: 173.55 → 174. The next 1000 gets what is left in proportion:
    // 1000 × (1176 − 174) / 5776 = 173.48 → 173.
    const unrated = { amount: 6776, taxAmount: 1176 }

    expect(calculateRefundTax(1000, unrated)).toEqual({ taxAmount: 174, taxBreakdown: [] })
    expect(calculateRefundTax(1000, unrated, { earlierRefunds: [{ amount: 1000 }] })).toEqual({ taxAmount: 173, taxBreakdown: [] })
    expect(calculateRefundTax(1000, unrated, { earlierRefunds: [{ amount: 1000, taxAmount: null }] })).toEqual({ taxAmount: 173, taxBreakdown: [] })
  })

  test('an earlier refund with a split of the host counts with that split', () => {
    const unrated = { amount: 6776, taxAmount: 1176 }
    // The host recorded no tax on the first 1000, so all 1176 is left on the remaining 5776.
    expect(calculateRefundTax(5776, unrated, { earlierRefunds: [{ amount: 1000, taxAmount: 0 }] })).toEqual({ taxAmount: 1176, taxBreakdown: [] })
    // The host recorded more tax than the invoice has: nothing is left, and nothing goes below zero.
    expect(calculateRefundTax(5776, unrated, { earlierRefunds: [{ amount: 1000, taxAmount: 5000 }] })).toEqual({ taxAmount: 0, taxBreakdown: [] })

    // An invoice with rows, and a split of the host without rows: its tax figure still counts.
    const rated = { amount: 12100, taxAmount: 2100, taxBreakdown: [{ netAmount: 10000, rate: 21, taxAmount: 2100 }] }
    expect(calculateRefundTax(6050, rated, { earlierRefunds: [{ amount: 6050, taxAmount: 0 }] })!.taxAmount).toBe(2100)
    expect(calculateRefundTax(6050, rated, { earlierRefunds: [{ amount: 6050, taxAmount: 1050 }] })!.taxAmount).toBe(1050)
    expect(calculateRefundTax(6050, rated, { earlierRefunds: [{ amount: 6050, taxAmount: 2100 }] })!.taxAmount).toBe(0)

    // With rows: the host put a whole first refund of 1000 on the 21% row.
    const split = calculateRefundTax(invoice.amount - 1000, invoice, {
      earlierRefunds: [{ amount: 1000, taxAmount: 174, taxBreakdown: [{ netAmount: 826, rate: 21, taxAmount: 174 }] }],
    })!
    expect(split.taxBreakdown.map((row) => [row.netAmount, row.taxAmount])).toEqual([
      [9429 - 826, 1980 - 174],
      [4714, 424],
      [2357, 0],
    ])
  })
})
