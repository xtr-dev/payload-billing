// Runs with the build installed, on the database the old version filled: `beforeSteps`
// after the schema was upgraded, the default export after the upgrade steps ran. Both run a
// second time at the end of the test (`run` is 2 then), when nothing may be left to do.
import assert from 'node:assert/strict'

import { getUpgradeStatus, linkRecordedPayments, repairUnreadableInvoiceFigures, trimInvoiceNumbers } from '@xtr-dev/payload-billing'

import { allInvoices, base, figures, isLegacy, items, LEGACY, PADDED_NUMBER, PADDED_OTHERWISE, PADDED_SERIES_NUMBER, unreadableFigures } from './shared.mjs'

/**
 * The status of the plugin's upgrade steps, with the three steps that have work on a
 * database of 0.16 picked out.
 */
const upgradeStatus = async (payload) => {
  const status = await getUpgradeStatus(payload)
  const step = (id) => status.steps.find((candidate) => candidate.id === id)
  return {
    figures: step('repair-unreadable-invoice-figures'),
    links: step('link-recorded-payments'),
    numbers: step('trim-invoice-numbers'),
    status,
  }
}

/**
 * An update as a caller of the API makes it: a signed-in user, with access control. The
 * lock on issued invoices applies to such callers only.
 */
const asUser = async (payload, id, data) => {
  const user = (await payload.find({ collection: 'users', limit: 1 })).docs[0]
  return payload.update({ id, collection: 'invoices', data, overrideAccess: false, user: { ...user, collection: 'users' } })
}
const refused = async (payload, id, data, field) => {
  await assert.rejects(asUser(payload, id, data), (error) => {
    assert.equal(error.status, 400)
    assert.match(error.message, new RegExp(`^${field} cannot be changed`))
    return true
  })
}

/** The invoices of the old version read back with the build, and the collections in use. */
const verify = async ({ from, payload, state }) => {
  const { seeded } = state
  const legacy = isLegacy(from)
  const invoices = await allInvoices(payload)
  assert.deepEqual(invoices.map(figures), seeded, 'the stored figures of the existing invoices changed')
  for (const invoice of invoices) {
    assert.equal(invoice.items.length, 2, `invoice ${invoice.number} lost lines`)
    if (legacy) {
      // The columns 0.17 added, on rows from before they existed.
      assert.equal(invoice.pricesIncludeTax, false)
      assert.equal(invoice.taxOverridden, false)
      assert.deepEqual(invoice.taxBreakdown, [])
      assert.equal(invoice.issuedAt ?? null, null)
    }
  }
  assert.ok(invoices[2].payment, 'the paid invoice lost its payment')

  // Saving an existing invoice keeps its amounts.
  const saved = await payload.update({ id: invoices[1].id, collection: 'invoices', data: { notes: 'saved after the upgrade' } })
  assert.deepEqual(figures(saved), seeded[1])

  // New invoices draw from the series. On a database of 0.16 they step over the four
  // numbers that were there, the two stored with white space behind them included. This
  // runs before the upgrade step has trimmed those numbers.
  const year = new Date().getFullYear()
  const numbers = []
  for (let count = 0; count < 3; count += 1) {
    numbers.push((await payload.create({ collection: 'invoices', data: { ...base, items } })).number)
  }
  if (legacy) {
    assert.deepEqual(numbers, year === 2026 ? ['INV-2026-0002', 'INV-2026-0006', 'INV-2026-0007'] : [1, 2, 3].map((n) => `INV-${year}-000${n}`))
  } else {
    const taken = new Set(seeded.map((invoice) => invoice.number))
    assert.equal(new Set(numbers).size, 3)
    assert.ok(numbers.every((number) => !taken.has(number)), `a new invoice got the number of an existing one: ${numbers.join(', ')}`)
  }

  // The tax columns take values: a line with a rate gets its tax and a breakdown row.
  const rated = await payload.create({
    collection: 'invoices',
    data: { ...base, items: [{ description: 'Taxed', quantity: 1, taxRate: 21, unitAmount: 10000 }] },
  })
  assert.equal(rated.taxAmount, 2100)
  assert.equal(rated.amount, 12100)
  assert.equal(rated.taxBreakdown.length, 1)

  const payment = (await payload.find({ collection: 'payments', limit: 1, sort: 'createdAt' })).docs[0]
  const refund = await payload.create({
    collection: 'refunds',
    data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: 're_new_1', status: 'succeeded' },
  })
  const oldRefund = (await payload.find({ collection: 'refunds', where: { providerId: { equals: 're_old_1' } } })).docs[0]
  assert.equal(oldRefund.amount, 1000)
  const old = await payload.findByID({ id: payment.id, collection: 'payments', depth: 0, showHiddenFields: true })
  if (legacy) {
    // A refund of an invoice from before the upgrade gets its share of that invoice's one tax
    // figure. The refund of 1000 from before the upgrade has no split and counts as if it took
    // its share at the time (174 of the 1176 tax in 6776), so this second 1000 gets its share of
    // what is left: 1000 of 5776 with 1002 tax is 173. The old refund itself is not rewritten.
    assert.equal(refund.taxAmount, 173)
    assert.equal(oldRefund.taxAmount ?? null, null)
    // A payment from before the upgrade has no link counter: the column the migration added
    // is empty for it. The plugin reads that as 0.
    assert.equal(old.linkCounter ?? null, null, 'a payment of 0.16 has a link counter')
  } else {
    assert.equal(typeof refund.taxAmount, 'number')
  }

  // The invoice takes the payment off and records it again, which the plugin's statements
  // decide by the link counter and add to.
  assert.equal(old.invoice, invoices[2].id)
  await payload.update({ id: invoices[2].id, collection: 'invoices', data: { payment: null } })
  await payload.update({ id: invoices[2].id, collection: 'invoices', data: { payment: payment.id } })
  const relinked = await payload.findByID({ id: payment.id, collection: 'payments', depth: 0, showHiddenFields: true })
  assert.ok(relinked.linkCounter >= 1, 'linking a payment of the old version did not count')
  assert.equal(relinked.invoice, invoices[2].id)
  assert.equal((await payload.findByID({ id: invoices[2].id, collection: 'invoices', depth: 0 })).payment, payment.id)
  console.log(`Verified ${invoices.length} existing invoices, ${numbers.length + 1} new ones and a refund`)
}

