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
 * No floating point arithmetic takes part in a calculation. Every amount that comes in is
 * checked to be a whole number that a JavaScript number holds exactly ({@link MAX_AMOUNT}),
 * a rate is turned into a whole number of ten-thousandths of a percent ({@link rateUnits}),
 * and every sum, product and division is done with `BigInt`, which cannot overflow or round.
 * A result is turned back into a number only after the same check, so a total that a number
 * cannot hold exactly is an error and never a figure that is a cent off.
 */

/**
 * The largest amount in cents the plugin stores or calculates with: 9,007,199,254,740,991
 * (`Number.MAX_SAFE_INTEGER`). Above it a JavaScript number no longer holds every whole number,
 * so sums would silently be a cent off, and SQLite's driver refuses to return such a value at
 * all, which makes every query that touches the row fail.
 */
export const MAX_AMOUNT = Number.MAX_SAFE_INTEGER

/** A percentage has at most this many decimals (`9.975` has three). */
const TAX_RATE_DECIMALS = 4

/** How many rate units make 100%: a rate unit is one ten-thousandth of a percent. */
const UNITS_PER_100_PERCENT = 1_000_000n

/**
 * A tax rate in percent as a whole number of ten-thousandths of a percent (`21` gives 210000,
 * `9.975` gives 99750), or `null` when the value is not a rate the plugin accepts: not a finite
 * number, below 0, above 100, or not a number with at most four decimals.
 *
 * The number is read through its decimal text. `9.975` is not exactly representable in binary
 * floating point, but the text of the number with four decimals is the rate as it was written.
 * A rate is accepted only when that text reads back as the very same number. That refuses
 * `0.1 + 0.2` (0.30000000000000004) and `21.00000000001`: they are close to a rate with four
 * decimals but are stored as sent, so the stored line would show a different number from the
 * one the tax was calculated with.
 */
export const rateUnits = (rate: unknown): bigint | null => {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100) {
    return null
  }
  // toFixed never switches to exponent notation for numbers of this size, unlike String().
  const text = rate.toFixed(TAX_RATE_DECIMALS)
  if (Number(text) !== rate) {
    return null
  }
  return BigInt(text.replace('.', ''))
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
 * An input amount as a `BigInt`. Throws when it is not a whole number that a JavaScript number
 * holds exactly: a fraction of a cent, `NaN`, a string, or a magnitude above {@link MAX_AMOUNT}.
 */
