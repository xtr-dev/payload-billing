// The upgrade steps of the plugin, as UPGRADING.md tells a host to run them. The file is
// loaded with the build installed.
//
// A database of 0.16 is upgraded twice, once per form UPGRADING.md gives (the "scenario" of
// the `from` entry in config.json):
//   named-steps  the `repair_invoice_figures` migration that names the three steps of 0.17
//   one-call     the `run_billing_upgrade_steps` migration that calls `runUpgradeSteps`
// Without migrations (schema push, MongoDB) the same calls come from a script.
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { getUpgradeStatus, linkRecordedPayments, repairUnreadableInvoiceFigures, runUpgradeSteps, trimInvoiceNumbers } from '@xtr-dev/payload-billing'

import { isLegacy } from './shared.mjs'

const namesSteps = (from) => isLegacy(from) && from.scenario === 'named-steps'

/** The ids of the steps that still have work, as the plugin's status reports them. */
export const pending = async ({ payload }) => (await getUpgradeStatus(payload)).pendingSteps

/** The steps from a script, the form of UPGRADING.md's "Without migrations". */
export const run = async ({ from, payload }) => {
  if (namesSteps(from)) {
    return [
      { id: 'repair-unreadable-invoice-figures', count: await repairUnreadableInvoiceFigures.run(payload) },
      { id: 'trim-invoice-numbers', count: await trimInvoiceNumbers.run(payload) },
      { id: 'link-recorded-payments', count: await linkRecordedPayments.run(payload) },
    ]
  }
  return runUpgradeSteps(payload, { trigger: 'script' })
}

/**
 * The command and the code block that follows it in UPGRADING.md, cut out of the document,
 * so that what is tested is what a host is told to do.
 */
const documentedMigration = (pluginDirectory, name, mustContain) => {
  const document = readFileSync(path.join(pluginDirectory, 'UPGRADING.md'), 'utf8')
  const command = document.indexOf(`migrate:create ${name}`)
  if (command === -1) {
    throw new Error(`UPGRADING.md no longer names the command that creates the ${name} migration`)
  }
  const [, source] = document.slice(command).match(/```[a-z]*\n([\s\S]*?)```/) ?? []
  if (!source?.includes(mustContain)) {
    throw new Error(`Could not find the code block of the ${name} migration in UPGRADING.md`)
  }
  return source
}

/** The migration file a host with migrations writes to run the steps. */
export const migration = ({ from, pluginDirectory }) =>
  namesSteps(from)
    ? {
        name: 'repair_invoice_figures',
        source: documentedMigration(pluginDirectory, 'repair_invoice_figures', 'repairUnreadableInvoiceFigures.run(payload)'),
      }
    : {
        name: 'run_billing_upgrade_steps',
        // The schema migration and this file run in one `payload migrate`, as on a deploy.
        runWithSchemaMigration: true,
        source: documentedMigration(pluginDirectory, 'run_billing_upgrade_steps', "runUpgradeSteps(payload, { trigger: 'migration' })"),
      }