/**
 * Issued invoices of 0.16 with an empty or unreadable figure, with `invoices.lockTotals`
 * on: the empty figure counts as the 0 it was calculated with, so a save that leaves the
 * figures alone goes through, before the repair step has run as well as after it. A real
 * change is refused.
 */
const lockedInvoices = async ({ startPayload, state }) => {
  const payload = await startPayload('lock-totals')
  const { seeded } = state
  const invoices = (await allInvoices(payload)).slice(0, seeded.length)
  const markPaid = async (index) => {
    const { id } = invoices[index]
    await refused(payload, id, { taxAmount: 210 }, 'taxAmount')
    await refused(payload, id, { items: [{ description: 'A', quantity: 3, unitAmount: 1500 }] }, 'items')
    const noted = await asUser(payload, id, { notes: 'Reminder sent' })
    assert.deepEqual([noted.notes, noted.status, noted.amount], ['Reminder sent', 'open', seeded[index].amount])
    const paid = await asUser(payload, id, { status: 'paid' })
    assert.deepEqual([paid.status, paid.amount, paid.subtotal, paid.taxAmount], ['paid', seeded[index].amount, seeded[index].subtotal, 0])
    await refused(payload, id, { taxAmount: 210 }, 'taxAmount')
  }
  // The whole invoice sent back as REST shows it, where "not a number" reads as an empty
  // field: what the edit form of the admin panel does on Save.
  const saveWhole = async (index) => {
    const { createdAt, id, updatedAt, ...shown } = JSON.parse(JSON.stringify(invoices[index]))
    const saved = await asUser(payload, id, { ...shown, notes: 'Saved from the form' })
    assert.deepEqual([saved.notes, saved.amount], ['Saved from the form', seeded[index].amount])
    await refused(payload, id, { discountAmount: 100 }, 'discountAmount')
  }
  return { invoices, markPaid, payload, saveWhole, seeded }
}

/**
 * How many invoices the repair step has left once `lockedBeforeRepair` saved two of them:
 * each save stores 0 in place of an empty or unreadable figure. Three on every database:
 * on MongoDB the second of the two had nothing to repair to begin with.
 */
const unreadableAfterTheSaves = (seeded) =>
  unreadableFigures(seeded) - unreadableFigures([seeded[LEGACY.emptyTaxA], seeded[LEGACY.discountUnreadable]])

