#!/bin/sh

# Runs the upgrade that UPGRADING.md documents, for real: a database whose schema and data
# were made by the published 0.16.0 is migrated with this build using `payload migrate:create`
# and `payload migrate`, the invoices are read back, and the repair migration that UPGRADING.md
# prints is created and run with the same commands. A second copy of the 0.16.0 database is
# upgraded with the other migration file UPGRADING.md prints, the one that runs every upgrade
# step with one call. After each, the status of the upgrade steps must report nothing pending.
#
# On SQLite by default. With DATABASE_ADAPTER=postgres and DATABASE_URI set to a Postgres
# server it runs on that server, in three databases of its own that it drops when it is done.
#
# SQLite is where a schema change can fail while the same change passes on Postgres: SQLite
# cannot alter a column, so Drizzle rebuilds the whole table when an existing column's
# definition changes (its default, say), and the generated copy statement selects the columns
# of the new table from the old one. A release that both changes an existing column and adds
# columns to the same table therefore cannot be migrated with the documented commands. The
# tests in dev/ never see this: they start on an empty database.
#
# What the tests in dev/ cannot show either is code that runs inside `payload migrate`. The
# command starts Payload without running `onInit`, so anything a migration file calls must
# work before the plugin has registered itself, and a migration that fails stays pending and
# stops every later `payload migrate` of the project.
#
# Needs the registry (it downloads 0.16.0) and a built dist/ (`pnpm test:upgrade` builds first).

set -eu

previous_version="0.16.0"
repository_directory="$(pwd)"
host_directory="$(mktemp -d -t payload-billing-upgrade-XXXXXX)"
database_adapter="${DATABASE_ADAPTER:-sqlite}"
# Tells the databases of this run apart from those of another run on the same Postgres server.
export DATABASE_PREFIX="billing_upgrade_$$"
cleanup() {
  if [ "$database_adapter" = postgres ] && [ -f "$host_directory/databases.mjs" ]; then
    (cd "$host_directory" && node databases.mjs drop upgrade development onecall) || true
  fi
  rm -rf "$host_directory"
}
trap cleanup EXIT

# Both builds of the plugin are unpacked next to the host's node_modules, the published one
# from the registry and this one from `pnpm pack`, so what is tested is what a host installs.
mkdir -p "$host_directory/previous" "$host_directory/current" "$host_directory/download"
(cd "$host_directory/download" && npm pack --silent "@xtr-dev/payload-billing@$previous_version" > /dev/null)
tar -xzf "$host_directory"/download/*.tgz -C "$host_directory/previous" --strip-components=1
current_tarball="$(pnpm pack --pack-destination "$host_directory/download" | tail -n 1)"
tar -xzf "$current_tarball" -C "$host_directory/current" --strip-components=1

# The host borrows the repository's installed packages: Payload, the database adapters and the
# plugin's one dependency. Both plugin builds resolve them from here, so there is one copy of
# Payload in the process, as in a real host. Each package is linked on its own, because the
# host needs one more next to them: this build under its package name, which is how the
# migration file of UPGRADING.md imports it.
mkdir -p "$host_directory/node_modules/@xtr-dev"
for entry in "$repository_directory"/node_modules/* "$repository_directory"/node_modules/.[!.]*; do
  case "$(basename "$entry")" in
    @xtr-dev) ln -s "$entry"/* "$host_directory/node_modules/@xtr-dev/" ;;
    *) ln -s "$entry" "$host_directory/node_modules/" ;;
  esac
done
ln -s "$host_directory/current" "$host_directory/node_modules/@xtr-dev/payload-billing"

cd "$host_directory"
printf '%s' '{ "name": "payload-billing-upgrade-host", "private": true, "type": "module" }' > package.json

# PLUGIN chooses the plugin build and DATABASE_NAME the database: a SQLite file of that name,
# or a Postgres database on the server of DATABASE_URI. PUSH=1 leaves schema push on, which is
# how Payload runs in development; without it the schema only changes through migrations, as
# in production. LOCK_TOTALS sets this build's `invoices.lockTotals` option. MIGRATIONS names
# the migrations directory, for the database that is upgraded with other migration files.
cat > payload.config.js <<'CONFIG'
import path from 'node:path'
import { buildConfig } from 'payload'

const { billingPlugin, testProvider } = await import(path.resolve(process.env.PLUGIN, 'dist/index.js'))

/** The Postgres connection string of one of this run's databases on the server of DATABASE_URI. */
export const postgresUrl = (name) => {
  const url = new URL(process.env.DATABASE_URI)
  url.pathname = `/${process.env.DATABASE_PREFIX}_${name}`
  return url.toString()
}

