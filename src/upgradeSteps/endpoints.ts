import type { Endpoint, PayloadRequest } from 'payload'

import type { UpgradeSteps, UpgradeStepReport } from './engine'
import type { UpgradeStatus, UpgradeStepDefinition } from './types'

import { UpgradeRecordStoreUnavailableError, upgradeStepRunTimes } from './engine'

/**
 * Who may see the status of the upgrade steps and run them through the endpoints and the
 * admin view. Asked on the server for every request, with the request; the view is never
 * trusted.
 */
export type UpgradeStepsAccess = (args: { req: PayloadRequest }) => boolean | Promise<boolean>

/** The answer of the run endpoint. */
export interface UpgradeStepsRunResponse {
  /**
   * `true` when every step this request started has ended. `false` when the request stopped
   * waiting: the steps go on in the background of the server process, and the status endpoint
   * says when they are done (`running`) and what they changed (`lastRun`).
   */
  done: boolean
  /** What became of each step. `running` is a step that was started and has not ended yet. */
  results: (Omit<UpgradeStepReport, 'outcome'> & { outcome: 'running' | UpgradeStepReport['outcome'] })[]
  status: UpgradeStatus
}

const json = (body: unknown, status: number): Response => Response.json(body, { status })

const refused = (message: string, status: number): Response => json({ errors: [{ message }] }, status)

/**
 * Answers a request that may not use the endpoints, or returns `undefined` for one that may.
 *
 * The user is the one Payload found for the request, by its own rules: a session cookie is
 * only accepted from an origin in the `csrf` list of the Payload config (when the list is not
 * empty), and browsers do not send the cookie with a POST from another site. A request
 * without a user is refused before the host's function is asked, so that function never has
 * to think about anonymous callers.
 */
const refuse = async (req: PayloadRequest, access: UpgradeStepsAccess): Promise<Response | undefined> => {
  if (!req.user) {
    return refused('You must be signed in to see or run upgrade steps.', 401)
  }
  let allowed = false
  try {
    allowed = (await access({ req })) === true
  } catch (error) {
    req.payload.logger.error({ err: error }, 'The access function of the upgrade steps threw; the request was refused')
  }
  return allowed ? undefined : refused('You are not allowed to see or run upgrade steps.', 403)
}

/** The `ids` of a run request: `undefined` for a request without them, `null` for ids that are not a list of text. */
const idsOf = async (req: PayloadRequest): Promise<null | string[] | undefined> => {
  let body: unknown
  try {
    body = typeof req.json === 'function' ? await req.json() : undefined
  } catch {
    // No body, or one that is not JSON: a request for every pending step.
    body = undefined
  }
  const ids = (body as { ids?: unknown } | null | undefined)?.ids
  if (ids === undefined || ids === null) {
    return undefined
  }
  return Array.isArray(ids) && ids.every((id): id is string => typeof id === 'string') ? ids : null
}

/**
 * The two endpoints behind the admin view, for a plugin to add to the Payload config:
 *
 * - `GET <path>` answers with the status of every step.
 * - `POST <path>/run` runs steps: the ones named in `ids` of the JSON body, or without `ids`
 *   every step that is pending. It answers 409 when every step it was asked for has another
 *   run in progress, and 503 when the record collection, which holds the lock, cannot be
 *   used.
 *
 * A run does not keep the request open for longer than `upgradeStepRunTimes.requestWaitMs`,
 * so that no proxy in front of the server cuts it off. Steps that take longer go on in the
 * background of the server process; the answer then has `done: false`, and the status
 * endpoint shows them as `running` until they have ended. On a platform that freezes the
 * process once the response is sent, such a step stops with it: its lock expires, the step
 * stays pending, and a migration file or a script is the way to run it.
 */
export const createUpgradeStepsEndpoints = ({
  access,
  path,
  upgradeSteps,
}: {
  access: UpgradeStepsAccess
  /** The path of the status endpoint below the API route, for example `/payload-billing/upgrade-steps`. */
  path: string
  upgradeSteps: UpgradeSteps
}): Omit<Endpoint, 'root'>[] => [
  {
    handler: async (req) => (await refuse(req, access)) ?? json(await upgradeSteps.getStatus(req.payload), 200),
    method: 'get',
    path,
  },
  {
    handler: async (req) => {
      const refusal = await refuse(req, access)
      if (refusal) {
        return refusal
      }
      const ids = await idsOf(req)
      if (ids === null) {
        return refused('ids must be a list of step ids.', 400)
      }
      const unknown = (ids ?? []).filter((id) => !upgradeSteps.find(id))
      if (unknown.length > 0) {
        return refused(`Unknown upgrade step(s) ${unknown.map((id) => `"${id}"`).join(', ')}.`, 400)
      }
      let steps: UpgradeStepDefinition[]
      if (ids) {
        steps = ids.map((id) => upgradeSteps.find(id)!)
      } else {
        const { pendingSteps } = await upgradeSteps.getStatus(req.payload)
        steps = pendingSteps.map((id) => upgradeSteps.find(id)!)
      }
      if (steps.length === 0) {
        return json({ done: true, results: [], status: await upgradeSteps.getStatus(req.payload) } satisfies UpgradeStepsRunResponse, 200)
      }

      let started: Awaited<ReturnType<UpgradeSteps['start']>>
      try {
        started = await upgradeSteps.start(req.payload, steps, { trigger: 'admin', user: `${req.user!.collection}:${String(req.user!.id)}` })
      } catch (error) {
        if (error instanceof UpgradeRecordStoreUnavailableError) {
          return refused(error.message, 503)
        }
        throw error
      }
      if (started.steps.every((step) => step.outcome === 'busy')) {
        return json(
          {
            errors: [
              {
                message:
                  started.steps.length === 1
                    ? `A run of upgrade step "${started.steps[0].id}" is in progress. Nothing was started.`
                    : 'A run of each of these upgrade steps is in progress. Nothing was started.',
              },
            ],
            results: started.steps.map((step) => ({ id: step.id, count: 0, outcome: 'busy' as const })),
          },
          409,
        )
      }

      let timer: ReturnType<typeof setTimeout> | undefined
      const reports = await Promise.race([
        started.done,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), upgradeStepRunTimes.requestWaitMs)
          timer.unref?.()
        }),
      ])
      clearTimeout(timer)
      const status = await upgradeSteps.getStatus(req.payload)
      if (reports) {
        return json({ done: true, results: reports, status } satisfies UpgradeStepsRunResponse, 200)
      }
      const results = started.steps.map((step) => ({ id: step.id, count: 0, outcome: step.outcome === 'busy' ? ('busy' as const) : ('running' as const) }))
      return json({ done: false, results, status } satisfies UpgradeStepsRunResponse, 202)
    },
    method: 'post',
    path: `${path}/run`,
  },
]
