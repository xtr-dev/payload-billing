// The code examples of docs/invoice-pdf.md, compiled by `pnpm typecheck` as a host would
// compile them: against generated types (the demo app's, in dev/payload-types.ts, where an
// invoice's `number` is `string | null | undefined`) and through the two files that are the
// package's entry points `.` and `./pdf`. An example that does not compile for a host fails
// the type check here.
//
// Nothing imports this file and it is never run. Each block is the page's example, character
// for character apart from white space; dev/invoice-pdf.spec.ts compares the two, so an example
// cannot change on the page without changing here. Two examples name things only a host has (a
// `company` global, a `deposits` collection); what stands in for those is listed in that test.
import type { Payload, PayloadRequest, SendEmailOptions } from 'payload'

// '@xtr-dev/payload-billing' and '@xtr-dev/payload-billing/pdf' on the page.
import { defaultInvoicePdfTemplate, defineInvoicePdf, renderInvoicePdf } from '../src/exports/pdf'
import { billingPlugin } from '../src/index'

/**
 * `mailingPlugin` of `@xtr-dev/payload-mailing`, which is not a dependency of this package,
 * reduced to the option the page's recipe uses. The signature of `beforeSend` is the one of
 * `@xtr-dev/payload-mailing` 0.14.1.
 */
const mailingPlugin = (options: {
  beforeSend: (
    options: SendEmailOptions,
    email: { variables?: unknown },
    context: { payload: Payload; req?: PayloadRequest },
  ) => Promise<SendEmailOptions> | SendEmailOptions
}) => options

/** Stands in for `payload.findGlobal` with a host's `company` global, which the demo app does not have. */
declare const findCompanyGlobal: (
  payload: Payload,
  args: { req: PayloadRequest; slug: 'company' },
) => Promise<{ city: string; legalName: string; postalCode: string; street: string; vatNumber: string }>

// Turn it on
billingPlugin({
  invoicePdf: defineInvoicePdf({
    seller: {
      name: 'Example Studio B.V.',
      address: ['Examplestreet 1', '1000 AA Amsterdam', 'Netherlands'],
      registrationNumber: '12345678',
      taxId: 'NL000000000B01',
      bank: { iban: 'NL00 BANK 0000 0000 00', bic: 'BANKNL2A' },
    },
    footer: 'Example Studio B.V. · Registration no. 12345678',
    notes: 'Please pay within 30 days and mention the invoice number.',
  }),
})

// The function
export const theFunction = async (payload: Payload, invoiceId: number) => {
  const invoice = await payload.findByID({ collection: 'invoices', id: invoiceId, depth: 0 })
  const pdf = await renderInvoicePdf({ payload, id: invoice.id }) // a Buffer
  return pdf
}

// The function, in a route that serves the PDF to its caller
export const aRouteOfYourOwn = async (req: PayloadRequest, id: number | string) => {
  // a route of your own, for example a Payload endpoint handler with `req`
  const pdf = await renderInvoicePdf({ req, id, overrideAccess: false })
  return pdf
}

// Limits
billingPlugin({
  invoicePdf: defineInvoicePdf({
    limits: { lines: 200, characters: 50_000, charactersPerText: 5_000 },
  }),
})

// Many requests at once
billingPlugin({
  invoicePdf: defineInvoicePdf({
    queue: { waiting: 50, perRequester: 10 },
  }),
})

// Seller details from a global
billingPlugin({
  invoicePdf: defineInvoicePdf({
    seller: async ({ payload, req }) => {
      const company = await findCompanyGlobal(payload, { slug: 'company', req })
      return {
        name: company.legalName,
        address: [company.street, `${company.postalCode} ${company.city}`],
        taxId: company.vatNumber,
      }
    },
  }),
})