const options = { migrationDir: path.resolve(process.env.MIGRATIONS ?? 'migrations'), push: process.env.PUSH === '1' }
const db =
  process.env.DATABASE_ADAPTER === 'postgres'
    ? (await import('@payloadcms/db-postgres')).postgresAdapter({ ...options, pool: { connectionString: postgresUrl(process.env.DATABASE_NAME) } })
    : (await import('@payloadcms/db-sqlite')).sqliteAdapter({ ...options, client: { url: `file:${path.resolve(`${process.env.DATABASE_NAME}.db`)}` } })

export default buildConfig({
  admin: { user: 'users' },
  collections: [{ slug: 'users', auth: true, fields: [] }],
  db,
  graphQL: { disable: true },
  plugins: [
    billingPlugin({
      // The host lets its users update invoices through the API, which this build refuses
      // until the host says so and the previous version allowed by default. The steps below
      // save invoices as a signed-in user. Written as a function of its own, because the
      // previous version, which loads this file too, does not export `isAdminCollectionUser`.
      collections: { invoices: { access: { update: ({ req }) => req.user?.collection === 'users' } } },
      ...(process.env.LOCK_TOTALS ? { invoices: { lockTotals: process.env.LOCK_TOTALS } } : {}),
      providers: [testProvider({ allowInProduction: true, enabled: true })],
    }),
  ],
  secret: 'upgrade-check-secret-0123456789',
  telemetry: false,
  typescript: { autoGenerate: false },
})
CONFIG

# Creates and drops this run's Postgres databases. SQLite needs none of it: a database is a
# file there.
cat > databases.mjs <<'DATABASES'
import { sql } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'

const [action, ...names] = process.argv.slice(2)
const database = (name) => `"${process.env.DATABASE_PREFIX}_${name}"`
const server = drizzle({ connection: process.env.DATABASE_URI })
if (action === 'create') {
  await server.execute(sql.raw(`CREATE DATABASE ${database(names[0])}`))
} else {
  for (const name of names) {
    await server.execute(sql.raw(`DROP DATABASE IF EXISTS ${database(name)} WITH (FORCE)`))
  }
}
await server.$client.end()
DATABASES

# `seed` writes invoices, a payment and a refund with the previous version and records what it
# stored. `verify` reads them back with this build and compares, then uses the collections.
# `locked-before-repair` and `locked-after-repair` save invoices the previous version stored
# with an empty or unreadable figure, as a signed-in user, with `invoices.lockTotals` on.
# `status-pending` and `status-done` read the status of the upgrade steps before and after
# they ran; `hide-record-table`, `without-record-table` and `show-record-table` are about a
# database that does not have the table of the upgrade steps' record yet.
cat > steps.mjs <<'STEPS'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { getPayload } from 'payload'

import config from './payload.config.js'

const payload = await getPayload({ config })
const base = {
  billingAddress: { city: 'Example City', country: 'NL', line1: '1 Example Street', postalCode: '1234AB' },
  currency: 'EUR',
  customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
}
const items = [
  { description: 'A', quantity: 2, unitAmount: 1500 },
  { description: 'B', quantity: 1, unitAmount: 2600 },
]
// "Not a number" is written as text: JSON has no NaN, and it must not look like an empty field.
const figure = (value) => (Number.isNaN(value) ? 'NaN' : value)
// The figures an upgrade must not change.
const figures = ({ amount, discountAmount, number, status, subtotal, taxAmount }) => ({
  amount, discountAmount: figure(discountAmount), number, status, subtotal, taxAmount: figure(taxAmount),
})
const allInvoices = async () => (await payload.find({ collection: 'invoices', limit: 100, sort: 'createdAt' })).docs
// The invoices `seed` stores after the first six, by what the previous version left in them.
const LEGACY = {
  discountUnreadable: 9, emptyTaxA: 6, emptyTaxB: 7, paddedNumber: 10, paddedOtherwise: 12, paddedSeriesNumber: 11, paidByHand: 13, taxUnreadable: 8,
}
// A number with a space behind it, outside of the series: the previous version stored it as sent.
const PADDED_NUMBER = 'LEGACY-7 '
// The same in the format of the new series: the counter has to step over it although the
// database holds it as another value than the number the series would hand out.
const PADDED_SERIES_NUMBER = 'INV-2026-0004 '
// A series number with a no-break space behind it, as a paste from a web page or a spreadsheet
// leaves it. It is white space to `trim()`, and so to the counter and the trimming step.
const PADDED_OTHERWISE = 'INV-2026-0005\u00a0'
// What `seed` stored, per database: the generated numbers differ between two seeded databases.
const SEEDED_FILE = `seeded-${process.env.DATABASE_NAME}.json`

