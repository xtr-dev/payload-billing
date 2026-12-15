import type { AdminViewServerProps, Payload, PayloadRequest, TypedUser } from 'payload'

import { DefaultTemplate } from '@payloadcms/next/templates'
import { createLocalReq } from 'payload'
import React from 'react'

import type { UpgradeSteps } from '../engine'
import type { UpgradeStepsAccess } from '../endpoints'

import { UpgradeStepsPanel } from './Panel'

/**
 * The server side of the admin view of the upgrade steps: a page inside the admin panel that
 * lists every step with its status and lets an allowed user run the pending ones, and a
 * notice for the dashboard that points to it while something is pending.
 *
 * Both are server components. They ask the access function themselves and hand the browser
 * nothing about the steps for a user it refuses. The run itself goes through the endpoints,
 * which ask the function again.
 *
 * A plugin wraps the two components with its own engine, access function and wording, and
 * exports the wrappers from an entry point that the import map of the host can name.
 */

/** What a plugin binds into the components. */
export interface UpgradeStepsAdminBinding {
  /** Who may see the status and run steps. */
  access: UpgradeStepsAccess
  /** The path of the status endpoint below the API route. */
  endpointPath: string
  /** What a user reads who is not allowed: which option of which plugin opens the page. */
  howToAllow: string
  /** The name of the plugin's package, for the heading. */
  packageName: string
  upgradeSteps: UpgradeSteps
  /** The path of the view below the admin route. */
  viewPath: string
}

const isAllowed = async (access: UpgradeStepsAccess, req: PayloadRequest): Promise<boolean> => {
  if (!req.user) {
    return false
  }
  try {
    return (await access({ req })) === true
  } catch (error) {
    req.payload.logger.error({ err: error }, 'The access function of the upgrade steps threw; the page was not shown')
    return false
  }
}

const page: React.CSSProperties = { paddingBottom: 48, paddingTop: 24 }

/** The page that lists the steps. Rendered inside the admin panel's own template. */
export const UpgradeStepsView = async ({
  binding,
  initPageResult,
  params,
  searchParams,
}: { binding: UpgradeStepsAdminBinding } & AdminViewServerProps): Promise<React.ReactElement> => {
  const { locale, permissions, req, visibleEntities } = initPageResult
  const allowed = await isAllowed(binding.access, req)
  const status = allowed ? await binding.upgradeSteps.getStatus(req.payload) : undefined
  return (
    <DefaultTemplate
      i18n={req.i18n}
      locale={locale}
      params={params}
      payload={req.payload}
      permissions={permissions}
      req={req}
      searchParams={searchParams}
      user={req.user ?? undefined}
      visibleEntities={visibleEntities}
    >
      <div className="gutter gutter--left gutter--right" style={page}>
        <h1 style={{ marginBottom: 8 }}>Upgrade steps</h1>
        <p style={{ color: 'var(--theme-elevation-600)', marginBottom: 24, maxWidth: 720 }}>
          One-off changes to stored data that a new version of {binding.packageName} asks for. Whether a step is needed is read from the data. Each
          step is safe to run twice.
          {status ? ` This is version ${status.version}.` : ''}
        </p>
        {status ? (
          <UpgradeStepsPanel endpoint={`${req.payload.config.routes.api}${binding.endpointPath}`} initialStatus={status} />
        ) : (
          <p data-upgrade-steps-closed style={{ maxWidth: 720 }}>
            This page is not open to you. {binding.howToAllow}
          </p>
        )}
      </div>
    </DefaultTemplate>
  )
}

/**
 * A notice for the top of the dashboard: shown to a user who may run steps while a step is
 * pending or needs attention, and to nobody otherwise.
 */
export const UpgradeStepsBanner = async ({
  binding,
  payload,
  user,
}: {
  binding: UpgradeStepsAdminBinding
  payload: Payload
  user?: null | TypedUser
}): Promise<null | React.ReactElement> => {
  if (!user) {
    return null
  }
  // The dashboard hands its components the user, not the request. The access function takes
  // a request, as Payload's own access functions do, so one is made for this user.
  const req = await createLocalReq({ user }, payload)
  if (!(await isAllowed(binding.access, req))) {
    return null
  }
  const { steps } = await binding.upgradeSteps.getStatus(payload)
  const open = steps.filter((step) => step.state === 'pending' || step.state === 'needs-attention')
  if (open.length === 0) {
    return null
  }
  return (
    <div
      data-upgrade-steps-banner
      style={{ border: '1px solid var(--theme-warning-500)', borderRadius: 4, marginBottom: 24, padding: '12px 16px' }}
    >
      {open.length === 1 ? 'One upgrade step' : `${open.length} upgrade steps`} of {binding.packageName} {open.length === 1 ? 'has' : 'have'} work left.{' '}
      <a href={`${payload.config.routes.admin}${binding.viewPath}`}>Open the upgrade steps</a>
    </div>
  )
}
