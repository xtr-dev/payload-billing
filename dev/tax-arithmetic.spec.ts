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
})