/**
 * An update as a caller of the API makes it: a signed-in user, with access control. The
 * lock on issued invoices applies to such callers only.
 */
const asUser = async (id, data) => {
  const user = (await payload.find({ collection: 'users', limit: 1 })).docs[0]
  return payload.update({ id, collection: 'invoices', data, overrideAccess: false, user: { ...user, collection: 'users' } })
}
const refused = async (id, data, field) => {
  await assert.rejects(asUser(id, data), (error) => {
    assert.equal(error.status, 400)
    assert.match(error.message, new RegExp(`^${field} cannot be changed`))
    return true
  })
}

/**
 * The status of the plugin's upgrade steps, as this build reports it, with the three steps
 * that have work on a database of the previous version picked out.
 */
const upgradeStatus = async () => {
  const { getUpgradeStatus } = await import(path.resolve(process.env.PLUGIN, 'dist/index.js'))
  const status = await getUpgradeStatus(payload)
  const step = (id) => status.steps.find((candidate) => candidate.id === id)
  return {
    figures: step('repair-unreadable-invoice-figures'),
    links: step('link-recorded-payments'),
    numbers: step('trim-invoice-numbers'),
    status,
  }
}
const rawSql = (raw) => payload.db.execute({ drizzle: payload.db.drizzle, raw })

