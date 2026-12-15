#!/bin/sh

# Runs the tests on the oldest Payload the package says it supports: the lower end of the
# `payload` peer dependency range in package.json, with the `@payloadcms/*` packages of the
# repository at that same version.
#
# The other test runs use the Payload of the lockfile, which is a recent one. Code that goes
# around Payload's operations depends on how the database adapters behave, and that has changed
# within the supported range: before Payload 3.47 the Postgres and SQLite adapters wrote the
# `data` of `payload.db.updateOne` as a whole row, so a write of one field failed on the
# required columns it did not name. Only a run on an old Payload shows that.
#
# The repository is copied to a temporary directory and the old versions are installed there,
# so package.json, the lockfile and node_modules of the checkout stay as they are. The database
# is chosen as for the other runs (DATABASE_ADAPTER, DATABASE_URI). Arguments are passed on to
# vitest, for example the spec files to run.
#
# Not every spec file can run on the oldest Payload. The ones left out are listed at the end of
# this file, each group with its reason.

set -eu

repository_directory="$(pwd)"
copy_directory="$(mktemp -d -t payload-billing-oldest-XXXXXX)"
trap 'rm -rf "$copy_directory"' EXIT

# Without node_modules (installed below), the build output and the git history.
tar -cf - --exclude=./node_modules --exclude=./dist --exclude=./.git -C "$repository_directory" . | tar -xf - -C "$copy_directory"
cd "$copy_directory"

# `^3.37.0` names 3.37.0 as the oldest version. The packages to install at that version are
# `payload` and every `@payloadcms/*` package that the repository keeps at Payload's version
# (the database adapters, the Next.js integration and the editor), which leaves out the ones
# with a version of their own, such as the ESLint config.
packages="$(node --eval '
  const { devDependencies, peerDependencies } = require("./package.json")
  const oldest = /^\^(\d+\.\d+\.\d+)$/.exec(peerDependencies.payload)?.[1]
  if (!oldest) {
    throw new Error(`Expected the payload peer dependency to be a caret range, found ${peerDependencies.payload}`)
  }
  const names = Object.keys(devDependencies).filter(
    (name) => name === "payload" || (name.startsWith("@payloadcms/") && devDependencies[name] === devDependencies.payload),
  )
  console.log(names.map((name) => `${name}@${oldest}`).join(" "))
')"
echo "Installing $packages"
# shellcheck disable=SC2086 # one argument per package
pnpm add --save-dev --save-exact $packages > /dev/null

# What is tested is what was asked for: a resolution that kept the newer Payload would let the
# run pass without testing anything.
node --eval '
  const { readFileSync } = require("node:fs")
  const expected = /^\^(.+)$/.exec(require("./package.json").peerDependencies.payload)[1]
  for (const name of ["payload", "@payloadcms/db-postgres", "@payloadcms/db-sqlite", "@payloadcms/db-mongodb"]) {
    const { version } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"))
    if (version !== expected) {
      throw new Error(`Expected ${name}@${expected} but ${version} is installed`)
    }
  }
  console.log(`Running the tests on Payload ${expected}`)
'

# Spec files that start Payload more than once, each time with other plugin options, and tell
# the instances apart with the `key` option of `getPayload`. An old Payload keeps one instance
# per process and ignores `key`, so every start after the first returns the first instance.
several_instances="
  invoice-host-hooks
  invoice-lock-totals
  invoice-number-integrity
  invoice-number-series
  invoice-paid-kept
  invoice-pdf
  invoice-tax
  payment-create-validation
  test-provider-production
"

# Spec files that store single fields with `payload.db.updateOne` themselves, to put a document
# in a state that an earlier version of the plugin, another writer or a host hook left behind.
# On an old Payload that write fails as described at the top, before the plugin is involved.
own_single_field_writes="
  invoice-paid-together
  invoice-pdf-queue
  invoice-pdf-refusals
  invoice-tax-figure
  pending-payment-expiry
  provider-data-secrets
  stale-save-host-hook
  stripe-sync-payment
  webhook-redelivery
"

# At the `serializable` isolation level Postgres can refuse a transaction when it is committed.
# An old Payload does not pass that on: the operation answers as if it was stored. The refunds
# of this file then look for a document that was never written.
commit_failure_not_reported="
  refund-isolation-serializable
"

# On MongoDB only. An old Payload's MongoDB adapter registers its Mongoose models globally, so
# a second Payload instance in the process cannot be started at all (legacy-unreadable-figures
# starts one the way `payload migrate` does). And it does not create the collection of a
# collection's versions before the first write, which a write inside a transaction then has to
# wait for and gives up on (remove-stored-payment-refunds turns versions on for payments).
mongodb_only=""
if [ "${DATABASE_ADAPTER:-sqlite}" = mongodb ]; then
  mongodb_only="
    legacy-unreadable-figures
    remove-stored-payment-refunds
  "
fi

# The spec files of the upgrade steps (upgrade-steps, upgrade-steps-missing-table,
# upgrade-steps-endpoints, upgrade-steps-auto-run) all run on the oldest Payload, on every
# database: each starts one instance, and they put documents in an old state with statements of
# their own or with the helpers of src/utils/sequence.ts. What no spec file covers, on any
# Payload, is the admin view itself; it was opened by hand on the Payload of the lockfile.

excluded=""
for name in $several_instances $own_single_field_writes $commit_failure_not_reported $mongodb_only; do
  excluded="$excluded --exclude dev/$name.spec.ts"
done

# shellcheck disable=SC2086 # one argument per word
pnpm exec vitest run $excluded "$@"
