// How the host of the upgrade test adds the plugin to its Payload config. Both the old
// version and the build load this file, so it uses only what both export.
import { billingPlugin, testProvider } from '@xtr-dev/payload-billing'

// The plugin's own log lines would bury the output of the test.
process.env.PAYLOAD_BILLING_LOG_LEVEL ??= 'error'

export default ({ variant }) => ({
  plugins: [
    billingPlugin({
      // The host lets its users update invoices through the API, which the build refuses
      // until the host says so and 0.16.0 allowed by default. The assertions save invoices
      // as a signed-in user. Written as a function of its own, because the old version does
      // not export `isAdminCollectionUser`.
      collections: { invoices: { access: { update: ({ req }) => req.user?.collection === 'users' } } },
      // The assertions about issued invoices start a second Payload with the lock on.
      ...(variant === 'lock-totals' ? { invoices: { lockTotals: 'issued' } } : {}),
      providers: [testProvider({ allowInProduction: true, enabled: true })],
    }),
  ],
})