if (process.argv[2] === 'hide-record-table' || process.argv[2] === 'show-record-table') {
  // A host that installed this build and has not migrated yet has every table but the new
  // one. Renaming the table away and back puts the migrated database in that state without
  // a second set of migration files.
  const [from, to] = process.argv[2] === 'hide-record-table' ? ['billing_upgrade_steps', 'billing_upgrade_steps_hidden'] : ['billing_upgrade_steps_hidden', 'billing_upgrade_steps']
  await rawSql(`ALTER TABLE "${from}" RENAME TO "${to}"`)
  console.log(`Renamed the table ${from} to ${to}`)
} else if (process.argv[2] === 'without-record-table') {
  // Payload has started, which is the first thing to show. The status still comes from the
  // data, says that the record is missing, and the collections serve requests.
  const { figures, links, numbers, status } = await upgradeStatus()
  assert.equal(status.recordStore.available, false)
  assert.match(status.recordStore.message, /payload migrate:create/)
  assert.deepEqual([figures.pending, numbers.pending, links.pending], [3, 3, 1])
  assert.deepEqual([figures.lastRun, numbers.lastRun, links.lastRun], [null, null, null])
  assert.deepEqual(status.pendingSteps, ['repair-unreadable-invoice-figures', 'trim-invoice-numbers', 'link-recorded-payments'])
  assert.ok((await allInvoices()).length >= 14, 'invoices cannot be read while the table of the record is missing')
  const made = await payload.create({ collection: 'invoices', data: { ...base, items } })
  await payload.delete({ id: made.id, collection: 'invoices' })
  console.log('Started, read the status and served the invoices without the table of the upgrade steps')
} else if (process.argv[2] === 'status-pending') {
  const { figures, links, numbers, status } = await upgradeStatus()
  assert.equal(status.recordStore.available, true, status.recordStore.message)
  assert.deepEqual(JSON.parse(process.env.EXPECT_PENDING), [figures.pending, numbers.pending, links.pending])
  assert.deepEqual([figures.state, numbers.state, links.state], ['pending', 'pending', 'pending'])
  assert.deepEqual([figures.lastRun, numbers.lastRun, links.lastRun], [null, null, null])
  console.log(`The status reports ${status.pendingSteps.length} pending upgrade steps`)
} else if (process.argv[2] === 'status-done') {
  // After the documented steps: nothing is pending, and each step has the record of its run,
  // with the version of this build, what it changed and where the run came from.
  const { figures, links, numbers, status } = await upgradeStatus()
  const { version } = JSON.parse(await readFile(path.resolve(process.env.PLUGIN, 'package.json'), 'utf8'))
  assert.equal(status.recordStore.available, true, status.recordStore.message)
  assert.equal(status.version, version, 'the build does not know its own version')
  assert.deepEqual(status.pendingSteps, [], 'a step is still pending after the documented steps')
  assert.deepEqual(status.steps.map((step) => [step.id, step.pending, step.running]), [
    ['remove-stored-payment-refunds', 0, false],
    ['repair-unreadable-invoice-figures', 0, false],
    ['trim-invoice-numbers', 0, false],
    ['link-recorded-payments', 0, false],
  ])
  assert.deepEqual(
    [figures, numbers, links].map((step) => [step.state, step.lastRun?.by, step.lastRun?.version, step.lastRun?.count, step.runs]),
    JSON.parse(process.env.EXPECT_COUNTS).map((count) => ['done', process.env.EXPECT_BY, version, count, 1]),
  )
  console.log(`The status reports no pending upgrade step, and three runs recorded as "${process.env.EXPECT_BY}" by version ${version}`)
} else if (process.argv[2] === 'seed') {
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
  // Numbers in the format the new series uses: the counter has to step over them.
  await payload.create({ collection: 'invoices', data: { ...base, items, number: 'INV-2026-0001' } })
  await payload.create({ collection: 'invoices', data: { ...base, items, number: 'INV-2026-0003' } })
  await payload.create({ collection: 'invoices', data: { ...base, items, taxAmount: null } })
  // Issued invoices with the figures the previous version stored and this one never does: an
  // empty tax (sent as `null`), and "not a number" (a calculation of the host that went wrong).
  await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open', taxAmount: null } })
  await payload.create({ collection: 'invoices', data: { ...base, discountAmount: null, items, status: 'open', taxAmount: null } })
  await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open', taxAmount: Number.NaN } })
  await payload.create({ collection: 'invoices', data: { ...base, discountAmount: Number.NaN, items, status: 'open', taxAmount: 100 } })
  await payload.create({ collection: 'invoices', data: { ...base, items, number: PADDED_NUMBER } })
  await payload.create({ collection: 'invoices', data: { ...base, items, number: PADDED_SERIES_NUMBER } })
  await payload.create({ collection: 'invoices', data: { ...base, items, number: PADDED_OTHERWISE } })
  // An invoice marked paid by hand with a payment that was collected without an invoice. The
  // previous version did not write the invoice into the payment on such an update.
  const byHand = await payload.create({ collection: 'invoices', data: { ...base, items, status: 'open' } })
  const loose = await payload.create({
    collection: 'payments',
    data: { amount: byHand.amount, currency: 'EUR', provider: 'test', status: 'succeeded' },
  })
  await payload.update({ id: byHand.id, collection: 'invoices', data: { payment: loose.id, status: 'paid' } })
  assert.equal((await payload.findByID({ id: loose.id, collection: 'payments', depth: 0 })).invoice ?? null, null, 'the previous version linked the payment back')
  await payload.create({ collection: 'users', data: { email: 'staff@example.com', password: 'upgrade-check-password' } })
  const seeded = (await allInvoices()).map(figures)
  assert.equal(seeded.length, 14)
  assert.equal(seeded[LEGACY.paddedNumber].number, PADDED_NUMBER, 'the previous version did not store the number with its space')
  assert.equal(seeded[LEGACY.paddedSeriesNumber].number, PADDED_SERIES_NUMBER, 'the previous version did not store the series number with its space')
  assert.equal(seeded[LEGACY.paddedOtherwise].number, PADDED_OTHERWISE, 'the previous version did not store the series number with its no-break space')
  assert.deepEqual(
    [LEGACY.emptyTaxA, LEGACY.emptyTaxB, LEGACY.taxUnreadable, LEGACY.discountUnreadable].map((index) => [seeded[index].taxAmount, seeded[index].discountAmount]),
    [[null, 0], [null, null], ['NaN', 0], [100, 'NaN']],
    'the previous version did not store the empty and unreadable figures this check is about',
  )
  await writeFile(SEEDED_FILE, JSON.stringify(seeded))
  console.log(`Seeded ${seeded.length} invoices, a payment and a refund with ${process.env.PLUGIN}`)
} else if (process.argv[2] === 'verify') {
  const seeded = JSON.parse(await readFile(SEEDED_FILE, 'utf8'))
  const invoices = await allInvoices()
  assert.deepEqual(invoices.map(figures), seeded, 'the stored figures of the existing invoices changed')
  for (const invoice of invoices) {
    assert.equal(invoice.items.length, 2, `invoice ${invoice.number} lost lines`)
    assert.equal(invoice.pricesIncludeTax, false)
    assert.equal(invoice.taxOverridden, false)
    assert.deepEqual(invoice.taxBreakdown, [])
    assert.equal(invoice.issuedAt ?? null, null)
  }
  assert.ok(invoices[2].payment, 'the paid invoice lost its payment')

  // Saving an existing invoice keeps its amounts.
  const saved = await payload.update({ id: invoices[1].id, collection: 'invoices', data: { notes: 'saved after the upgrade' } })
  assert.deepEqual(figures(saved), seeded[1])

  // New invoices draw from the series and step over the four numbers that were there, the
  // two stored with white space behind them included. This runs before the repair migration has
  // trimmed that number, and on the development copy, where it never runs.
  const year = new Date().getFullYear()
  const numbers = []
  for (let count = 0; count < 3; count += 1) {
    numbers.push((await payload.create({ collection: 'invoices', data: { ...base, items } })).number)
  }
  const expected = year === 2026 ? ['INV-2026-0002', 'INV-2026-0006', 'INV-2026-0007'] : [1, 2, 3].map((n) => `INV-${year}-000${n}`)
  assert.deepEqual(numbers, expected)

  // The new columns take values: a line with a rate gets its tax and a breakdown row.
  const rated = await payload.create({
    collection: 'invoices',
    data: { ...base, items: [{ description: 'Taxed', quantity: 1, taxRate: 21, unitAmount: 10000 }] },
  })
  assert.equal(rated.taxAmount, 2100)
  assert.equal(rated.amount, 12100)
  assert.equal(rated.taxBreakdown.length, 1)

  // A refund of an invoice from before the upgrade gets its share of that invoice's one tax
  // figure. The refund of 1000 from before the upgrade has no split and counts as if it took
  // its share at the time (174 of the 1176 tax in 6776), so this second 1000 gets its share of
  // what is left: 1000 of 5776 with 1002 tax is 173. The old refund itself is not rewritten.
  const payment = (await payload.find({ collection: 'payments', limit: 1, sort: 'createdAt' })).docs[0]
  const refund = await payload.create({
    collection: 'refunds',
    data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: 're_new_1', status: 'succeeded' },
  })
  assert.equal(refund.taxAmount, 173)
  const oldRefund = (await payload.find({ collection: 'refunds', where: { providerId: { equals: 're_old_1' } } })).docs[0]
  assert.equal(oldRefund.amount, 1000)
  assert.equal(oldRefund.taxAmount ?? null, null)

  // A payment from before the upgrade has no link counter: the column the migration added is
  // empty for it. The plugin reads that as 0. Its invoice takes the payment off and records
  // it again, which the plugin's statements decide by that counter and add to.
  const old = await payload.findByID({ id: payment.id, collection: 'payments', depth: 0, showHiddenFields: true })
  assert.equal(old.linkCounter ?? null, null, 'a payment of the previous version has a link counter')
  assert.equal(old.invoice, invoices[2].id)
  await payload.update({ id: invoices[2].id, collection: 'invoices', data: { payment: null } })
  await payload.update({ id: invoices[2].id, collection: 'invoices', data: { payment: payment.id } })
  const relinked = await payload.findByID({ id: payment.id, collection: 'payments', depth: 0, showHiddenFields: true })
  assert.ok(relinked.linkCounter >= 1, 'linking a payment of the previous version did not count')
  assert.equal(relinked.invoice, invoices[2].id)
  assert.equal((await payload.findByID({ id: invoices[2].id, collection: 'invoices', depth: 0 })).payment, payment.id)
  console.log(`Verified ${invoices.length} existing invoices, ${numbers.length + 1} new ones and a refund with ${process.env.PLUGIN}`)
} else {
  // An issued invoice with an empty or unreadable figure, with the lock on: the empty figure
  // counts as the 0 it was calculated with, so a save that leaves the figures alone goes
  // through, before the repair step has run as well as after it. A real change is refused.
  assert.equal(process.env.LOCK_TOTALS, 'issued')
  const { linkRecordedPayments, repairUnreadableInvoiceFigures, trimInvoiceNumbers } = await import(path.resolve(process.env.PLUGIN, 'dist/index.js'))
  const seeded = JSON.parse(await readFile(SEEDED_FILE, 'utf8'))
  const invoices = await allInvoices()
  const markPaid = async (index) => {
    const { id } = invoices[index]
    await refused(id, { taxAmount: 210 }, 'taxAmount')
    await refused(id, { items: [{ description: 'A', quantity: 3, unitAmount: 1500 }] }, 'items')
    const noted = await asUser(id, { notes: 'Reminder sent' })
    assert.deepEqual([noted.notes, noted.status, noted.amount], ['Reminder sent', 'open', seeded[index].amount])
    const paid = await asUser(id, { status: 'paid' })
    assert.deepEqual([paid.status, paid.amount, paid.subtotal, paid.taxAmount], ['paid', seeded[index].amount, seeded[index].subtotal, 0])
    await refused(id, { taxAmount: 210 }, 'taxAmount')
  }
  // The whole invoice sent back as REST shows it, where "not a number" reads as an empty
  // field: what the edit form of the admin panel does on Save.
  const saveWhole = async (index) => {
    const { createdAt, id, updatedAt, ...shown } = JSON.parse(JSON.stringify(invoices[index]))
    const saved = await asUser(id, { ...shown, notes: 'Saved from the form' })
    assert.deepEqual([saved.notes, saved.amount], ['Saved from the form', seeded[index].amount])
    await refused(id, { discountAmount: 100 }, 'discountAmount')
  }

  if (process.argv[2] === 'locked-before-repair') {
    // The draft, the two invoices this step leaves alone, and the two it is about to save.
    assert.equal(await repairUnreadableInvoiceFigures.check(payload), 5)
    await markPaid(LEGACY.emptyTaxA)
    await saveWhole(LEGACY.discountUnreadable)
    // Each save stored 0 in place of the empty or unreadable figure.
    assert.equal(await repairUnreadableInvoiceFigures.check(payload), 3)
    // The invoice whose number has a space behind it can be saved by a user as it is, and
    // keeps that number until the trimming step has run.
    assert.equal(await trimInvoiceNumbers.check(payload), 3)
    // The invoice that was marked paid by hand records a payment that does not point back.
    assert.equal(await linkRecordedPayments.check(payload), 1)
    const noted = await asUser(invoices[LEGACY.paddedNumber].id, { notes: 'Saved with its old number' })
    assert.deepEqual([noted.notes, noted.number], ['Saved with its old number', PADDED_NUMBER])
  } else {
    assert.equal(await repairUnreadableInvoiceFigures.check(payload), 0, 'the repair migration left invoices behind')
    assert.deepEqual(
      [5, LEGACY.emptyTaxB, LEGACY.taxUnreadable].map((index) => [invoices[index].taxAmount, invoices[index].amount]),
      [5, LEGACY.emptyTaxB, LEGACY.taxUnreadable].map((index) => [0, seeded[index].amount]),
      'the repair migration did not store 0, or moved a total',
    )
    // An empty discount is not a leftover: this version stores it too, and it means none.
    assert.equal(invoices[LEGACY.emptyTaxB].discountAmount, null)
    await markPaid(LEGACY.emptyTaxB)
    await markPaid(LEGACY.taxUnreadable)
    assert.equal(await trimInvoiceNumbers.check(payload), 0, 'the repair migration left a number with white space behind')
    assert.equal(invoices[LEGACY.paddedNumber].number, PADDED_NUMBER.trim())
    assert.equal(invoices[LEGACY.paddedSeriesNumber].number, PADDED_SERIES_NUMBER.trim())
    assert.equal(invoices[LEGACY.paddedOtherwise].number, PADDED_OTHERWISE.trim())
    assert.equal(await linkRecordedPayments.check(payload), 0, 'the repair migration left a recorded payment that does not point back')
    const byHand = await payload.findByID({ id: invoices[LEGACY.paidByHand].id, collection: 'invoices', depth: 0 })
    const itsPayment = await payload.findByID({ id: byHand.payment, collection: 'payments', depth: 0 })
    assert.deepEqual([byHand.status, itsPayment.invoice], ['paid', byHand.id], 'the payment of the invoice paid by hand does not point at it')
    const numbers = (await payload.find({ collection: 'invoices', limit: 100 })).docs.map((invoice) => invoice.number)
    assert.equal(new Set(numbers).size, numbers.length, 'two invoices share a number after the repair migration')
    assert.equal(invoices[LEGACY.paddedNumber].notes, 'Saved with its old number')
  }
  console.log(`Saved issued invoices of the previous version with lockTotals on (${process.argv[2]})`)
}
await payload.db.destroy?.()
process.exit(0)
STEPS

