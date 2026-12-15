import type { CollectionSlug, Payload } from 'payload'

import type {
  UpgradeStatus,
  UpgradeStepDefinition,
  UpgradeStepResult,
  UpgradeStepRun,
  UpgradeStepsOptions,
  UpgradeStepState,
  UpgradeStepStatus,
  UpgradeStepTrigger,
} from './types'

import { lockedSteps, releaseStepLock, renewStepLock, takeStepLock, upgradeStepLockTimes } from './lock'

/** A step's document in the record collection, as the Local API returns it. */
interface StepRecord {
  id: number | string
  lastError?: null | string
  lastErrorAt?: null | string
  lastRunAt?: null | string
  lastRunBy?: null | string
  lastRunCount?: null | number
  lastRunUser?: null | string
  lastRunVersion?: null | string
  runs?: null | number
  step: string
}

/** What the record collection holds, or why it cannot be asked. */
interface RecordStore {
  available: boolean
  /** The slug of the collection; `null` when the Payload config has no such collection. */
  collection: null | string
  /** The ids of the steps with a run in progress. */
  locked: Set<string>
  /** What to tell the host when the collection cannot be used. */
  message: null | string
  records: Map<string, StepRecord>
}

/** How a run is asked for, by the plugin's own callers. */
export interface RunStepOptions {
  /**
   * What to do when another run of the step is in progress. `wait` (the default) waits for
   * it to end and then runs, which finds nothing left to do. `skip` returns at once with the
   * outcome `busy`.
   */
  ifBusy?: 'skip' | 'wait'
  /**
   * Refuse to run when the lock cannot be taken because the record collection cannot be
   * used. For callers that must not run a step twice at the same moment: the endpoint and
   * the automatic run. Without it the step runs unlocked and unrecorded, which is what a
   * migration file needs when it runs before the migration that creates the table.
   */
  needsLock?: boolean
  trigger?: Exclude<UpgradeStepTrigger, 'fresh-install'>
  /** The user who asked, as `<collection>:<id>`. */
  user?: null | string
}

/** How several steps are run. */
export interface RunStepsOptions extends RunStepOptions {
  /**
   * The steps to run, by id, in the order of the registry. Without it every step runs, except
   * a step without `check` that the record says ran already.
   */
  ids?: string[]
}

/** The lock of a step in the hands of one run. */
interface StepLock {
  /** The slug of the record collection. */
  collection: string
  /** Names the run in the lock; `undefined` when the step runs without a lock. */
  holder: string | undefined
  /** Stops renewing the lock, and waits for a renewal that is under way. */
  stop: () => Promise<void>
  /** Whether another run held the lock when this one first asked for it. */
  waited: boolean
}

/**
 * How long the plugin itself waits for steps it started, in milliseconds: an automatic run at
 * start for the steps that have to run before requests are served, and a request to the run
 * endpoint before it answers that the steps go on in the background. An object, so that a test
 * can shorten the times. Not part of the package's API.
 */
export const upgradeStepRunTimes = { requestWaitMs: 10_000, startWaitMs: 30_000 }

/** What became of one step of a run that was started in the background. */
export interface UpgradeStepReport {
  /** How many documents the run changed. */
  count: number
  /** The message of the error, for `failed`. */
  error?: string
  id: string
  /**
   * - `ran`, `skipped`, `busy`: as in the result of a run.
   * - `failed`: the step threw. The error is recorded with the step.
   * - `not-run`: a step before it failed, so this one was not started.
   */
  outcome: 'busy' | 'failed' | 'not-run' | 'ran' | 'skipped'
}

/** A run of several steps that goes on after the call that started it has returned. */
export interface StartedRun {
  /** Resolves when every step that was started has ended. It never rejects. */
  done: Promise<UpgradeStepReport[]>
  /** Which steps were started, and which have another run in progress. Known at once. */
  steps: { id: string; outcome: 'busy' | 'started' }[]
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

/** The error for a run that needs the record collection on a database that does not have it. */
export class UpgradeRecordStoreUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpgradeRecordStoreUnavailableError'
  }
}