// Labels
billingPlugin({
  invoicePdf: defineInvoicePdf({
    locale: 'nl-NL',
    labels: {
      invoice: 'Factuur',
      billTo: 'Factuuradres',
      number: 'Factuurnummer',
      issueDate: 'Factuurdatum',
      dueDate: 'Vervaldatum',
      subtotal: 'Subtotaal',
      subtotalIncludingTax: 'Subtotaal incl. btw',
      total: 'Totaal',
      taxOn: '{label} over {net}',
      page: 'Pagina {page} van {pages}',
      statuses: { open: 'Openstaand', paid: 'Betaald' },
    },
  }),
})

// Fonts
billingPlugin({
  invoicePdf: defineInvoicePdf({
    font: 'NotoSansJP',
    fonts: {
      NotoSansJP: {
        normal: '/app/fonts/NotoSansJP-Regular.ttf',
        bold: '/app/fonts/NotoSansJP-Bold.ttf',
        italics: '/app/fonts/NotoSansJP-Regular.ttf',
        bolditalics: '/app/fonts/NotoSansJP-Bold.ttf',
      },
    },
  }),
})

// Change the document in a hook: add a paragraph
billingPlugin({
  invoicePdf: defineInvoicePdf({
    hooks: {
      beforeRender: [
        ({ sections, view }) => {
          sections.remarks?.stack.push({
            margin: [0, 0, 0, 10],
            text: `Questions about invoice ${view.number}? Mail billing@example.com.`,
          })
        },
      ],
    },
  }),
})

// Change the document in a hook: add a column, and add a line to the totals
billingPlugin({
  invoicePdf: defineInvoicePdf({
    hooks: {
      beforeRender: [
        // one entry of hooks.beforeRender
        ({ sections }) => {
          const table = sections.lines!.table
          ;(table.widths as string[]).unshift('auto')
          table.body.forEach((row, index) => {
            row.unshift(index === 0 ? { text: 'Pos.', bold: true, fontSize: 8 } : String(index))
          })
        },
        // one entry of hooks.beforeRender
        async ({ format, invoice, req, sections, view }) => {
          const { docs } = await req.payload.find({
            collection: 'payments', // stands in for a collection of your own
            where: { invoice: { equals: invoice.id } },
            req,
          })
          const deposit = docs.reduce((sum, doc) => sum + doc.amount, 0)
          sections.totals!.table.body.push(
            ['Deposit received', { text: format.money(-deposit), alignment: 'right' }],
            [
              { text: 'Still to pay', bold: true },
              { text: format.money(view.amount - deposit), alignment: 'right', bold: true },
            ],
          )
        },
      ],
    },
  }),
})

// Replace the template
billingPlugin({
  invoicePdf: defineInvoicePdf({
    template: ({ format, view }) => ({
      content: [
        { text: `Receipt ${view.number}`, fontSize: 18 },
        ...view.lines.map((line) => `${line.quantity} × ${line.description}: ${format.money(line.totalAmount)}`),
        { text: `Total ${format.money(view.amount)}`, bold: true },
      ],
      defaultStyle: { font: 'Roboto' },
    }),
  }),
})

// Replace the template, starting from the default one
billingPlugin({
  invoicePdf: defineInvoicePdf({
    template: (args) => {
      const { definition, sections } = defaultInvoicePdfTemplate(args)
      sections.header.columns.reverse() // seller on the left
      return { ...definition, watermark: { text: 'COPY', opacity: 0.08 } }
    },
  }),
})

// Attach the PDF to an email
mailingPlugin({
  beforeSend: async (options, email, { payload }) => {
    const invoiceId = (email.variables as { invoiceId?: string } | undefined)?.invoiceId
    if (!invoiceId) {
      return options
    }
    const invoice = await payload.findByID({ collection: 'invoices', id: invoiceId, depth: 0 })
    return {
      ...options,
      attachments: [
        ...(options.attachments ?? []),
        {
          filename: `invoice-${invoice.number}.pdf`,
          content: await renderInvoicePdf({ payload, invoice }),
          contentType: 'application/pdf',
        },
      ],
    }
  },
})
