// Runs with the old version installed: stores invoices, payments and a refund with it and
// records the figures it stored, which the assertions compare after the upgrade.
import assert from 'node:assert/strict'

import { allInvoices, base, figures, isLegacy, items, LEGACY, PADDED_NUMBER, PADDED_OTHERWISE, PADDED_SERIES_NUMBER } from './shared.mjs'

export default async ({ adapter, from, payload, state }) => {
  const legacy = isLegacy(from)
  // "Not a number" can only be in a database of 0.16 on SQLite and Postgres: on MongoDB
  // Mongoose refuses to store it. There the two invoices get figures 0.16 did store, so
  // that the invoices after them keep their places.
  const storesNaN = adapter !== 'mongodb'
  await payload.create({ collection: 'invoices', data: { ...base, items } })
  await payload.create({ collection: 'invoices', data: { ...base, discountAmount: 560, items, status: 'open', taxAmount: 1058 } })
  const paid = await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open', taxAmount: 1176 } })
  const payment = await payload.create({
    collection: 'payments',
    data: { amount: paid.amount, currency: 'EUR', invoice: paid.id, provider: 'test', status: 'succeeded' },
  })
  await payload.update({ id: paid.id, collection: 'invoices', data: { payment: payment.id, status: 'paid' } })
  await payload.create({
    collection: 'refunds',
    data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: 're_old_1', status: 'succeeded' },
  })
  await payload.create({ collection: 'users', data: { email: 'staff@example.com', password: 'upgrade-check-password' } })

  if (legacy) {
    // Numbers in the format the new series uses: the counter has to step over them.
    await payload.create({ collection: 'invoices', data: { ...base, items, number: 'INV-2026-0001' } })
    await payload.create({ collection: 'invoices', data: { ...base, items, number: 'INV-2026-0003' } })
    await payload.create({ collection: 'invoices', data: { ...base, items, taxAmount: null } })
    // Issued invoices with the figures 0.16 stored and later versions never do: an empty tax
    // (sent as `null`), and "not a number" (a calculation of the host that went wrong).
    await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open', taxAmount: null } })
    await payload.create({ collection: 'invoices', data: { ...base, discountAmount: null, items, status: 'open', taxAmount: null } })
    await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open', taxAmount: storesNaN ? Number.NaN : null } })
    await payload.create({ collection: 'invoices', data: { ...base, ...(storesNaN ? { discountAmount: Number.NaN } : {}), items, status: 'open', taxAmount: 100 } })
    await payload.create({ collection: 'invoices', data: { ...base, items, number: PADDED_NUMBER } })
    await payload.create({ collection: 'invoices', data: { ...base, items, number: PADDED_SERIES_NUMBER } })
    await payload.create({ collection: 'invoices', data: { ...base, items, number: PADDED_OTHERWISE } })
    // An invoice marked paid by hand with a payment that was collected without an invoice.
    // 0.16 did not write the invoice into the payment on such an update.
    const byHand = await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open' } })
    const loose = await payload.create({
      collection: 'payments',
      data: { amount: byHand.amount, currency: 'EUR', provider: 'test', status: 'succeeded' },
    })
    await payload.update({ id: byHand.id, collection: 'invoices', data: { payment: loose.id, status: 'paid' } })
    assert.equal((await payload.findByID({ id: loose.id, collection: 'payments', depth: 0 })).invoice ?? null, null, '0.16 linked the payment back')
  }

  const seeded = (await allInvoices(payload)).map(figures)
  if (legacy) {
    assert.equal(seeded.length, 14)
    assert.equal(seeded[LEGACY.paddedNumber].number, PADDED_NUMBER, '0.16 did not store the number with its space')
    assert.equal(seeded[LEGACY.paddedSeriesNumber].number, PADDED_SERIES_NUMBER, '0.16 did not store the series number with its space')
    assert.equal(seeded[LEGACY.paddedOtherwise].number, PADDED_OTHERWISE, '0.16 did not store the series number with its no-break space')
    assert.deepEqual(
      [LEGACY.emptyTaxA, LEGACY.emptyTaxB, LEGACY.taxUnreadable, LEGACY.discountUnreadable].map((index) => [seeded[index].taxAmount, seeded[index].discountAmount]),
      storesNaN ? [[null, 0], [null, null], ['NaN', 0], [100, 'NaN']] : [[null, 0], [null, null], [null, 0], [100, 0]],
      '0.16 did not store the empty and unreadable figures this test is about',
    )
  } else {
    assert.equal(seeded.length, 3)
  }
  state.seeded = seeded
  console.log(`Seeded ${seeded.length} invoices, payments and a refund with ${from.version}`)
}