export PAYLOAD_CONFIG_PATH="$host_directory/payload.config.js"
export PAYLOAD_BILLING_LOG_LEVEL=error
payload_cli() {
  # Standard input is closed off: `migrate:create` asks a question when it finds nothing to
  # do, and a check must never wait for an answer.
  NODE_ENV=production node node_modules/payload/bin.js "$@" < /dev/null
}

echo "== $previous_version: create the schema with migrations and store data ($database_adapter)"
export PLUGIN=previous DATABASE_NAME=upgrade
if [ "$database_adapter" = postgres ]; then
  node databases.mjs create upgrade
fi
payload_cli migrate:create initial
payload_cli migrate
NODE_ENV=production node steps.mjs seed
# A second database from before the upgrade, for the development mode check at the end. On
# SQLite it is a copy of the file. On Postgres it is made and seeded the same way again and
# not copied with `CREATE DATABASE ... TEMPLATE`: that statement fails while anything else is
# connected to the source database, which an extension's background worker always is (the
# TimescaleDB image, for one).
if [ "$database_adapter" = postgres ]; then
  node databases.mjs create development
  (
    export DATABASE_NAME=development
    payload_cli migrate
    NODE_ENV=production node steps.mjs seed
  )
else
  cp upgrade.db development.db
  cp seeded-upgrade.json seeded-development.json
