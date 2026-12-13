/**
 * Tax arithmetic for invoices and refunds. Everything here is a pure function over whole cents;
 * `src/collections/invoices.ts` and `src/collections/refunds.ts` call it from their hooks.
 *
 * The rules, in the order they are applied:
 *
 * 1. Lines are grouped. Lines with the same tax category and rate form a group; lines with a
 *    plain rate and no category form a group per rate; lines without either form one group at
 *    0%. A category and a plain rate of the same percentage are two groups.
 * 2. An invoice-level discount is spread over the groups in proportion to their line totals,
 *    in whole cents, by the largest-remainder method ({@link allocate}).
 * 3. Tax is calculated once per group on the group's total after discount, not per line, and
 *    rounded to the cent with halves away from zero ({@link roundDivide}).
 *    - Prices excluding tax: `tax = round(net × rate)`.
 *    - Prices including tax: `tax = round(gross × rate / (100 + rate))` and the net is what
 *      remains, so net and tax always add up to the price the customer was quoted.
 *
 * No floating point number takes part in a calculation. Amounts are whole cents, and a rate is
 * turned into a whole number of ten-thousandths of a percent before it is used
 * ({@link rateUnits}); the products are computed with `BigInt`, which cannot overflow.
 */

/** A percentage has at most this many decimals (`9.975` has three). */
const TAX_RATE_DECIMALS = 4

/** How many rate units make 100%: a rate unit is one ten-thousandth of a percent. */
const UNITS_PER_100_PERCENT = 1_000_000n

/**
 * A tax rate in percent as a whole number of ten-thousandths of a percent (`21` gives 210000,
 * `9.975` gives 99750), or `null` when the value is not a rate the plugin accepts: not a finite
 * number, below 0, above 100, or with more than four decimals.
 *
 * The number is read through its decimal text. `9.975` is not exactly representable in binary
 * floating point, but JavaScript prints the shortest decimal that identifies a number, so the
 * text of a rate with up to four decimals is the rate as it was written.
 */
export const rateUnits = (rate: unknown): bigint | null => {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100) {
    return null
  }
  // toFixed never switches to exponent notation for numbers of this size, unlike String().
  const text = rate.toFixed(TAX_RATE_DECIMALS + 4)
  const [whole, fraction = ''] = text.split('.')
  // Anything after the fourth decimal means the rate was written with more precision than is kept.
  if (/[1-9]/.test(fraction.slice(TAX_RATE_DECIMALS))) {
    return null
  }
  return BigInt(whole + fraction.slice(0, TAX_RATE_DECIMALS))
}

/**
 * `numerator / denominator` rounded to the nearest whole number, with a half rounded away from
 * zero: 0.5 becomes 1 and -0.5 becomes -1. Rounding away from zero makes a negative amount the
 * mirror image of the positive one, so a credit for an invoice carries exactly the invoice's
 * tax with a minus sign. `denominator` must be positive.
 *
 * @internal Exported for dev/tax-arithmetic.spec.ts; not part of the package's API.
 */
export const roundDivide = (numerator: bigint, denominator: bigint): bigint => {
  const negative = numerator < 0n
  const magnitude = negative ? -numerator : numerator
  const rounded = (2n * magnitude + denominator) / (2n * denominator)
  return negative ? -rounded : rounded
}

/**
 * The tax on a net amount: `net × rate`, rounded with {@link roundDivide}.
 *
 * @internal Exported for dev/tax-arithmetic.spec.ts; not part of the package's API.
 */
export const taxOnNet = (net: number, units: bigint): number =>
  Number(roundDivide(BigInt(net) * units, UNITS_PER_100_PERCENT))

/**
 * The tax contained in a gross amount: `gross × rate / (100% + rate)`, rounded with {@link roundDivide}.
 *
 * @internal Exported for dev/tax-arithmetic.spec.ts; not part of the package's API.
 */
export const taxInGross = (gross: number, units: bigint): number =>
  Number(roundDivide(BigInt(gross) * units, UNITS_PER_100_PERCENT + units))

/**
 * Splits `total` over `weights` in proportion, in whole numbers that add up to `total` exactly
 * (the largest-remainder method):
 *
 * 1. every part gets its exact share rounded down;
 * 2. the cents that are left over (fewer than there are parts) go one each to the parts whose
 *    exact share had the largest fraction cut off; between equal fractions the earlier part
 *    wins.
 *
 * Weights must not be negative. With only zero weights there is nothing to be in proportion
 * to, and the whole `total` goes to the first part. A negative `total` is split as its positive
 * counterpart and the parts are negated.
 *
 * @internal Exported for dev/tax-arithmetic.spec.ts; not part of the package's API.
 */