/**
 * The functions that report and run the upgrade steps of one plugin.
 *
 * Whether a step is needed is asked of the data, with the step's `check`, every time. The
 * record collection adds when, by which version and by whom a step ran, and is the only
 * source for a step that has no `check`. A database restored from an old backup therefore
 * shows its steps as pending again, whatever was recorded, and a step that was run by hand
 * shows as not needed.
 *
 * Every function takes a Payload instance that is connected and has the plugin in its
 * config. None needs the plugin's `onInit` to have run, which `payload migrate` skips.
 */
export const createUpgradeSteps = (options: UpgradeStepsOptions) => {
  const find = (id: string): UpgradeStepDefinition | undefined => options.steps.find((step) => step.id === id)

  const callOf = (step: UpgradeStepDefinition): string => step.call ?? `${options.runFunction}(payload, { ids: ['${step.id}'] })`

  /**
   * Reads the record collection. A failure is not passed on: on Postgres and SQLite the
   * collection's table is missing until the host has run the migration for it, and the
   * status of the steps that ask the data must still be reported then.
   */
  const readStore = async (payload: Payload): Promise<RecordStore> => {
    let collection: string | undefined
    try {
      collection = options.recordCollection(payload)
      const locked = await lockedSteps(payload, collection)
      const { docs } = await payload.find({ collection: collection as CollectionSlug, depth: 0, limit: 1000, pagination: false })
      const records = new Map((docs as unknown as StepRecord[]).map((record) => [record.step, record]))
      return { available: true, collection, locked, message: null, records }
    } catch (error) {
      return {
        available: false,
        collection: collection ?? null,
        locked: new Set(),
        message:
          `The ${collection ? `"${collection}" ` : 'record '}collection of ${options.packageName} cannot be read (${messageOf(error)}). ` +
          'On Postgres and SQLite its table is added by a migration: create and run one ' +
          `(payload migrate:create, payload migrate; see ${options.guide}). ` +
          'Until then the status of the upgrade steps is read from the data alone, steps can be run from a ' +
          'migration file or a script, and their runs are not recorded.',
        records: new Map(),
      }
    }
  }

  const lastRunOf = (record: StepRecord | undefined): null | UpgradeStepRun =>
    record?.lastRunAt
      ? {
          at: new Date(record.lastRunAt).toISOString(),
          by: (record.lastRunBy ?? 'function') as UpgradeStepTrigger,
          count: Number(record.lastRunCount ?? 0),
          user: record.lastRunUser ?? null,
          version: record.lastRunVersion ?? '',
        }
      : null

  /**
   * Where every registered step stands. It reads and never writes. A step whose `check`
   * fails is reported as `unknown` with the reason, and so is a step without `check` when
   * the record collection cannot be read; neither is an error of this function.
   */
  const getStatus = async (payload: Payload): Promise<UpgradeStatus> => {
    const store = await readStore(payload)
    // Asked at most once, and only when a step without `check` has no record.
    let fresh: boolean | undefined
    const steps: UpgradeStepStatus[] = []
    for (const step of options.steps) {
      const record = store.records.get(step.id)
      const lastRun = lastRunOf(record)
      let state: UpgradeStepState
      let pending: null | number = null
      let unchangeable = 0
      let reason: null | string = null
      if (step.check) {
        try {
          const found = await step.check(payload)
          pending = Math.max(0, found.pending)
          unchangeable = Math.min(pending, Math.max(0, found.unchangeable ?? 0))
          if (pending === 0) {
            state = lastRun && lastRun.by !== 'fresh-install' ? 'done' : 'not-needed'
          } else {
            state = unchangeable >= pending ? 'needs-attention' : 'pending'
          }
        } catch (error) {
          state = 'unknown'
          reason = `The data could not be asked: ${messageOf(error)}`
        }
      } else if (lastRun) {
        state = lastRun.by === 'fresh-install' ? 'not-needed' : 'done'
      } else if (!store.available) {
        state = 'unknown'
        reason = store.message
      } else {
        fresh ??= await options.isFreshInstall(payload).catch(() => false)
        state = fresh ? 'not-needed' : 'pending'
      }
      steps.push({
        id: step.id,
        beforeServing: step.beforeServing,
        decide: unchangeable > 0 ? (step.decide ?? null) : null,
        description: step.description,
        lastError: record?.lastError && record.lastErrorAt ? { at: new Date(record.lastErrorAt).toISOString(), message: record.lastError } : null,
        lastRun,
        pending,
        reason,
        running: store.locked.has(step.id),
        runs: Number(record?.runs ?? 0),
        safeWhileOldInstancesRun: step.safeWhileOldInstancesRun,
        sinceVersion: step.sinceVersion,
        state,
        unchangeable,
      })
    }
    return {
      pendingSteps: steps.filter((step) => step.state === 'pending').map((step) => step.id),
      recordStore: { available: store.available, collection: store.collection, message: store.message },
      steps,
      version: options.packageVersion,
    }
  }

  /** Writes the outcome of a run into the step's document. The caller holds the step's lock. */
  const writeRecord = async (payload: Payload, collection: string, step: string, data: (record: StepRecord) => Record<string, unknown>) => {
    const slug = collection as CollectionSlug
    const { docs } = await payload.find({ collection: slug, depth: 0, limit: 1, pagination: false, where: { step: { equals: step } } })
    const record = docs[0] as unknown as StepRecord | undefined
    if (!record) {
      throw new Error(`The "${collection}" collection has no document for step "${step}"`)
    }
    await payload.update({ id: record.id, collection: slug, data: data(record) as never, depth: 0 })
  }

  /**
   * Takes the lock of a step for a run, and keeps it alive until `stop` is called.
   *
   * Returns `'busy'` when another run holds the lock and the caller does not wait. Returns a
   * lock without a holder when the record collection cannot be used and the caller can do
   * without: the step then runs unlocked and unrecorded, which is what a migration file needs
   * when it runs before the migration that creates the table.
   */
  const acquire = async (
    payload: Payload,
    step: UpgradeStepDefinition,
    { ifBusy = 'wait', needsLock = false }: Pick<RunStepOptions, 'ifBusy' | 'needsLock'>,
  ): Promise<'busy' | StepLock> => {
    const logger = options.logger(payload)
    let collection: string
    let holder: string | undefined
    try {
      collection = options.recordCollection(payload)
      holder = await takeStepLock(payload, collection, step.id)
    } catch (error) {
      if (needsLock) {
        throw new UpgradeRecordStoreUnavailableError((await readStore(payload)).message ?? messageOf(error))
      }
      logger.warn(
        `Upgrade step "${step.id}" runs without a lock and its run is not recorded: the record collection cannot be used (${messageOf(error)}). ` +
          `On Postgres and SQLite, create and run a migration for its table; see ${options.guide}.`,
      )
      return { collection: '', holder: undefined, stop: () => Promise.resolve(), waited: false }
    }
    let waited = false
    while (!holder) {
      if (ifBusy === 'skip') {
        return 'busy'
      }
      waited = true
      await sleep(upgradeStepLockTimes.pollMs)
      holder = await takeStepLock(payload, collection, step.id)
    }

    // While the lock is held it is renewed, so that it outlives a step that takes longer than
    // the lock's lifetime and still expires when this process dies. The timer does not keep a
    // script alive that has nothing else left to do.
    const held = holder
    let renewal: Promise<void> = Promise.resolve()
    const heartbeat = setInterval(() => {
      renewal = renewStepLock(payload, collection, step.id, held).then(
        (stillOurs) => {
          if (!stillOurs) {
            logger.warn(`The lock of upgrade step "${step.id}" was taken over while the step was running; a second run may have started`)
          }
        },
        () => undefined,
      )
    }, upgradeStepLockTimes.heartbeatMs)
    heartbeat.unref?.()
    return {
      collection,
      holder: held,
      stop: async () => {
        clearInterval(heartbeat)
        await renewal
      },
      waited,
    }
  }

  /** Gives a lock back. A failure is logged and not passed on: the lock expires by itself. */
  const release = async (payload: Payload, step: UpgradeStepDefinition, lock: StepLock): Promise<void> => {
    await lock.stop()
    if (lock.holder) {
      await releaseStepLock(payload, lock.collection, step.id, lock.holder).catch((error: unknown) => {
        options.logger(payload).warn(`Could not release the lock of upgrade step "${step.id}"; it expires by itself: ${messageOf(error)}`)
      })
    }
  }

  /**
   * Whether a step has nothing left to do, for a caller that waited for another run of it:
   * its `check` finds no document, or, without `check`, the record has a run.
   */
  const nothingLeft = async (payload: Payload, step: UpgradeStepDefinition): Promise<boolean> => {
    try {
      if (step.check) {
        return (await step.check(payload)).pending <= 0
      }
      return lastRunOf((await readStore(payload)).records.get(step.id)) !== null
    } catch {
      return false
    }
  }

  /**
   * Runs a step whose lock the caller has taken, records the outcome and gives the lock back.
   *
   * An error of the step is recorded and thrown again. A record that cannot be written is
   * logged and does not fail the run: the data is what counts.
   */
  const execute = async (
    payload: Payload,
    step: UpgradeStepDefinition,
    lock: StepLock,
    { trigger = 'function', user = null }: Pick<RunStepOptions, 'trigger' | 'user'>,
  ): Promise<UpgradeStepResult> => {
    const logger = options.logger(payload)
    // The run this caller waited for has done the work. Running again would change nothing
    // and replace the record of that run, with its count, by one that says 0.
    if (lock.waited && (await nothingLeft(payload, step))) {
      await release(payload, step, lock)
      return { id: step.id, count: 0, outcome: 'skipped', recorded: true }
    }
    let count: number
    try {
      count = await step.run(payload)
    } catch (error) {
      await lock.stop()
      if (lock.holder) {
        try {
          await writeRecord(payload, lock.collection, step.id, () => ({
            lastError: messageOf(error).slice(0, 2000),
            lastErrorAt: new Date().toISOString(),
          }))
        } catch (recordError) {
          logger.warn(`Could not record the failure of upgrade step "${step.id}": ${messageOf(recordError)}`)
        }
      }
      await release(payload, step, lock)
      throw error
    }

    // Stopped before the record is written: the renewal and the record are two writes of one
    // document, and on MongoDB the second of two at the same moment is refused.
    await lock.stop()
    let recorded = false
    if (lock.holder) {
      try {
        await writeRecord(payload, lock.collection, step.id, (record) => ({
          lastError: null,
          lastErrorAt: null,
          lastRunAt: new Date().toISOString(),
          lastRunBy: trigger,
          lastRunCount: count,
          lastRunUser: user,
          lastRunVersion: options.packageVersion,
          runs: Number(record.runs ?? 0) + 1,
        }))
        recorded = true
      } catch (error) {
        logger.warn(`Upgrade step "${step.id}" ran and changed ${count} document(s), but its run could not be recorded: ${messageOf(error)}`)
      }
    }
    await release(payload, step, lock)
    return { id: step.id, count, outcome: 'ran', recorded }
  }

  /**
   * Runs one step under its lock and records the outcome.
   *
   * The step itself decides what it changes and is safe to run twice, so a run is not refused
   * because the data says it is not needed: it then changes nothing, returns 0, and the
   * record says that it ran. The one exception is a caller that had to wait for another run
   * of the step: when that run left nothing to do, the step is not run a second time.
   */
  const runStep = async (payload: Payload, step: UpgradeStepDefinition, runOptions: RunStepOptions = {}): Promise<UpgradeStepResult> => {
    const lock = await acquire(payload, step, runOptions)
    if (lock === 'busy') {
      return { id: step.id, count: 0, outcome: 'busy', recorded: false }
    }
    return execute(payload, step, lock, runOptions)
  }

  /**
   * Runs the steps named in `ids`, or all of them, one after another in the order of the
   * registry, and returns what each came to. Stops at the first step that throws, with that
   * step's error.
   */
  const run = async (payload: Payload, { ids, ...runOptions }: RunStepsOptions = {}): Promise<UpgradeStepResult[]> => {
    const unknown = (ids ?? []).filter((id) => !find(id))
    if (unknown.length > 0) {
      throw new Error(
        `Unknown upgrade step(s) ${unknown.map((id) => `"${id}"`).join(', ')}. ` +
          `The steps of ${options.packageName} are ${options.steps.map((step) => `"${step.id}"`).join(', ')}.`,
      )
    }
    const chosen = options.steps.filter((step) => !ids || ids.includes(step.id))
    // A step without `check` cannot find out by itself that it has nothing to do. When it was
    // not asked for by name, the record decides.
    const store = !ids && chosen.some((step) => !step.check) ? await readStore(payload) : undefined
    const results: UpgradeStepResult[] = []
    for (const step of chosen) {
      if (!ids && !step.check && lastRunOf(store?.records.get(step.id))) {
        results.push({ id: step.id, count: 0, outcome: 'skipped', recorded: true })
        continue
      }
      results.push(await runStep(payload, step, runOptions))
    }
    return results
  }

  /**
   * Notes every step without `check` as not needed when the database holds no documents of
   * the plugin. Called when the application starts.
   *
   * Without this note such a step would be pending on every new installation for good: no
   * data can say that it is not needed, and nothing ever ran it. A step that a later version
   * adds finds no note of its own, and is pending on a database that has documents by then.
   */
  const noteFreshInstall = async (payload: Payload): Promise<void> => {
    const withoutCheck = options.steps.filter((step) => !step.check)
    if (withoutCheck.length === 0) {
      return
    }
    const logger = options.logger(payload)
    try {
      const store = await readStore(payload)
      const unrecorded = withoutCheck.filter((step) => !lastRunOf(store.records.get(step.id)))
      if (!store.available || unrecorded.length === 0 || !(await options.isFreshInstall(payload))) {
        return
      }
      const collection = options.recordCollection(payload)
      for (const step of unrecorded) {
        const holder = await takeStepLock(payload, collection, step.id)
        if (!holder) {
          continue
        }
        try {
          await writeRecord(payload, collection, step.id, () => ({
            lastRunAt: new Date().toISOString(),
            lastRunBy: 'fresh-install' satisfies UpgradeStepTrigger,
            lastRunCount: 0,
            lastRunVersion: options.packageVersion,
          }))
        } finally {
          await releaseStepLock(payload, collection, step.id, holder)
        }
      }
    } catch (error) {
      logger.debug(`Could not note the upgrade steps a new installation does not need: ${messageOf(error)}`)
    }
  }

  /**
   * Logs one line for every step that still has work, and one when the record collection
   * cannot be used. Called when the application starts. It changes nothing and never throws:
   * a start must not fail over a report.
   *
   * A line tells to run the step only while running it would change something. Documents
   * that the step leaves for a person to settle keep its `check` above 0 after it has run;
   * for those the line says what to do instead, because running the step again does not help.
   *
   * `except` names steps to say nothing about: the ones an automatic run has just taken
   * charge of, which reports them itself.
   *
   * Returns the status it logged from, or `undefined` when even that could not be read.
   */
  const warnAboutPending = async (payload: Payload, { except }: { except?: Set<string> } = {}): Promise<UpgradeStatus | undefined> => {
    const logger = options.logger(payload)
    let status: UpgradeStatus
    try {
      status = await getStatus(payload)
    } catch (error) {
      logger.debug(`Could not check the upgrade steps: ${messageOf(error)}`)
      return undefined
    }
    if (!status.recordStore.available && status.recordStore.message) {
      // A collection that is in the config and cannot be read is a table the host still has
      // to create, which is worth a warning. Without the collection in the config there is
      // nothing the host could run, and the line is for whoever debugs the setup.
      if (status.recordStore.collection) {
        logger.warn(status.recordStore.message)
      } else {
        logger.debug(status.recordStore.message)
      }
    }
    for (const step of status.steps) {
      const definition = find(step.id)
      if (!definition || except?.has(step.id)) {
        continue
      }
      const name = `Upgrade step "${step.id}" (since ${step.sinceVersion})`
      const howToRun =
        `Run ${callOf(definition)} from ${options.packageName} once, or ${options.runFunction}(payload) for every step` +
        (step.beforeServing ? ', before this version serves requests' : '')
      if (step.state === 'unknown') {
        logger.debug(`Could not check upgrade step "${step.id}": ${step.reason ?? 'no reason given'}`)
      } else if (step.running && (step.state === 'pending' || step.state === 'needs-attention')) {
        logger.info(`${name} is being run at this moment, by this or another instance.`)
      } else if (step.state === 'needs-attention') {
        logger.warn(
          `${name} still counts ${String(step.pending)} document(s) that it cannot change, ` +
            `so running it again does not help. ${step.decide ?? 'They have to be settled by hand'}; see ${options.guide}.`,
        )
      } else if (step.state === 'pending' && step.pending === null) {
        logger.warn(`${name} has not run on this database. ${howToRun}; see ${options.guide}.`)
      } else if (step.state === 'pending' && step.unchangeable > 0) {
        logger.warn(
          `${name} is pending for ${String(step.pending)} document(s). ${howToRun}. ` +
            `It cannot change ${step.unchangeable} of them. ${step.decide ?? 'They have to be settled by hand'}; see ${options.guide}.`,
        )
      } else if (step.state === 'pending') {
        logger.warn(`${name} is pending for ${String(step.pending)} document(s). ${howToRun}; see ${options.guide}.`)
      }
    }
    return status
  }

  /**
   * Takes the locks of `steps` and runs them one after another in the background of this
   * process. Returns as soon as the locks are decided: a step with another run in progress
   * is reported as `busy` and left alone, so of two calls at the same moment for one step
   * exactly one runs it. A step that throws stops the steps after it.
   *
   * The locks of all steps are held, and kept alive, from the start: a step that waits its
   * turn behind a long one cannot be started by somebody else in the meantime.
   *
   * Throws {@link UpgradeRecordStoreUnavailableError} when the record collection cannot be
   * used, before anything runs.
   */
  const start = async (
    payload: Payload,
    steps: UpgradeStepDefinition[],
    runOptions: Pick<RunStepOptions, 'trigger' | 'user'> = {},
  ): Promise<StartedRun> => {
    const logger = options.logger(payload)
    const locks: { lock: 'busy' | StepLock; step: UpgradeStepDefinition }[] = []
    for (const step of steps) {
      try {
        locks.push({ lock: await acquire(payload, step, { ifBusy: 'skip', needsLock: true }), step })
      } catch (error) {
        for (const taken of locks) {
          if (taken.lock !== 'busy') {
            await release(payload, taken.step, taken.lock)
          }
        }
        throw error
      }
    }
    const work = async (): Promise<UpgradeStepReport[]> => {
      const reports: UpgradeStepReport[] = []
      let failed = false
      for (const { lock, step } of locks) {
        if (lock === 'busy') {
          reports.push({ id: step.id, count: 0, outcome: 'busy' })
        } else if (failed) {
          await release(payload, step, lock)
          reports.push({ id: step.id, count: 0, outcome: 'not-run' })
        } else {
          try {
            const { count, outcome } = await execute(payload, step, lock, runOptions)
            reports.push({ id: step.id, count, outcome })
          } catch (error) {
            failed = true
            logger.error(`Upgrade step "${step.id}" failed: ${messageOf(error)}`)
            reports.push({ id: step.id, count: 0, error: messageOf(error), outcome: 'failed' })
          }
        }
      }
      return reports
    }
    return { done: work(), steps: locks.map(({ lock, step }) => ({ id: step.id, outcome: lock === 'busy' ? 'busy' : 'started' })) }
  }

  /**
   * Runs the pending steps by itself. Called when the application starts, where the host
   * turned automatic running on. Returns the ids of the steps it took charge of.
   *
   * - A step that has to run before requests are served is waited for, together with the
   *   other such steps for at most `upgradeStepRunTimes.startWaitMs`. After that the start
   *   goes on and the step continues in the background, with a warning.
   * - Every other step runs in the background after those, and the start does not wait for it.
   * - A step that is not safe while instances of the previous version still serve requests
   *   is not run: this instance cannot know whether they are gone. It stays pending.
   * - Each step runs under its lock. When several instances start together, one runs a
   *   step. The others wait for it where the step has to run before requests are served, and
   *   otherwise start without waiting and say in the log that it is being run elsewhere.
   * - Without the record collection there is no lock, and nothing is run.
   *
   * A step that fails is logged as an error and stays pending. It never fails the start.
   */
  const autoRun = async (payload: Payload): Promise<Set<string>> => {
    const logger = options.logger(payload)
    const taken = new Set<string>()
    let status: UpgradeStatus
    try {
      status = await getStatus(payload)
    } catch (error) {
      logger.debug(`Could not check the upgrade steps: ${messageOf(error)}`)
      return taken
    }
    const pending = status.steps.filter((step) => step.state === 'pending')
    if (pending.length === 0) {
      return taken
    }
    if (!status.recordStore.available) {
      logger.warn('The pending upgrade steps were not run automatically: the lock that keeps two instances apart is kept in the record collection, which cannot be used.')
      return taken
    }

    const one = async (step: UpgradeStepDefinition, ifBusy: 'skip' | 'wait'): Promise<void> => {
      try {
        const result = await runStep(payload, step, { ifBusy, needsLock: true, trigger: 'auto-run' })
        if (result.outcome === 'ran') {
          logger.info(`Upgrade step "${step.id}" (since ${step.sinceVersion}) ran automatically and changed ${result.count} document(s).`)
        } else if (result.outcome === 'busy') {
          logger.info(`Upgrade step "${step.id}" (since ${step.sinceVersion}) is being run by another instance; it was not started here.`)
        } else {
          logger.info(`Upgrade step "${step.id}" (since ${step.sinceVersion}) was run by another instance while this one waited.`)
        }
      } catch (error) {
        logger.error(
          `Upgrade step "${step.id}" (since ${step.sinceVersion}) failed when it was run automatically: ${messageOf(error)}. ` +
            `It stays pending; see ${options.guide}.`,
        )
      }
    }

    const first: UpgradeStepDefinition[] = []
    const later: UpgradeStepDefinition[] = []
    for (const { id } of pending) {
      const step = find(id)
      if (!step) {
        continue
      }
      if (!step.safeWhileOldInstancesRun) {
        logger.warn(
          `Upgrade step "${step.id}" (since ${step.sinceVersion}) is not run automatically: it must not run while instances of the version ` +
            `before ${step.sinceVersion} still serve requests. Run ${callOf(step)} from ${options.packageName} once they are gone; see ${options.guide}.`,
        )
        taken.add(step.id)
        continue
      }
      taken.add(step.id)
      ;(step.beforeServing ? first : later).push(step)
    }

    const beforeServing = (async () => {
      for (const step of first) {
        await one(step, 'wait')
      }
    })()
    // Not awaited: these go on after the start, behind the steps above.
    void beforeServing.then(async () => {
      for (const step of later) {
        await one(step, 'skip')
      }
    })
    if (first.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const inTime = await Promise.race([
        beforeServing.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), upgradeStepRunTimes.startWaitMs)
          timer.unref?.()
        }),
      ])
      clearTimeout(timer)
      if (!inTime) {
        logger.warn(
          `The upgrade step(s) ${first.map((step) => `"${step.id}"`).join(', ')} should run before this version serves requests and did not end within ` +
            `${Math.round(upgradeStepRunTimes.startWaitMs / 1000)} seconds. The application starts, and the run goes on in the background.`,
        )
      }
    }
    return taken
  }

  return { autoRun, find, getStatus, noteFreshInstall, run, runStep, start, warnAboutPending }
}

/** What {@link createUpgradeSteps} returns. */
export type UpgradeSteps = ReturnType<typeof createUpgradeSteps>