fi
# A third one, for the upgrade with the migration file that runs every step with one call.
if [ "$database_adapter" = postgres ]; then
  node databases.mjs create onecall
  (
    export DATABASE_NAME=onecall
    payload_cli migrate
    NODE_ENV=production node steps.mjs seed
  )
else
  cp upgrade.db onecall.db
  cp seeded-upgrade.json seeded-onecall.json
fi

echo "== this build: the documented steps (payload migrate:create, payload migrate)"
export PLUGIN=current
payload_cli migrate:create upgrade
upgrade_migration="$(ls migrations/*_upgrade.ts)"
# A rebuilt table shows as `__new_<table>` in the migration's `up`. None is expected: every
# change since the previous version adds a table or a column. (`down` does rebuild one, to
# drop a foreign key; that direction is not what a host runs to upgrade.)
sed -n '/^export async function up/,/^export async function down/p' "$upgrade_migration" > upgrade-up.txt
if grep -q '__new_' upgrade-up.txt; then
  echo "The upgrade migration rebuilds a table, which fails on a database that has data from $previous_version:" >&2
  grep -n '__new_' upgrade-up.txt | head -n 5 >&2
  exit 1
fi
# The record of the upgrade steps is a collection of this build, so its table has to be part
# of what `migrate:create` writes.
if ! grep -q 'CREATE TABLE.*billing_upgrade_steps' upgrade-up.txt; then
  echo "The upgrade migration does not create the table of the upgrade steps' record" >&2
  exit 1
