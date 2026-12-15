'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'

import type { UpgradeStepsRunResponse } from '../endpoints'
import type { UpgradeStatus, UpgradeStepStatus } from '../types'

/**
 * The list of upgrade steps in the admin view, with the buttons that run them. The one
 * component of the view that runs in the browser: it sends the run request, asks again while
 * a step is running, and shows what each run changed.
 *
 * It decides nothing about who may do what. The server component around it renders it only
 * for a user the access function allows, and the endpoints ask that function again for every
 * request.
 */

interface PanelProps {
  /** The URL of the status endpoint; the run endpoint is `<endpoint>/run`. */
  endpoint: string
  /** The status as the server read it when it rendered the page. */
  initialStatus: UpgradeStatus
}

/** How often the status is asked again while a step is running, in milliseconds. */
const POLL_MS = 2000

/**
 * A stored time as text that reads the same on the server and in the browser. The time zone
 * of the two can differ, and text that differs between them is a rendering error in React.
 */
const formatTime = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`

const documents = (count: number): string => `${count} document${count === 1 ? '' : 's'}`

const TRIGGERS: Record<string, string> = {
  admin: 'from the admin panel',
  'auto-run': 'automatically at start',
  'fresh-install': 'noted as not needed on a new installation',
  function: 'by a call of its function',
  migration: 'by a migration',
  script: 'by a script',
}

const stateText = (step: UpgradeStepStatus): string => {
  if (step.running) {
    return 'Running'
  }
  switch (step.state) {
    case 'done':
      return 'Done'
    case 'needs-attention':
      return `Needs attention: ${documents(step.pending ?? 0)} that the step cannot change`
    case 'not-needed':
      return 'Not needed'
    case 'pending':
      if (step.pending === null) {
        return 'Pending: has not run on this database'
      }
      return `Pending: ${documents(step.pending)}${step.unchangeable > 0 ? `, of which the step cannot change ${step.unchangeable}` : ''}`
    default:
      return 'Unknown'
  }
}

const STATE_COLORS: Record<string, string> = {
  done: 'var(--theme-success-500)',
  'needs-attention': 'var(--theme-warning-500)',
  'not-needed': 'var(--theme-elevation-500)',
  pending: 'var(--theme-warning-500)',
  unknown: 'var(--theme-elevation-500)',
}

const cell: React.CSSProperties = { borderBottom: '1px solid var(--theme-elevation-150)', padding: '12px 16px 12px 0', textAlign: 'left', verticalAlign: 'top' }

const muted: React.CSSProperties = { color: 'var(--theme-elevation-600)', margin: '4px 0 0' }

export const UpgradeStepsPanel: React.FC<PanelProps> = ({ endpoint, initialStatus }) => {
  const [status, setStatus] = useState(initialStatus)
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<null | string>(null)
  /** What the last run of each step came to, in words, by step id. */
  const [outcomes, setOutcomes] = useState<Record<string, string>>({})
  /** The steps this page started that were still running when the request was answered. */
  const watched = useRef(new Set<string>())

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(endpoint, { credentials: 'include' })
      if (response.ok) {
        setStatus((await response.json()) as UpgradeStatus)
      }
    } catch {
      // The next poll tries again.
    }
  }, [endpoint])

  const anyRunning = status.steps.some((step) => step.running)

  // The status is asked again while a run request is open as well: the request can stay open
  // for seconds, and the lock of the step it runs shows in the status at once, so the row
  // says "Running" in the meantime.
  useEffect(() => {
    if (!anyRunning && !sending) {
      return
    }
    const timer = setInterval(() => void refresh(), POLL_MS)
    return () => clearInterval(timer)
  }, [anyRunning, refresh, sending])

  // A step that went on in the background has ended once the status no longer shows it as
  // running. What it changed is in its record by then.
  useEffect(() => {
    const ended = status.steps.filter((step) => watched.current.has(step.id) && !step.running)
    if (ended.length === 0) {
      return
    }
    setOutcomes((current) => {
      const next = { ...current }
      for (const step of ended) {
        watched.current.delete(step.id)
        next[step.id] = step.lastError ? `Failed: ${step.lastError.message}` : `Changed ${documents(step.lastRun?.count ?? 0)}`
      }
      return next
    })
  }, [status])

  const run = async (steps: UpgradeStepStatus[], all: boolean) => {
    const unsafe = steps.filter((step) => !step.safeWhileOldInstancesRun)
    const question =
      (all ? `Run the ${steps.length} pending upgrade steps?` : `Run upgrade step "${steps[0].id}"?`) +
      ' This changes stored documents and cannot be undone from here.' +
      (unsafe.length > 0
        ? ` Only go on when no instance of an older version of the plugin is running: ${unsafe.map((step) => `"${step.id}"`).join(', ')} must not run next to one.`
        : '')
    if (!window.confirm(question)) {
      return
    }
    setSending(true)
    setFailure(null)
    try {
      const response = await fetch(`${endpoint}/run`, {
        body: JSON.stringify(all ? {} : { ids: steps.map((step) => step.id) }),
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
      const body = (await response.json()) as { errors?: { message: string }[] } & Partial<UpgradeStepsRunResponse>
      if (body.status) {
        setStatus(body.status)
      } else {
        await refresh()
      }
      if (!response.ok) {
        setFailure(body.errors?.[0]?.message ?? `The server answered ${response.status}.`)
        return
      }
      const next: Record<string, string> = {}
      for (const result of body.results ?? []) {
        if (result.outcome === 'running') {
          watched.current.add(result.id)
          next[result.id] = 'Still running. This page follows it.'
        } else if (result.outcome === 'ran') {
          next[result.id] = `Changed ${documents(result.count)}`
        } else if (result.outcome === 'skipped') {
          next[result.id] = 'Nothing was left to do'
        } else if (result.outcome === 'busy') {
          next[result.id] = 'Not started: another run of this step is in progress'
        } else if (result.outcome === 'failed') {
          next[result.id] = `Failed: ${result.error ?? 'see the server log'}`
        } else {
          next[result.id] = 'Not run, because a step before it failed'
        }
      }
      setOutcomes((current) => ({ ...current, ...next }))
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setSending(false)
    }
  }

  const runnable = status.steps.filter((step) => step.state === 'pending' && !step.running)
  const disabled = sending || !status.recordStore.available

  return (
    <div data-upgrade-steps>
      {!status.recordStore.available && (
        <p role="alert" style={{ border: '1px solid var(--theme-warning-500)', borderRadius: 4, padding: 12 }}>
          {status.recordStore.message} Steps cannot be run from here until then.
        </p>
      )}
      {failure && (
        <p role="alert" style={{ border: '1px solid var(--theme-error-500)', borderRadius: 4, padding: 12 }}>
          {failure}
        </p>
      )}
      {runnable.length > 1 && (
        <p>
          <button className="btn btn--style-primary btn--size-small" disabled={disabled} onClick={() => void run(runnable, true)} type="button">
            Run the {runnable.length} pending steps
          </button>
        </p>
      )}
      <table style={{ borderCollapse: 'collapse', width: '100%' }}>
        <thead>
          <tr>
            <th style={cell}>Step</th>
            <th style={cell}>Since</th>
            <th style={cell}>Status</th>
            <th style={cell}>Last run</th>
            <th style={cell}>Action</th>
          </tr>
        </thead>
        <tbody>
          {status.steps.map((step) => (
            <tr data-state={step.state} data-step={step.id} key={step.id}>
              <td style={cell}>
                <strong>{step.id}</strong>
                <p style={muted}>{step.description}</p>
                {step.beforeServing && <p style={muted}>Should run before this version serves requests.</p>}
                {!step.safeWhileOldInstancesRun && <p style={muted}>Must not run while instances of an older version are still running.</p>}
              </td>
              <td style={cell}>{step.sinceVersion}</td>
              <td style={cell}>
                <span data-status style={{ color: step.running ? 'var(--theme-elevation-800)' : STATE_COLORS[step.state], fontWeight: 600 }}>
                  {stateText(step)}
                </span>
                {step.decide && <p style={muted}>{step.decide}.</p>}
                {step.reason && <p style={muted}>{step.reason}</p>}
                {step.lastError && <p style={muted}>The last run failed: {step.lastError.message}</p>}
              </td>
              <td style={cell}>
                {step.lastRun ? (
                  <>
                    {formatTime(step.lastRun.at)}
                    <p style={muted}>
                      {step.lastRun.by === 'fresh-install' ? TRIGGERS[step.lastRun.by] : `${documents(step.lastRun.count)} changed, ${TRIGGERS[step.lastRun.by] ?? step.lastRun.by}`}
                      {step.lastRun.user ? ` (${step.lastRun.user})` : ''}
                      {step.lastRun.version ? `, version ${step.lastRun.version}` : ''}
                    </p>
                  </>
                ) : (
                  'No run recorded'
                )}
              </td>
              <td style={{ ...cell, paddingRight: 0, textAlign: 'right' }}>
                {step.state === 'pending' && !step.running && (
                  <button className="btn btn--style-secondary btn--size-small" disabled={disabled} onClick={() => void run([step], false)} style={{ margin: 0 }} type="button">
                    Run
                  </button>
                )}
                {outcomes[step.id] && (
                  <p data-outcome style={muted}>
                    {outcomes[step.id]}
                  </p>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