const lockedBeforeRepair = async (context) => {
  const { invoices, markPaid, payload, saveWhole, seeded } = await lockedInvoices(context)
  // The draft, the two invoices this step leaves alone, and the two it is about to save.
  assert.equal(await repairUnreadableInvoiceFigures.check(payload), unreadableFigures(seeded))
  await markPaid(LEGACY.emptyTaxA)
  await saveWhole(LEGACY.discountUnreadable)
  assert.equal(await repairUnreadableInvoiceFigures.check(payload), unreadableAfterTheSaves(seeded))
  // The invoice whose number has a space behind it can be saved by a user as it is, and
  // keeps that number until the trimming step has run.
  assert.equal(await trimInvoiceNumbers.check(payload), 3)
  // The invoice that was marked paid by hand records a payment that does not point back.
  assert.equal(await linkRecordedPayments.check(payload), 1)
  const noted = await asUser(payload, invoices[LEGACY.paddedNumber].id, { notes: 'Saved with its old number' })
  assert.deepEqual([noted.notes, noted.number], ['Saved with its old number', PADDED_NUMBER])
  console.log('Saved issued invoices of 0.16 with lockTotals on, before the repair')
}

const lockedAfterRepair = async (context) => {
  const { invoices, markPaid, payload, seeded } = await lockedInvoices(context)
  assert.equal(await repairUnreadableInvoiceFigures.check(payload), 0, 'the repair step left invoices behind')
  assert.deepEqual(
    [5, LEGACY.emptyTaxB, LEGACY.taxUnreadable].map((index) => [invoices[index].taxAmount, invoices[index].amount]),
    [5, LEGACY.emptyTaxB, LEGACY.taxUnreadable].map((index) => [0, seeded[index].amount]),
    'the repair step did not store 0, or moved a total',
  )
  // An empty discount is not a leftover: this version stores it too, and it means none.
  assert.equal(invoices[LEGACY.emptyTaxB].discountAmount, null)
  await markPaid(LEGACY.emptyTaxB)
  await markPaid(LEGACY.taxUnreadable)
  assert.equal(await trimInvoiceNumbers.check(payload), 0, 'the trimming step left a number with white space behind')
  assert.equal(invoices[LEGACY.paddedNumber].number, PADDED_NUMBER.trim())
  assert.equal(invoices[LEGACY.paddedSeriesNumber].number, PADDED_SERIES_NUMBER.trim())
  assert.equal(invoices[LEGACY.paddedOtherwise].number, PADDED_OTHERWISE.trim())
  assert.equal(await linkRecordedPayments.check(payload), 0, 'the linking step left a recorded payment that does not point back')
  const byHand = await payload.findByID({ id: invoices[LEGACY.paidByHand].id, collection: 'invoices', depth: 0 })
  const itsPayment = await payload.findByID({ id: byHand.payment, collection: 'payments', depth: 0 })
  assert.deepEqual([byHand.status, itsPayment.invoice], ['paid', byHand.id], 'the payment of the invoice paid by hand does not point at it')
  const numbers = (await payload.find({ collection: 'invoices', limit: 100 })).docs.map((invoice) => invoice.number)
  assert.equal(new Set(numbers).size, numbers.length, 'two invoices share a number after the upgrade steps')
  assert.equal(invoices[LEGACY.paddedNumber].notes, 'Saved with its old number')
  console.log('Saved issued invoices of 0.16 with lockTotals on, after the repair')
}

/** The status of the steps before they ran: pending, with the counts given, and no record of a run. */
const statusPending = async (payload, expectedPending) => {
  const { figures: repair, links, numbers, status } = await upgradeStatus(payload)
  assert.equal(status.recordStore.available, true, status.recordStore.message)
  assert.deepEqual([repair.pending, numbers.pending, links.pending], expectedPending)
  assert.deepEqual([repair.state, numbers.state, links.state], ['pending', 'pending', 'pending'])
  assert.deepEqual([repair.lastRun, numbers.lastRun, links.lastRun], [null, null, null])
  console.log(`The status reports ${status.pendingSteps.length} pending upgrade steps`)
}

/**
 * A host that installed the build without running the migration for the new table: the
 * plugin has to start, report the steps from the data and serve requests. Renaming the
 * table away and back puts the migrated database in that state.
 */
const withoutRecordTable = async ({ payload, startPayload, state }) => {
  const rename = (from, to) => payload.db.execute({ drizzle: payload.db.drizzle, raw: `ALTER TABLE "${from}" RENAME TO "${to}"` })
  await rename('billing_upgrade_steps', 'billing_upgrade_steps_hidden')
  try {
    // That Payload starts is the first thing to show.
    const started = await startPayload()
    const { figures: repair, links, numbers, status } = await upgradeStatus(started)
    assert.equal(status.recordStore.available, false)
    assert.match(status.recordStore.message, /payload migrate:create/)
    assert.deepEqual([repair.pending, numbers.pending, links.pending], [unreadableAfterTheSaves(state.seeded), 3, 1])
    assert.deepEqual([repair.lastRun, numbers.lastRun, links.lastRun], [null, null, null])
    assert.deepEqual(status.pendingSteps, ['repair-unreadable-invoice-figures', 'trim-invoice-numbers', 'link-recorded-payments'])
    assert.ok((await allInvoices(started)).length >= 14, 'invoices cannot be read while the table of the record is missing')
    const made = await started.create({ collection: 'invoices', data: { ...base, items } })
    await started.delete({ id: made.id, collection: 'invoices' })
  } finally {
    await rename('billing_upgrade_steps_hidden', 'billing_upgrade_steps')
  }
  console.log('Started, read the status and served the invoices without the table of the upgrade steps')
}