fi
# The migration files as they are at this point, for the third database further down.
cp -R migrations migrations-onecall
payload_cli migrate
NODE_ENV=production node steps.mjs verify

# Fails when `payload migrate` runs a migration, or ends with an error: what a deploy that
# runs the command on every release must never meet after the upgrade is done.
expect_nothing_to_migrate() {
  if ! migrate_output="$(payload_cli migrate 2>&1)" || printf '%s\n' "$migrate_output" | grep -q "Migrating:"; then
    printf '%s\n' "$migrate_output" >&2
    echo "$1" >&2
    exit 1
  fi
}

echo "== this build: a second payload migrate has nothing to run"
expect_nothing_to_migrate "The second payload migrate ran a migration or failed"

echo "== this build: a second payload migrate:create finds no schema change"
payload_cli migrate:create second > second-create.log 2>&1 || true
if ! grep -q "No schema changes detected" second-create.log || ls migrations/*_second.ts > /dev/null 2>&1; then
  cat second-create.log >&2
  echo "A second payload migrate:create found schema changes left over after the upgrade" >&2
  exit 1
fi

echo "== this build: invoices.lockTotals on invoices with an empty or unreadable figure, before the repair"
LOCK_TOTALS=issued NODE_ENV=production node steps.mjs locked-before-repair

echo "== this build: the status of the upgrade steps before they ran"
EXPECT_PENDING='[3,3,1]' NODE_ENV=production node steps.mjs status-pending

# A host that installed this build without running the migration for the new table: the
# plugin has to start, report the steps from the data and serve requests.
echo "== this build: a database without the table of the upgrade steps' record"
NODE_ENV=production node steps.mjs hide-record-table
NODE_ENV=production node steps.mjs without-record-table
NODE_ENV=production node steps.mjs show-record-table

# The repair step as UPGRADING.md gives it: the command is the one printed there, and the
# migration file's content is the code block that follows it, cut out of the document, so that
# what is tested is what a host is told to do.
echo "== this build: the repair migration of UPGRADING.md"
repair_command="$(sed -n 's/.*`pnpm payload \(migrate:create repair_invoice_figures[^`]*\)`.*/\1/p' "$repository_directory/UPGRADING.md" | head -n 1)"
if [ -z "$repair_command" ]; then
  echo "UPGRADING.md no longer names the command that creates the repair migration" >&2
  exit 1
fi
# shellcheck disable=SC2086 # the command's words are separate arguments
payload_cli $repair_command
repair_migration="$(ls migrations/*_repair_invoice_figures.ts)"
awk '/migrate:create repair_invoice_figures/ { found = 1 } found && /^```/ { block += 1; next } found && block == 1 { print } block == 2 { exit }' \
  "$repository_directory/UPGRADING.md" > "$repair_migration"
if ! grep -q 'repairUnreadableInvoiceFigures.run(payload)' "$repair_migration"; then
  echo "Could not find the repair migration's code block in UPGRADING.md" >&2
  exit 1
fi
if ! repair_output="$(payload_cli migrate 2>&1)"; then
  printf '%s\n' "$repair_output" >&2
  echo "payload migrate failed on the repair migration of UPGRADING.md" >&2
  exit 1
