import type { Payload } from 'payload'

/**
 * Upgrade steps: the one-off changes to stored data that a new version of a plugin asks its
 * host to run. This folder is the part that is the same for every plugin: the shape of a
 * step, the collection that records runs, the lock, and the functions that report and run
 * steps. It imports nothing from the plugin around it, so that it can move to a package of
 * its own. The plugin supplies its steps and a few facts about itself, see
 * {@link UpgradeStepsOptions}.
 */

/** What a step's `check` found in the data. */
export interface UpgradeStepCheck {
  /** How many documents still need the step. 0 on a database the step does not apply to. */
  pending: number
  /**
   * How many of the `pending` documents `run` cannot change, because a person has to settle
   * something first. Leave it out when the step can change every document it counts.
   */
  unchangeable?: number
}

/** One upgrade step as a plugin registers it. */
export interface UpgradeStepDefinition {
  /**
   * Whether the new version should not serve requests before the step has run. Automatic
   * running waits for such a step when the application starts; the other steps run after
   * the start.
   */
  beforeServing: boolean
  /**
   * What the start-up line tells the host to call, for example
   * `trimInvoiceNumbers.run(payload)`. Without it the line names the run function of the
   * plugin with the step's id.
   */
  call?: string
  /**
   * Asks the data whether the step is needed. It must be cheap enough to run at every start:
   * a count, not a scan that loads documents.
   *
   * Leave it out for a step whose need cannot be seen in the data. Whether such a step ran is
   * then read from the record collection alone.
   */
  check?: (payload: Payload) => Promise<UpgradeStepCheck>
  /**
   * What the host has to do about the documents `run` cannot change, as one sentence without
   * a full stop at the end. Only for a step whose `check` reports `unchangeable`.
   */
  decide?: string
  /** One or two sentences for a person: what the step changes and why. */
  description: string
  /** Names the step; stays the same in every later version. */
  id: string
  /**
   * Changes the documents that need the step and returns how many it changed. It must be safe
   * to run twice: a second run finds nothing and returns 0.
   */
  run: (payload: Payload) => Promise<number>
  /**
   * Whether the step may run while instances of the version before `sinceVersion` still serve
   * requests. Automatic running leaves out a step that says no.
   */
  safeWhileOldInstancesRun: boolean
  /** The first version of the plugin that asks for the step. */
  sinceVersion: string
}

/**
 * What started a run:
 *
 * - `migration`, `script`: the host's call of the run function, which says which of the two.
 * - `function`: a call of a step's own function, or of the run function without a trigger.
 * - `admin`: a user in the admin panel, or a request to the endpoint.
 * - `auto-run`: the plugin at start, where the host turned that on.
 * - `fresh-install`: nothing ran. The step was noted as not needed on a database that held
 *   no documents of the plugin.
 */
export type UpgradeStepTrigger = 'admin' | 'auto-run' | 'fresh-install' | 'function' | 'migration' | 'script'

/** The last completed run of a step, from the record collection. */
export interface UpgradeStepRun {
  /** When the run ended, as ISO 8601 text. */
  at: string
  by: UpgradeStepTrigger
  /** How many documents the run changed. */
  count: number
  /** The user who started it from the admin panel, as `<collection>:<id>`. */
  user: null | string
  /** The version of the plugin that ran it. */
  version: string
}

/**
 * - `pending`: running the step would change documents (or, for a step without `check`, it
 *   has not run on this database).
 * - `needs-attention`: documents still need the step, and it cannot change any of them.
 * - `done`: nothing needs the step, and the record collection has a run of it.
 * - `not-needed`: nothing needs the step, and no run is recorded.
 * - `unknown`: the data could not be asked (the tables of this version are missing), or the
 *   step has no `check` and the record collection cannot be read.
 */
export type UpgradeStepState = 'done' | 'needs-attention' | 'not-needed' | 'pending' | 'unknown'

/** Where one step stands on this database. */
export interface UpgradeStepStatus {
  beforeServing: boolean
  /** What to do about the documents the step cannot change, when it has any. */
  decide: null | string
  description: string
  id: string
  /** The last run that failed and has not been followed by one that succeeded. */
  lastError: { at: string; message: string } | null
  lastRun: null | UpgradeStepRun
  /** Why `state` is `unknown`. */
  reason: null | string
  /** Documents that still need the step; `null` when the data cannot say. */
  pending: null | number
  /** Whether a run of the step is in progress, on this or another instance. */
  running: boolean
  /** How many runs of the step were recorded. */
  runs: number
  safeWhileOldInstancesRun: boolean
  sinceVersion: string
  state: UpgradeStepState
  /** How many of the `pending` documents the step cannot change. */
  unchangeable: number
}

/** What the status function returns. */
export interface UpgradeStatus {
  /** The ids of the steps whose state is `pending`. */
  pendingSteps: string[]
  /**
   * Whether the record collection can be read and written. It cannot on Postgres or SQLite
   * before the migration that creates its table has run. `message` then says what to do.
   * `collection` is the slug of the collection.
   */
  recordStore: { available: boolean; collection: null | string; message: null | string }
  steps: UpgradeStepStatus[]
  /** The version of the plugin that answered. */
  version: string
}

/** What a run of one step came to. */
export interface UpgradeStepResult {
  /** How many documents the run changed; 0 when it did not run. */
  count: number
  id: string
  /**
   * - `ran`: the step ran to its end.
   * - `busy`: another run of the step was in progress and the caller asked not to wait.
   * - `skipped`: the step did not run, because there was nothing to do. Another run finished
   *   it while this call waited for the lock, or the step has no `check` and the record says
   *   it ran already.
   */
  outcome: 'busy' | 'ran' | 'skipped'
  /** Whether the record collection has the run: this one, or for `skipped` the one that did the work. */
  recorded: boolean
}

/** A logger with the four levels the engine uses. */
interface UpgradeStepsLogger {
  debug: (message: string) => void
  error: (message: string) => void
  info: (message: string) => void
  warn: (message: string) => void
}

/** What a plugin tells the engine about itself. */
export interface UpgradeStepsOptions {
  /** Where the host reads more, named at the end of a start-up line: `UPGRADING.md`. */
  guide: string
  /**
   * Whether the database holds no documents of the plugin. Asked only for a step without
   * `check` that has no record: on such a database there is nothing the step could change,
   * so it is noted as not needed and never becomes pending.
   */
  isFreshInstall: (payload: Payload) => Promise<boolean>
  logger: (payload: Payload) => UpgradeStepsLogger
  /** The name of the plugin's package, for the start-up lines. */
  packageName: string
  /** The version of the plugin, written into the record of a run. */
  packageVersion: string
  /**
   * The slug of the record collection in the config of `payload`. A function, because the
   * host can rename the collection and a migration file has only the config to ask.
   */
  recordCollection: (payload: Payload) => string
  /** The name of the plugin's run function, for the start-up lines: `runUpgradeSteps`. */
  runFunction: string
  /**
   * The registry: every step of the plugin, oldest first. Read at every call, so a test can
   * add a step of its own.
   */
  steps: UpgradeStepDefinition[]
}