const cents = (value: unknown, name: string): bigint => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a whole number of cents between -${MAX_AMOUNT} and ${MAX_AMOUNT}, got ${String(value)}`)
  }
  return BigInt(value)
}

/** A calculated amount as a number. Throws when a number cannot hold it exactly. */
const fromCents = (value: bigint, name: string): number => {
  if (value > BigInt(MAX_AMOUNT) || value < -BigInt(MAX_AMOUNT)) {
    throw new RangeError(`${name} exceeds the largest amount that can be stored, ${MAX_AMOUNT} cents`)
  }
  return Number(value)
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
 * {@link allocate} over `BigInt`s. `order` decides between parts whose exact shares had the
 * same fraction cut off: the part with the lowest number gets the cent. Without it the earlier
 * part does.
 */
const allocateExact = (total: bigint, weights: bigint[], order?: number[]): bigint[] => {
  if (weights.length === 0) {
    return []
  }
  if (total < 0n) {
    return allocateExact(-total, weights, order).map((part) => -part)
  }
  const sum = weights.reduce((acc, weight) => acc + weight, 0n)
  if (sum === 0n) {
    return weights.map((_, index) => (index === 0 ? total : 0n))
  }
  const parts = weights.map((weight) => {
    const exact = total * weight
    return { part: exact / sum, remainder: exact % sum }
  })
  let left = total - parts.reduce((acc, { part }) => acc + part, 0n)
  const byRemainder = parts
    .map(({ remainder }, index) => ({ index, rank: order ? order[index] : index, remainder }))
    .sort((a, b) => (a.remainder === b.remainder ? a.rank - b.rank : a.remainder > b.remainder ? -1 : 1))
  for (const { index } of byRemainder) {
    if (left === 0n) {
      break
    }
    parts[index].part += 1n
    left -= 1n
  }
  return parts.map(({ part }) => part)
}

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
export const allocate = (total: number, weights: number[]): number[] =>
  allocateExact(BigInt(total), weights.map(BigInt)).map((part) => (part === 0n ? 0 : Number(part)))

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
  /** The invoice-level discount in cents, in the same terms as the prices. From 0 to the subtotal. */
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
 * The result does not depend on the order of the lines, except for the order of the rows.
 *
 * Throws a `RangeError` on input it cannot calculate with, so a mistake in the caller's data is
 * not turned into a plausible total:
 * - a line amount, discount or override that is not a whole number of cents within
 *   {@link MAX_AMOUNT} (a fraction, `NaN`, a string);
 * - a `taxRate` that {@link rateUnits} refuses (not a number, below 0, above 100, more than
 *   four decimals), or a `taxCategory` that is not a string;
 * - a discount below 0 or above the subtotal, or a discount on lines of which a tax group
 *   has a negative total (a discount cannot be spread in proportion to a negative amount);
 * - a total that exceeds {@link MAX_AMOUNT}.
 *
 * Line amounts may be negative, for a credit: each group's tax is then the tax of the positive
 * amount with a minus sign.
 */
export const calculateInvoiceTotals = ({
  discountAmount,
  lines,
  pricesIncludeTax,
  taxAmountOverride,
}: InvoiceTotalsInput): InvoiceTotals => {
  const inclusive = pricesIncludeTax === true
  const amounts = lines.map((line, index) => cents(line.amount, `lines[${index}].amount`))
  const subtotal = amounts.reduce((sum, amount) => sum + amount, 0n)
  const discount = discountAmount === null || discountAmount === undefined ? 0n : cents(discountAmount, 'discountAmount')
  if (discount < 0n || discount > (subtotal > 0n ? subtotal : 0n)) {
    throw new RangeError(`discountAmount must be between 0 and the subtotal (${subtotal}), got ${discount}`)
  }
  const override =
    taxAmountOverride === null || taxAmountOverride === undefined ? null : cents(taxAmountOverride, 'taxAmountOverride')

  // Every line is checked, also when an override makes its rate irrelevant to the total.
  const rated = lines.map((line, index) => {
    if (line.taxCategory !== null && line.taxCategory !== undefined && typeof line.taxCategory !== 'string') {
      throw new RangeError(`lines[${index}].taxCategory must be a string, got ${typeof line.taxCategory}`)
    }
    if (line.taxRate === null || line.taxRate === undefined) {
      return 0n
    }
    const units = rateUnits(line.taxRate)
    if (units === null) {
      throw new RangeError(
        `lines[${index}].taxRate must be a percentage from 0 to 100 with at most four decimals, got ${String(line.taxRate)}`,
      )
    }
    return units
  })

  if (override !== null || !lines.some(hasTaxInfo)) {
    const taxAmount = override ?? 0n
    return {
      amount: fromCents(inclusive ? subtotal - discount : subtotal - discount + taxAmount, 'amount'),
      subtotal: fromCents(subtotal, 'subtotal'),
      taxAmount: fromCents(taxAmount, 'taxAmount'),
      taxBreakdown: [],
    }
  }

  interface Group {
    label: null | string
    reason: null | string
    taxCategory: null | string
    total: bigint
    units: bigint
  }
  const groups = new Map<string, Group>()
  lines.forEach((line, index) => {
    const units = rated[index]
    const taxCategory = line.taxCategory || null
    // The rate is part of a category's key too: lines of one category can carry different
    // rates when the category's rate was changed between two edits of the invoice, and each
    // rate is then calculated on its own lines.
    const key = `${taxCategory === null ? 'rate' : `category:${taxCategory}`}:${units}`
    const group = groups.get(key)
    if (group) {
      group.total += amounts[index]
      group.label ??= line.taxLabel || null
      group.reason ??= line.taxReason || null
    } else {
      groups.set(key, {
        label: line.taxLabel || null,
        reason: line.taxReason || null,
        taxCategory,
        total: amounts[index],
        units,
      })
    }
  })

  const ordered = [...groups.values()]
  if (discount > 0n && ordered.some((group) => group.total < 0n)) {
    throw new RangeError('A discount cannot be spread over lines when a tax group has a negative total')
  }

  // Which group gets a left-over cent of the discount when two lost the same fraction: the one
  // with the lower rate, and between equal rates the plain rate before a category, and
  // categories by their key. That is a property of the groups and not of where their lines
  // stand, so the same lines in another order give the same total.
  const byTieRule = ordered
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      if (a.group.units !== b.group.units) {
        return a.group.units < b.group.units ? -1 : 1
      }
      const [left, right] = [a.group.taxCategory ?? '', b.group.taxCategory ?? '']
      return left === right ? 0 : left < right ? -1 : 1
    })
  const tieOrder: number[] = []
  byTieRule.forEach(({ index }, rank) => {
    tieOrder[index] = rank
  })

  const discounts = allocateExact(discount, ordered.map((group) => group.total), tieOrder)
  let taxTotal = 0n
  const taxBreakdown = ordered.map((group, index): TaxBreakdownRow => {
    const afterDiscount = group.total - discounts[index]
    const taxAmount = inclusive
      ? roundDivide(afterDiscount * group.units, UNITS_PER_100_PERCENT + group.units)
      : roundDivide(afterDiscount * group.units, UNITS_PER_100_PERCENT)
    taxTotal += taxAmount
    return {
      label: group.label,
      netAmount: fromCents(inclusive ? afterDiscount - taxAmount : afterDiscount, 'A net amount'),
      rate: Number(group.units) / 10 ** TAX_RATE_DECIMALS,
      reason: group.reason,
      taxAmount: fromCents(taxAmount, 'A tax amount'),
      taxCategory: group.taxCategory,
    }
  })

  return {
    amount: fromCents(inclusive ? subtotal - discount : subtotal - discount + taxTotal, 'amount'),
    subtotal: fromCents(subtotal, 'subtotal'),
    taxAmount: fromCents(taxTotal, 'taxAmount'),
    taxBreakdown,
  }
}

/** A stored breakdown row; a stored row may lack the optional texts. */
type StoredTaxRow = { label?: null | string; reason?: null | string; taxCategory?: null | string } & Pick<
  TaxBreakdownRow,
  'netAmount' | 'rate' | 'taxAmount'
>

/** What {@link calculateRefundTax} reads from the invoice a refund's payment paid. */
export interface RefundTaxSource {
  /** The invoice's total in cents. */
  amount?: null | number
  taxAmount?: null | number
  /** The invoice's stored breakdown. */
  taxBreakdown?: null | StoredTaxRow[]
}

/** A refund of the same payment that was made before the one being calculated. */
export interface EarlierRefund {
  /** What it refunded, in cents. */
  amount: number
  /** Its tax part. `null` or missing for a refund stored before refunds had a tax split. */
  taxAmount?: null | number
  /** Its split per rate, when it has one. */
  taxBreakdown?: null | StoredTaxRow[]
}

export interface RefundTaxOptions {
  /**
   * The refunds of the same payment that came before this one, oldest first, without the ones
   * that failed or were canceled. What they took is no longer there to refund.
   */
  earlierRefunds?: EarlierRefund[]
  /**
   * What the refunded payment paid, in cents. Without it the payment is taken to have paid the
   * invoice exactly.
   */
  paymentAmount?: null | number
}

export interface RefundTax {
  /** How much of the refunded amount is tax, in cents. */
  taxAmount: number
  /** The refunded amount per tax group: net and tax. Empty when the invoice has no breakdown. */
  taxBreakdown: TaxBreakdownRow[]
}

/** One tax group of what a payment paid, or of what is left of it: amount including tax, and the tax in it. */
interface Share {
  gross: bigint
  tax: bigint
}

const rowKey = (row: Pick<StoredTaxRow, 'rate' | 'taxCategory'>): string => `${row.taxCategory ?? ''}\u0000${row.rate}`

const clamp = (value: bigint, max: bigint): bigint => (value < 0n ? 0n : value > max ? max : value)

/**
 * Divides a refunded amount into net and tax, so that the refunds of a payment together return
 * exactly what the payment paid of the invoice's tax, per rate.
 *
 * What the payment paid ("its share"): the invoice's breakdown when the payment is for the
 * invoice's amount or more, and otherwise that breakdown scaled down to the payment (spread
 * over the rows in proportion to each row's amount including tax, the tax within a row in
 * proportion). What a payment paid above the invoice's amount carries no tax.
 *
 * A refund takes from what is left of that share after the earlier refunds: it is spread over
 * the rows in proportion to what each row has left (largest remainder, so the parts add up to
 * the refund), and within a row the tax part is `round(part × tax left / amount left)`. The
 * first refund of a payment that paid the invoice exactly is therefore split in the proportions
 * of the invoice, and the refund that returns the last of the payment gets exactly what is
 * left in every row: no cent is lost or made between the invoice and its refunds, however many
 * refunds there are. A row never goes below zero, so the splits this function makes never
 * return more tax than the invoice has (a split the caller of the refunds collection supplies
 * is only held to the refund's own amount). An amount refunded beyond what the payment has left carries no tax; the hooks
 * do not refuse such a refund when a provider reported it, so it has to be split too.
 *
 * An earlier refund counts with the split stored on it: its rows when it has rows, and
 * otherwise its amount divided the way this function divides a refund, with the tax figure
 * stored on it. One without a split (stored before refunds had one) counts as if it had been
 * split by this function at the time.
 *
 * Without a breakdown on the invoice (no rates, or a tax total the host supplied) the same is
 * done with the invoice's one tax figure, and the result has no rows.
 *
 * Returns `null` when the invoice has no amount to be in proportion to. Throws a `RangeError`
 * when `refundAmount`, `paymentAmount` or an earlier refund's amount is not a whole number of
 * cents from 0 to {@link MAX_AMOUNT}.
 */
export const calculateRefundTax = (
  refundAmount: number,
  invoice: RefundTaxSource,
  { earlierRefunds = [], paymentAmount }: RefundTaxOptions = {},
): null | RefundTax => {
  const positive = (value: unknown, name: string): bigint => {
    const amount = cents(value, name)
    if (amount < 0n) {
      throw new RangeError(`${name} must not be negative, got ${amount}`)
    }
    return amount
  }
  const refund = positive(refundAmount, 'refundAmount')

  // The invoice is stored data, not the caller's input: figures the calculation cannot use
  // (missing, negative, a fraction left by an old version) count as nothing there.
  const stored = (value: unknown): bigint => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? BigInt(value) : 0n)
  // An invoice with a credit line can have a row with a negative amount or tax. What a payment
  // paid of each row is then not a share of a positive total, so such an invoice is split by
  // its one tax figure, as an invoice without rows is.
  const storedRows = invoice.taxBreakdown ?? []
  const signed = (value: unknown) => typeof value === 'number' && value < 0
  const rows = storedRows.some((row) => signed(row.netAmount) || signed(row.taxAmount)) ? [] : storedRows
  const hasRows = rows.length > 0
  const invoiceShares: Share[] = hasRows
    ? rows.map((row) => ({ gross: stored(row.netAmount) + stored(row.taxAmount), tax: stored(row.taxAmount) }))
    : [{ gross: stored(invoice.amount), tax: clamp(stored(invoice.taxAmount), stored(invoice.amount)) }]
  const invoiceTotal = invoiceShares.reduce((sum, share) => sum + share.gross, 0n)
  if (stored(invoice.amount) === 0n || invoiceTotal === 0n) {
    return null
  }

  // What the payment paid of each row, and what it paid above the invoice.
  const paid = paymentAmount === null || paymentAmount === undefined ? invoiceTotal : positive(paymentAmount, 'paymentAmount')
  let left: Share[]
  if (paid >= invoiceTotal) {
    left = invoiceShares.map((share) => ({ ...share }))
  } else {
    const parts = allocateExact(paid, invoiceShares.map((share) => share.gross))
    left = invoiceShares.map((share, index) => ({
      gross: parts[index],
      tax: share.gross > 0n ? roundDivide(parts[index] * share.tax, share.gross) : 0n,
    }))
  }
  let untaxedLeft = paid > invoiceTotal ? paid - invoiceTotal : 0n

  /** Takes `amount` from what is left, in proportion, and returns what it took per row. */
  const take = (amount: bigint): Share[] => {
    const available = left.reduce((sum, share) => sum + share.gross, untaxedLeft)
    const parts = allocateExact(amount > available ? available : amount, [...left.map((share) => share.gross), untaxedLeft])
    const taken = left.map((share, index) => ({
      gross: parts[index],
      tax: share.gross > 0n ? roundDivide(parts[index] * share.tax, share.gross) : 0n,
    }))
    taken.forEach((share, index) => {
      left[index].gross -= share.gross
      left[index].tax -= share.tax
    })
    untaxedLeft -= parts[left.length]
    return taken
  }

  const rowIndex = new Map(rows.map((row, index) => [rowKey(row), index]))
  earlierRefunds.forEach((earlier, position) => {
    const amount = positive(earlier.amount, `earlierRefunds[${position}].amount`)
    const earlierRows = earlier.taxBreakdown ?? []
    if (hasRows && earlierRows.length > 0) {
      // The split stored on the refund, row by row. A row of a rate the invoice does not
      // have, and what the rows leave of the amount, come out of the untaxed part.
      let attributed = 0n
      for (const row of earlierRows) {
        const index = rowIndex.get(rowKey(row))
        if (index === undefined) {
          continue
        }
        const gross = clamp(stored(row.netAmount) + stored(row.taxAmount), left[index].gross)
        left[index].gross -= gross
        left[index].tax = clamp(left[index].tax - stored(row.taxAmount), left[index].gross)
        attributed += gross
      }
      untaxedLeft = clamp(untaxedLeft - (amount - attributed), untaxedLeft)
    } else {
      // No rows to go by: the refund's amount is taken the way this function divides a
      // refund, over what every row and the untaxed part had left at the time. Charging the
      // whole amount to the rows instead would leave too little taxed amount for the later
      // refunds whenever the payment paid more than the invoice.
      const taxBefore = left.map((share) => share.tax)
      const replayed = take(amount)
      if (typeof earlier.taxAmount === 'number') {
        // The tax is the figure stored on the refund, which the host may have supplied. For
        // a split this function made it is the figure `take` has just arrived at again. It
        // is spread over the rows as `take` spread its own tax, or over the tax the rows
        // had left when `take` found none.
        const replayedTax = replayed.map((share) => share.tax)
        const weights = replayedTax.some((tax) => tax > 0n) ? replayedTax : taxBefore
        const storedTax = allocateExact(stored(earlier.taxAmount), weights)
        left.forEach((share, index) => {
          share.tax = clamp(taxBefore[index] - storedTax[index], share.gross)
        })
      }
    }
  })

  const taken = take(refund)
  const taxAmount = Number(taken.reduce((sum, share) => sum + share.tax, 0n))
  if (!hasRows) {
    return { taxAmount, taxBreakdown: [] }
  }
  return {
    taxAmount,
    taxBreakdown: rows.map((row, index): TaxBreakdownRow => ({
      label: row.label ?? null,
      netAmount: Number(taken[index].gross - taken[index].tax),
      rate: row.rate,
      reason: row.reason ?? null,
      taxAmount: Number(taken[index].tax),
      taxCategory: row.taxCategory ?? null,
    })),
  }
}