export const beforeSteps = async (context) => {
  const { from, mode, payload, run, state } = context
  if (run !== 1) {
    return
  }
  await verify(context)
  state.verified = true
  if (!isLegacy(from)) {
    return
  }
  if (from.scenario === 'named-steps') {
    await lockedBeforeRepair(context)
    await statusPending(payload, [unreadableAfterTheSaves(state.seeded), 3, 1])
    if (mode === 'migrations') {
      await withoutRecordTable(context)
    }
  } else {
    await statusPending(payload, [unreadableFigures(state.seeded), 3, 1])
  }
}

export default async (context) => {
  const { build, from, migration, mode, payload, run, steps } = context
  const { figures: repair, links, numbers, status } = await upgradeStatus(payload)
  assert.equal(status.recordStore.available, true, status.recordStore.message)
  assert.equal(status.version, build.version, 'the build does not know its own version')
  assert.deepEqual(status.pendingSteps, [], 'a step is still pending after the documented steps')
  assert.deepEqual(status.steps.map((step) => [step.id, step.pending, step.running]), [
    ['remove-stored-payment-refunds', 0, false],
    ['repair-unreadable-invoice-figures', 0, false],
    ['trim-invoice-numbers', 0, false],
    ['link-recorded-payments', 0, false],
  ])
  if (run !== 1) {
    assert.ok((await allInvoices(payload)).length >= context.state.seeded.length)
    return
  }

  if (mode === 'migrations' && migration) {
    // The record of the upgrade steps is a collection since 0.18, so its table has to be
    // part of what `payload migrate:create` wrote when coming from an older version.
    if (isLegacy(from)) {
      assert.match(migration.up, /CREATE TABLE.*billing_upgrade_steps/, "the upgrade migration does not create the table of the upgrade steps' record")
    }
    // The fields of saved payment methods are new after 0.18.1.
    assert.match(migration.up, /recurring_mandate_id/, 'the upgrade migration does not add the columns of payments.recurring')
  }
  if (!isLegacy(from)) {
    // `beforeSteps` is not called when the steps ran in the same `payload migrate` as the
    // schema migration. The steps have no work on a database of this version, so the
    // invoices are as the old version stored them and can be compared here.
    if (!context.state.verified) {
      await verify(context)
    }
    return
  }

  // Each step has the record of its run: the version of the build, what it changed and
  // where the run came from.
  const namedSteps = from.scenario === 'named-steps'
  // Named steps are called as functions. The one call says where it came from.
  const by = namedSteps ? 'function' : mode === 'migrations' ? 'migration' : 'script'
  // With the named steps, `beforeSteps` saved two of the invoices with an empty or
  // unreadable figure first, which stored 0 there.
  const { seeded } = context.state
  const counts = [namedSteps ? unreadableAfterTheSaves(seeded) : unreadableFigures(seeded), 3, 1]
  assert.deepEqual(
    [repair, numbers, links].map((step) => [step.state, step.lastRun?.by, step.lastRun?.version, step.lastRun?.count, step.runs]),
    counts.map((count) => ['done', by, build.version, count, 1]),
  )
  if (mode === 'migrations') {
    const expected = namedSteps
      ? [`Repaired ${counts[0]} invoice(s)`, 'Trimmed the number of 3 invoice(s)', 'Linked 1 payment(s)']
      : [
          'Upgrade step remove-stored-payment-refunds changed 0 document(s)',
          `Upgrade step repair-unreadable-invoice-figures changed ${counts[0]} document(s)`,
          'Upgrade step trim-invoice-numbers changed 3 document(s)',
          'Upgrade step link-recorded-payments changed 1 document(s)',
        ]
    for (const line of expected) {
      assert.ok(steps.output.includes(line), `payload migrate did not report: ${line}`)
    }
  }
  if (namedSteps) {
    await lockedAfterRepair(context)
  }
  console.log(`The status reports no pending upgrade step, and three runs recorded as "${by}" by version ${build.version}`)
}
