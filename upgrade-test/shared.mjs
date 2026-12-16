// What the seed and the assertions of the upgrade test have in common.

export const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}

export const items = [
  { description: 'A', quantity: 2, unitAmount: 1500 },
  { description: 'B', quantity: 1, unitAmount: 2600 },
]

// "Not a number" is written as text: JSON has no NaN, and it must not look like an empty field.
const figure = (value) => (Number.isNaN(value) ? 'NaN' : value)

/** The figures of an invoice that an upgrade must not change. */
export const figures = ({ amount, discountAmount, number, status, subtotal, taxAmount }) => ({
  amount, discountAmount: figure(discountAmount), number, status, subtotal, taxAmount: figure(taxAmount),
})

export const allInvoices = async (payload) => (await payload.find({ collection: 'invoices', limit: 100, sort: 'createdAt' })).docs

/**
 * Whether the version to upgrade from is 0.16: the version that stored empty and unreadable
 * figures, numbers with white space behind them and payments without their invoice. Later
 * versions refuse or repair these, so only a 0.16 database can be seeded with them.
 */
export const isLegacy = (from) => /^0\.16\./.test(from.version)

// The invoices the seed stores on 0.16 after the first six, by what that version left in them.
export const LEGACY = {
  discountUnreadable: 9, emptyTaxA: 6, emptyTaxB: 7, paddedNumber: 10, paddedOtherwise: 12, paddedSeriesNumber: 11, paidByHand: 13, taxUnreadable: 8,
}

// A number with a space behind it, outside of the series: 0.16 stored it as sent.
export const PADDED_NUMBER = 'LEGACY-7 '
// The same in the format of the new series: the counter has to step over it although the
// database holds it as another value than the number the series would hand out.
export const PADDED_SERIES_NUMBER = 'INV-2026-0004 '
// A series number with a no-break space behind it, as a paste from a web page or a spreadsheet
// leaves it. It is white space to `trim()`, and so to the counter and the trimming step.
export const PADDED_OTHERWISE = 'INV-2026-0005 '

/**
 * How many of the seeded invoices the step `repair-unreadable-invoice-figures` has to
 * change: those with an empty tax, or with a tax or discount that is not a number. Five on
 * SQLite and Postgres. Four on MongoDB, which cannot hold "not a number", so that the
 * invoice seeded for an unreadable discount has a readable one there.
 */
export const unreadableFigures = (seeded) =>
  seeded.filter(({ discountAmount, taxAmount }) => taxAmount === null || taxAmount === 'NaN' || discountAmount === 'NaN').length
