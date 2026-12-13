#!/bin/sh

# Runs the upgrade that UPGRADING.md documents, for real, on SQLite: a database whose schema
# and data were made by the published 0.16.0 is migrated with this build using
# `payload migrate:create` and `payload migrate`, and the invoices are read back.
#
# SQLite is the database this guards, because it is where a schema change can fail while the
# same change passes on Postgres: SQLite cannot alter a column, so Drizzle rebuilds the whole
# table when an existing column's definition changes (its default, say), and the generated
# copy statement selects the columns of the new table from the old one. A release that both
# changes an existing column and adds columns to the same table therefore cannot be migrated
# with the documented commands. The tests in dev/ never see this: they start on an empty
# database.
#
# Needs the registry (it downloads 0.16.0) and a built dist/ (`pnpm test:upgrade` builds first).

set -eu

previous_version="0.16.0"
repository_directory="$(pwd)"
host_directory="$(mktemp -d -t payload-billing-upgrade-XXXXXX)"
trap 'rm -rf "$host_directory"' EXIT

# Both builds of the plugin are unpacked next to the host's node_modules, the published one
# from the registry and this one from `pnpm pack`, so what is tested is what a host installs.
mkdir -p "$host_directory/previous" "$host_directory/current" "$host_directory/download"
(cd "$host_directory/download" && npm pack --silent "@xtr-dev/payload-billing@$previous_version" > /dev/null)
tar -xzf "$host_directory"/download/*.tgz -C "$host_directory/previous" --strip-components=1
current_tarball="$(pnpm pack --pack-destination "$host_directory/download" | tail -n 1)"
tar -xzf "$current_tarball" -C "$host_directory/current" --strip-components=1

# The host borrows the repository's installed packages: Payload, the SQLite adapter and the
# plugin's one dependency. Both plugin builds resolve them from here, so there is one copy of
# Payload in the process, as in a real host.
ln -s "$repository_directory/node_modules" "$host_directory/node_modules"

cd "$host_directory"
printf '%s' '{ "name": "payload-billing-upgrade-host", "private": true, "type": "module" }' > package.json

# PLUGIN chooses the plugin build, DATABASE_FILE the SQLite file. PUSH=1 leaves schema push
# on, which is how Payload runs in development; without it the schema only changes through
# migrations, as in production.
cat > payload.config.js <<'CONFIG'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import path from 'node:path'
import { buildConfig } from 'payload'

const { billingPlugin, testProvider } = await import(path.resolve(process.env.PLUGIN, 'dist/index.js'))

export default buildConfig({
  admin: { user: 'users' },
  collections: [{ slug: 'users', auth: true, fields: [] }],
  db: sqliteAdapter({
    client: { url: `file:${path.resolve(process.env.DATABASE_FILE)}` },
    migrationDir: path.resolve('migrations'),
    push: process.env.PUSH === '1',
  }),
  graphQL: { disable: true },
  plugins: [billingPlugin({ providers: [testProvider({ allowInProduction: true, enabled: true })] })],
  secret: 'upgrade-check-secret-0123456789',
  telemetry: false,
  typescript: { autoGenerate: false },
})
CONFIG

# `seed` writes invoices, a payment and a refund with the previous version and records what it
# stored. `verify` reads them back with this build and compares, then uses the collections.
cat > steps.mjs <<'STEPS'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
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
// The figures an upgrade must not change.
const figures = ({ amount, discountAmount, number, status, subtotal, taxAmount }) => ({
  amount, discountAmount, number, status, subtotal, taxAmount,
})
const allInvoices = async () => (await payload.find({ collection: 'invoices', limit: 100, sort: 'createdAt' })).docs

if (process.argv[2] === 'seed') {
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
  const seeded = (await allInvoices()).map(figures)
  assert.equal(seeded.length, 6)
  await writeFile('seeded.json', JSON.stringify(seeded))
  console.log(`Seeded ${seeded.length} invoices, a payment and a refund with ${process.env.PLUGIN}`)
} else {
  const seeded = JSON.parse(await readFile('seeded.json', 'utf8'))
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

  // New invoices draw from the series and step over the two numbers that were there.
  const year = new Date().getFullYear()
  const numbers = []
  for (let count = 0; count < 3; count += 1) {
    numbers.push((await payload.create({ collection: 'invoices', data: { ...base, items } })).number)
  }
  const expected = year === 2026 ? ['INV-2026-0002', 'INV-2026-0004', 'INV-2026-0005'] : [1, 2, 3].map((n) => `INV-${year}-000${n}`)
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
  const payment = (await payload.find({ collection: 'payments', limit: 1 })).docs[0]
  const refund = await payload.create({
    collection: 'refunds',
    data: { amount: 1000, currency: 'EUR', payment: payment.id, providerId: 're_new_1', status: 'succeeded' },
  })
  assert.equal(refund.taxAmount, 173)
  const oldRefund = (await payload.find({ collection: 'refunds', where: { providerId: { equals: 're_old_1' } } })).docs[0]
  assert.equal(oldRefund.amount, 1000)
  assert.equal(oldRefund.taxAmount ?? null, null)
  console.log(`Verified ${invoices.length} existing invoices, ${numbers.length + 1} new ones and a refund with ${process.env.PLUGIN}`)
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

echo "== $previous_version: create the schema with migrations and store data"
export PLUGIN=previous DATABASE_FILE=upgrade.db
payload_cli migrate:create initial
payload_cli migrate
NODE_ENV=production node steps.mjs seed
cp upgrade.db development.db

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
payload_cli migrate
NODE_ENV=production node steps.mjs verify

echo "== this build: a second payload migrate has nothing to run"
second_run="$(payload_cli migrate 2>&1)"
if printf '%s\n' "$second_run" | grep -q "Migrating:"; then
  printf '%s\n' "$second_run" >&2
  echo "The second payload migrate ran a migration" >&2
  exit 1
fi

echo "== this build: a second payload migrate:create finds no schema change"
payload_cli migrate:create second > second-create.log 2>&1 || true
if ! grep -q "No schema changes detected" second-create.log || ls migrations/*_second.ts > /dev/null 2>&1; then
  cat second-create.log >&2
  echo "A second payload migrate:create found schema changes left over after the upgrade" >&2
  exit 1
fi

# Development mode: Payload pushes the schema itself when it starts. The same data, in a copy
# taken before the migration, must survive that start.
echo "== this build: schema push in development on a copy of the $previous_version database"
export DATABASE_FILE=development.db PUSH=1
NODE_ENV=development node steps.mjs verify

echo "Upgrade from $previous_version on SQLite: migrations and schema push both keep the data"
