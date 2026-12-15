import { lexicalEditor } from '@payloadcms/richtext-lexical'
import os from 'os'
import path from 'path'
import { buildConfig } from 'payload'
import sharp from 'sharp'
import { fileURLToPath } from 'url'

import { databaseAdapter } from './helpers/databaseAdapter'
import { staffUsers, withStaffWrites } from './helpers/staffAccess'
import { testEmailAdapter } from './helpers/testEmailAdapter'
import { seed } from './seed'
import { defineInvoicePdf } from '../src/exports/pdf'
import { billingPlugin } from '../src/plugin'
import { testProvider } from '../src/providers/test'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

export const vitestSqlitePath = () =>
  path.join(os.tmpdir(), `payload-billing-${process.pid}.sqlite`)

const resolveSqliteUrl = () => {
  // Under vitest every spec file boots this config against the same on-disk database from
  // its own worker process, so parallel workers race on payload.sqlite (SQLITE_BUSY). Give
  // each process its own throwaway file in the OS temp dir; `pnpm dev` (no VITEST env) keeps
  // the persistent dev/payload.sqlite that dev/README.md resets by deleting it.
  if (process.env.VITEST) {
    return `file:${vitestSqlitePath()}`
  }
  return `file:${path.resolve(dirname, 'payload.sqlite')}`
}

const buildConfigWithSQLite = () => {
  return buildConfig({
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      // Users with a `role`. The plugin lets nobody create, update or delete billing documents
      // through the API until the host says who may; here that is the role `staff`, which the
      // seeded demo user has.
      staffUsers,
      {
        slug: 'posts',
        fields: [],
      },
      {
        slug: 'media',
        fields: [],
        upload: {
          staticDir: path.resolve(dirname, 'media'),
        },
      },
      // Note: No customers collection - the demo uses direct customerInfo fields on invoices
    ],
    // SQLite unless DATABASE_ADAPTER selects Postgres or MongoDB; then the SQLite file is not used.
    db: databaseAdapter({ name: 'dev', sqliteUrl: resolveSqliteUrl() }),
    editor: lexicalEditor(),
    email: testEmailAdapter,
    onInit: async (payload) => {
      await seed(payload)
    },
    plugins: [
      billingPlugin({
        // Invoice PDFs at /api/invoices/:id/pdf, so the demo app's build and server cover
        // the lazily loaded pdfmake.
        invoicePdf: defineInvoicePdf({
          footer: 'Demo Studio B.V. · Registration no. 12345678',
          seller: {
            name: 'Demo Studio B.V.',
            address: ['Examplestreet 1', '1000 AA Amsterdam', 'Netherlands'],
            registrationNumber: '12345678',
            taxId: 'NL000000000B01',
          },
        }),
        providers: [
          testProvider({
            enabled: true,
            testModeIndicators: {
              showWarningBanners: true,
              showTestBadges: true,
              consoleWarnings: true
            },
            customUiRoute: '/test-payment',
          })
        ],
        // Staff see the upgrade steps in the admin panel, at /admin/billing-upgrade-steps, and
        // can run the pending ones there. Without `access` nobody can, and steps are run from a
        // migration file or a script.
        upgradeSteps: { access: ({ req }) => req.user?.role === 'staff' },
        // Two tax categories, so that an invoice made in the admin panel can name one on a
        // line and have its tax calculated.
        tax: {
          categories: {
            reduced: { label: 'VAT 9%', rate: 9 },
            standard: { label: 'VAT 21%', rate: 21 },
          },
        },
        // Staff may create, update and delete payments, invoices and refunds in the admin panel
        // and over REST and GraphQL. Without `access` the three collections are read-only there.
        collections: withStaffWrites({
          payments: 'payments',
          invoices: {
            slug: 'invoices',
            // Use extend to add custom fields and hooks to the invoice collection
            extend: (config) => ({
              ...config,
              fields: [
                ...(config.fields || []),
                // Add a custom message field to invoices
                {
                  name: 'customMessage',
                  type: 'textarea',
                  admin: {
                    description: 'Custom message from the payment (auto-populated)',
                  },
                },
              ],
              hooks: {
                ...config.hooks,
                beforeChange: [
                  ...(config.hooks?.beforeChange || []),
                  // Hook to copy the message from payment metadata to invoice
                  async ({ data, req, operation }) => {
                    // Only run on create operations
                    if (operation === 'create' && data.payment) {
                      try {
                        // Fetch the related payment
                        const payment = await req.payload.findByID({
                          collection: 'payments',
                          id: typeof data.payment === 'object' ? data.payment.id : data.payment,
                        })

                        // Copy the custom message from payment metadata to invoice
                        if (
                          payment?.metadata &&
                          typeof payment.metadata === 'object' &&
                          'customMessage' in payment.metadata &&
                          payment.metadata.customMessage
                        ) {
                          data.customMessage = payment.metadata.customMessage as string
                        }
                      } catch (error) {
                        // Log error but don't fail the invoice creation
                        req.payload.logger.error({ err: error }, 'Failed to copy custom message to invoice')
                      }
                    }
                    return data
                  },
                ],
              },
            }),
          },
          refunds: 'refunds',
        }),
        // Note: No customerRelationSlug or customerInfoExtractor configured
        // This allows the demo to work without a customer collection
        // Invoices will use the direct customerInfo and billingAddress fields
      }),
    ],
    secret: process.env.PAYLOAD_SECRET || 'test-secret_key',
    sharp,
    typescript: {
      // Payload would otherwise rewrite payload-types.ts whenever it starts outside production,
      // test runs included, and with the ids of whichever database that run uses (strings on
      // MongoDB, numbers on SQL). The file is refreshed on purpose with `pnpm generate:types`.
      autoGenerate: false,
      outputFile: path.resolve(dirname, 'payload-types.ts'),
    },
  })
}

export default buildConfigWithSQLite()
