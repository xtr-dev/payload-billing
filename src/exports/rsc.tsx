// The server components of the admin view of the upgrade steps, bound to this plugin. Payload
// loads them through the host's import map, by the names exported here, when the plugin's
// `upgradeSteps` option turned the view on. This is the only entry point of the package that
// imports React and `@payloadcms/next`.
import type { AdminViewServerProps, Payload, TypedUser } from 'payload'

import type React from 'react'

import type { UpgradeStepsAdminBinding } from '../upgradeSteps/admin/View'

import { upgradeStepsAccess } from '../plugin/index'
import { UPGRADE_STEPS_ENDPOINT_PATH, UPGRADE_STEPS_VIEW_PATH, upgradeSteps } from '../upgrade'
import { UpgradeStepsBanner as Banner, UpgradeStepsView as View } from '../upgradeSteps/admin/View'

const bindingFor = (payload: Payload): UpgradeStepsAdminBinding => {
  const { access, setByHost } = upgradeStepsAccess(payload)
  return {
    access,
    endpointPath: UPGRADE_STEPS_ENDPOINT_PATH,
    howToAllow: setByHost
      ? 'The upgradeSteps.access option of billingPlugin decides who may see and run upgrade steps, and it does not include your account.'
      : 'Nobody can see or run upgrade steps in the admin panel until the upgradeSteps.access option of billingPlugin says who may. ' +
        'Until then they are run from a migration file or a script, as the upgrade notes of @xtr-dev/payload-billing describe.',
    packageName: '@xtr-dev/payload-billing',
    upgradeSteps,
    viewPath: UPGRADE_STEPS_VIEW_PATH,
  }
}

/** The page at `/admin/billing-upgrade-steps`: every upgrade step with its status, and a button to run a pending one. */
export const UpgradeStepsView = (props: AdminViewServerProps): Promise<React.ReactElement> =>
  View({ ...props, binding: bindingFor(props.initPageResult.req.payload) })

/** The notice on the dashboard that points to the page while a step has work left. */
export const UpgradeStepsBanner = (props: { payload: Payload; user?: null | TypedUser }): Promise<null | React.ReactElement> =>
  Banner({ binding: bindingFor(props.payload), payload: props.payload, user: props.user })