export const allocate = (total: number, weights: number[]): number[] => {
  if (weights.length === 0) {
    return []
  }
  if (total < 0) {
    return allocate(-total, weights).map((part) => (part === 0 ? 0 : -part))
  }
  const sum = weights.reduce((acc, weight) => acc + BigInt(weight), 0n)
  if (sum === 0n) {
    return weights.map((_, index) => (index === 0 ? total : 0))
  }
  const parts = weights.map((weight) => {
    const exact = BigInt(total) * BigInt(weight)
    return { part: exact / sum, remainder: exact % sum }
  })
  let left = BigInt(total) - parts.reduce((acc, { part }) => acc + part, 0n)
  const byRemainder = parts
    .map(({ remainder }, index) => ({ index, remainder }))
    // Array.prototype.sort is stable, so equal remainders stay in their original order.
    .sort((a, b) => (a.remainder === b.remainder ? 0 : a.remainder > b.remainder ? -1 : 1))
  for (const { index } of byRemainder) {
    if (left === 0n) {
      break
    }
    parts[index].part += 1n
    left -= 1n
  }
  return parts.map(({ part }) => Number(part))
}

/** What the calculation needs to know of an invoice line. */
export interface TaxableLine {
  /** The line total in cents: quantity × unit price. */
  amount: number
  /** Key of the tax category that was applied, if any. */
  taxCategory?: null | string
  /** The category's label at the time, or a label of the host's for a plain rate. */
  taxLabel?: null | string
  /** The rate in percent that applies to the line. `null` or missing: the line carries no tax. */
  taxRate?: null | number
  /** Why no tax is charged (reverse charge, export, exempt), when the category says so. */
  taxReason?: null | string
}

/** One row of an invoice's tax breakdown: the lines taxed alike, after discount. */
export interface TaxBreakdownRow {
  /** The label of the category or rate, as it was when the lines were taxed. */
  label: null | string
  /** The group's amount without tax, in cents, after its share of the discount. */
  netAmount: number
  /** The rate in percent. */
  rate: number
  /** Why no tax is charged, when the category says so. */
  reason: null | string
  /** The tax on `netAmount`, in cents. */
  taxAmount: number
  /** Key of the tax category, or `null` for lines taxed at a plain rate or not at all. */
  taxCategory: null | string
}

export interface InvoiceTotalsInput {
  /** The invoice-level discount in cents, in the same terms as the prices. */
  discountAmount?: null | number
  lines: TaxableLine[]
  /** `true` when the line amounts and the discount include tax. */
  pricesIncludeTax?: boolean | null
  /**
   * A tax total the host supplies in place of the calculated one. With it there is no
   * breakdown: a total that was not calculated per rate cannot be divided over the rates.
   */
  taxAmountOverride?: null | number
}

export interface InvoiceTotals {
  /** What the customer pays, in cents. */
  amount: number
  /** Sum of the line amounts, in cents. Includes tax when the prices do. */
  subtotal: number
  /** The invoice's tax in cents: the sum of the breakdown, or the override. */
  taxAmount: number
  /** One row per tax group, in the order the groups first appear. Empty without rates or with an override. */
  taxBreakdown: TaxBreakdownRow[]
}

/** Whether a line says anything about tax: a category or a rate. */
export const hasTaxInfo = (line: Pick<TaxableLine, 'taxCategory' | 'taxRate'>): boolean =>
  (typeof line.taxCategory === 'string' && line.taxCategory !== '') || typeof line.taxRate === 'number'

/**
 * Calculates an invoice's totals and tax breakdown from its lines.
 *
 * - Prices excluding tax: `amount = subtotal − discountAmount + taxAmount`.
 * - Prices including tax: `amount = subtotal − discountAmount`, and `taxAmount` is the part of
 *   `amount` that is tax.
 * - In both: the rows' `netAmount + taxAmount` add up to `amount`, and their `taxAmount` to the
 *   invoice's `taxAmount`.
 *
 * Without a category or rate on any line, and with an override, the breakdown is empty and
 * `taxAmount` is the override (0 without one).
 *
 * The caller has validated the input: amounts are whole cents, rates pass {@link rateUnits}
 * (a rate that does not is treated as 0), and the discount is not above the subtotal.
 */
