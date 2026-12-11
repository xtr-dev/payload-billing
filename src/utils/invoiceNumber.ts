import type { PayloadRequest } from 'payload'

/**
 * How many numbers the invoices hook tries before it stores the invoice with the last one it
 * drew. A stored invoice with the drawn number needs another server to have drawn the same
 * three digits in the same millisecond; five in a row do not happen by chance, so reaching the
 * limit means something else is wrong, and the unique index on `number` then reports it.
 */
export const INVOICE_NUMBER_ATTEMPTS = 5

/**
 * The numbers this process generated for the millisecond in `issuedAt`. Invoices created at the
 * same moment by one server each look for a stored invoice with their number before any of them
 * is written, so that lookup cannot keep them apart; this memory can. It holds one millisecond's
 * worth of numbers and is emptied when the clock moves on.
 */
const issued = new Set<string>()
let issuedAt = 0

/** `INV-`, the time in milliseconds and three random digits, for example `INV-1797001548698-790`. */
const draw = (timestamp: number): string =>
  `INV-${timestamp}-${Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, '0')}`

/**
 * Generates an invoice number that this process has not handed out before.
 *
 * The number used to be `INV-` and the millisecond alone, so two invoices created within one
 * millisecond got the same number and the second failed on the unique index. Another server can
 * still generate the same number in the same millisecond (one chance in a thousand per pair);
 * `isInvoiceNumberTaken` and the unique index on the field deal with that.
 */
export const generateInvoiceNumber = (): string => {
  const timestamp = Date.now()
  if (timestamp !== issuedAt) {
    issued.clear()
    issuedAt = timestamp
  }

  let number = draw(timestamp)
  // A millisecond has a thousand numbers. When a burst has used a large part of them, drawing
  // at random stops being quick, so after twenty tries the digits are walked in order. When all
  // thousand are used the last one is returned again and the unique index refuses it.
  for (let attempt = 0; issued.has(number) && attempt < 1020; attempt += 1) {
    number =
      attempt < 20 ? draw(timestamp) : `INV-${timestamp}-${(attempt - 20).toString().padStart(3, '0')}`
  }

  issued.add(number)
  return number
}

/**
 * Tells whether a stored invoice already has this number. It reads inside the request's
 * transaction when there is one, so it sees what that transaction wrote, and it cannot see an
 * invoice that another transaction has not committed yet.
 */
export const isInvoiceNumberTaken = async (
  req: PayloadRequest,
  invoicesSlug: string,
  number: string,
): Promise<boolean> => {
  const { docs } = await req.payload.find({
    collection: invoicesSlug as never,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    where: { number: { equals: number } },
  })

  return docs.length > 0
}