fi
printf '%s\n' "$repair_output"
# The draft and the two issued invoices that the step before left alone.
if ! printf '%s\n' "$repair_output" | grep -q "Repaired 3 invoice(s)"; then
  printf '%s\n' "$repair_output" >&2
  echo "The repair migration did not report the three invoices it had to repair" >&2
  exit 1
fi
# The three invoices whose number the previous version stored with white space behind it.
if ! printf '%s\n' "$repair_output" | grep -q "Trimmed the number of 3 invoice(s)"; then
  printf '%s\n' "$repair_output" >&2
  echo "The repair migration did not report the three invoice numbers it had to trim" >&2
  exit 1
fi
# The payment of the invoice that the previous version marked paid by an update.
if ! printf '%s\n' "$repair_output" | grep -q "Linked 1 payment(s)"; then
  printf '%s\n' "$repair_output" >&2
  echo "The repair migration did not report the payment it had to link to its invoice" >&2
  exit 1
fi

echo "== this build: payload migrate after the repair migration has nothing to run"
expect_nothing_to_migrate "payload migrate after the repair migration ran a migration or failed"

echo "== this build: invoices.lockTotals on the repaired invoices"
LOCK_TOTALS=issued NODE_ENV=production node steps.mjs locked-after-repair

# The migration above calls the functions of the three steps, as a host that wrote it for
# 0.17 does. Their runs are recorded as well.
echo "== this build: the status of the upgrade steps after the repair migration"
EXPECT_BY=function EXPECT_COUNTS='[3,3,1]' NODE_ENV=production node steps.mjs status-done

# The other form UPGRADING.md gives: one migration file that runs every step with one call,
# on a copy of the 0.16.0 database that has seen none of the above. The schema migration and
# this file run in one `payload migrate`, in that order, as on a deploy.
echo "== this build: the one-call migration of UPGRADING.md on a second copy of the $previous_version database"
(
  export DATABASE_NAME=onecall MIGRATIONS=migrations-onecall
  one_call_command="$(sed -n 's/.*`pnpm payload \(migrate:create run_billing_upgrade_steps[^`]*\)`.*/\1/p' "$repository_directory/UPGRADING.md" | head -n 1)"
  if [ -z "$one_call_command" ]; then
    echo "UPGRADING.md no longer names the command that creates the migration which runs the upgrade steps" >&2
    exit 1
  fi
  # shellcheck disable=SC2086 # the command's words are separate arguments
  payload_cli $one_call_command
  one_call_migration="$(ls migrations-onecall/*_run_billing_upgrade_steps.ts)"
  awk '/migrate:create run_billing_upgrade_steps/ { found = 1 } found && /^```/ { block += 1; next } found && block == 1 { print } block == 2 { exit }' \
    "$repository_directory/UPGRADING.md" > "$one_call_migration"
  if ! grep -q "runUpgradeSteps(payload, { trigger: 'migration' })" "$one_call_migration"; then
    echo "Could not find the code block of the migration that runs the upgrade steps in UPGRADING.md" >&2
    exit 1
  fi
  if ! one_call_output="$(payload_cli migrate 2>&1)"; then
    printf '%s\n' "$one_call_output" >&2
    echo "payload migrate failed on the migration of UPGRADING.md that runs the upgrade steps" >&2
    exit 1
  fi
  printf '%s\n' "$one_call_output"
  # Nothing on this copy saved an invoice in between, so all five invoices with an empty or
  # unreadable figure are left for the step, next to the three numbers and the one payment.
  for expected in \
    "Upgrade step remove-stored-payment-refunds changed 0 document(s)" \
    "Upgrade step repair-unreadable-invoice-figures changed 5 document(s)" \
    "Upgrade step trim-invoice-numbers changed 3 document(s)" \
    "Upgrade step link-recorded-payments changed 1 document(s)"; do
    if ! printf '%s\n' "$one_call_output" | grep -qF "$expected"; then
      echo "The migration that runs the upgrade steps did not report: $expected" >&2
      exit 1
    fi
  done
  expect_nothing_to_migrate "payload migrate after the migration that runs the upgrade steps ran a migration or failed"
  EXPECT_BY=migration EXPECT_COUNTS='[5,3,1]' NODE_ENV=production node steps.mjs status-done
)

# Development mode: Payload pushes the schema itself when it starts. The same data, in a copy
# taken before the migration, must survive that start.
echo "== this build: schema push in development on a copy of the $previous_version database"
export DATABASE_NAME=development PUSH=1
NODE_ENV=development node steps.mjs verify

echo "Upgrade from $previous_version on $database_adapter: migrations, the repair migration, the one-call migration and schema push all keep the data"