export const calculateInvoiceTotals = ({
  discountAmount,
  lines,
  pricesIncludeTax,
  taxAmountOverride,
}: InvoiceTotalsInput): InvoiceTotals => {
  const discount = discountAmount || 0
  const inclusive = pricesIncludeTax === true
  const subtotal = lines.reduce((sum, line) => sum + (line.amount || 0), 0)
  const overridden = typeof taxAmountOverride === 'number'

  if (overridden || !lines.some(hasTaxInfo)) {
    const taxAmount = overridden ? taxAmountOverride : 0
    return {
      amount: inclusive ? subtotal - discount : subtotal - discount + taxAmount,
      subtotal,
      taxAmount,
      taxBreakdown: [],
    }
  }

  interface Group {
    label: null | string
    reason: null | string
    taxCategory: null | string
    total: number
    units: bigint
  }
  const groups = new Map<string, Group>()
  for (const line of lines) {
    const units = rateUnits(line.taxRate ?? 0) ?? 0n
    const taxCategory = line.taxCategory || null
    // The rate is part of a category's key too: lines of one category can carry different
    // rates when the category's rate was changed between two edits of the invoice, and each
    // rate is then calculated on its own lines.
    const key = `${taxCategory === null ? 'rate' : `category:${taxCategory}`}:${units}`
    const group = groups.get(key)
    if (group) {
      group.total += line.amount || 0
      group.label ??= line.taxLabel || null
      group.reason ??= line.taxReason || null
    } else {
      groups.set(key, {
        label: line.taxLabel || null,
        reason: line.taxReason || null,
        taxCategory,
        total: line.amount || 0,
        units,
      })
    }
  }

  const ordered = [...groups.values()]
  const discounts = allocate(discount, ordered.map((group) => group.total))
  const taxBreakdown = ordered.map((group, index): TaxBreakdownRow => {
    const afterDiscount = group.total - discounts[index]
    const taxAmount = inclusive ? taxInGross(afterDiscount, group.units) : taxOnNet(afterDiscount, group.units)
    return {
      label: group.label,
      netAmount: inclusive ? afterDiscount - taxAmount : afterDiscount,
      rate: Number(group.units) / 10 ** TAX_RATE_DECIMALS,
      reason: group.reason,
      taxAmount,
      taxCategory: group.taxCategory,
    }
  })

  const taxAmount = taxBreakdown.reduce((sum, row) => sum + row.taxAmount, 0)
  return {
    amount: inclusive ? subtotal - discount : subtotal - discount + taxAmount,
    subtotal,
    taxAmount,
    taxBreakdown,
  }
}

/** What {@link calculateRefundTax} reads from the invoice a refund's payment paid. */
export interface RefundTaxSource {
  /** The invoice's total in cents. */
  amount?: null | number
  taxAmount?: null | number
  /** The invoice's stored breakdown; a stored row may lack the optional texts. */
  taxBreakdown?: ({ label?: null | string; reason?: null | string; taxCategory?: null | string } & Pick<
    TaxBreakdownRow,
    'netAmount' | 'rate' | 'taxAmount'
  >)[] | null
}

export interface RefundTax {
  /** How much of the refunded amount is tax, in cents. */
  taxAmount: number
  /** The refunded amount per tax group: net and tax. Empty when the invoice has no breakdown. */
  taxBreakdown: TaxBreakdownRow[]
}

/**
 * Divides a refunded amount into net and tax in the proportions of the invoice it refunds.
 *
 * With a breakdown on the invoice: the refund is spread over the invoice's tax groups in
 * proportion to each group's gross amount (largest remainder, so the parts add up to the
 * refund), and within each group the tax part is the group's share of tax:
 * `round(part × group tax / group gross)`. A full refund therefore returns exactly the
 * invoice's breakdown.
 *
 * Without a breakdown (an invoice without rates, or with a tax total the host supplied):
 * `taxAmount = round(refund × invoice tax / invoice amount)` and no rows.
 *
 * Returns `null` when the invoice has no amount to be in proportion to.
 */
export const calculateRefundTax = (refundAmount: number, invoice: RefundTaxSource): null | RefundTax => {
  const invoiceAmount = invoice.amount || 0
  if (invoiceAmount <= 0) {
    return null
  }
  const rows = invoice.taxBreakdown ?? []
  if (rows.length === 0) {
    return {
      taxAmount: Number(roundDivide(BigInt(refundAmount) * BigInt(invoice.taxAmount || 0), BigInt(invoiceAmount))),
      taxBreakdown: [],
    }
  }

  const gross = rows.map((row) => row.netAmount + row.taxAmount)
  const parts = allocate(refundAmount, gross)
  const taxBreakdown = rows.map((row, index): TaxBreakdownRow => {
    const part = parts[index]
    const taxAmount =
      gross[index] > 0 ? Number(roundDivide(BigInt(part) * BigInt(row.taxAmount), BigInt(gross[index]))) : 0
    return {
      label: row.label ?? null,
      netAmount: part - taxAmount,
      rate: row.rate,
      reason: row.reason ?? null,
      taxAmount,
      taxCategory: row.taxCategory ?? null,
    }
  })
  return { taxAmount: taxBreakdown.reduce((sum, row) => sum + row.taxAmount, 0), taxBreakdown }
}
