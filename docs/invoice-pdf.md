# Invoice PDFs

The plugin can render an invoice as a PDF: through an endpoint for whoever may read the invoice,
and through a function for your own code (an email attachment, a job). It is off until you set
the `invoicePdf` option.

The PDFs are made with [pdfmake](https://pdfmake.github.io/docs/), on the server, without a
browser. This page is about `@xtr-dev/payload-billing`'s side of it; for what a document
definition can hold, see pdfmake's documentation.

## Turn it on

Install pdfmake in your project. It is an optional peer dependency of the plugin, version 0.3.14
or newer:

```bash
pnpm add pdfmake
pnpm add -D @types/pdfmake
```

pdfmake ships no types of its own. `@types/pdfmake` has them, and the types of the hooks and
templates on this page are built on them.

Then set the option. Everything for PDFs is imported from `@xtr-dev/payload-billing/pdf`:

```typescript
import { billingPlugin } from '@xtr-dev/payload-billing'
import { defineInvoicePdf } from '@xtr-dev/payload-billing/pdf'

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
```

`defineInvoicePdf` returns the object you give it. It is there for the types: it checks the
options and gives the arguments of hooks and templates their types, so the examples on this page
need no annotations. `billingPlugin` itself accepts any object for `invoicePdf`, because the
main entry's types leave pdfmake out: a project that renders no PDFs type-checks without
`@types/pdfmake`.

`invoicePdf: true` works too and gives an invoice without a seller block.

pdfmake is loaded when the first PDF is rendered, not when Payload starts. If it is not installed,
that render fails with `Invoice PDFs need the "pdfmake" package, which is not installed.`: the
endpoint answers 501 with that message, and `renderInvoicePdf` throws it as an `APIError` with
`status: 501`.

## Get a PDF

### The endpoint

```
GET /api/invoices/:id/pdf
```

The path follows the invoices collection's slug. The answer has `Content-Type: application/pdf`,
a file name (`invoice-INV-2026-0001.pdf`) and `Cache-Control: private, no-store`. Add
`?download=1` (or just `?download`) to make the browser save the file instead of showing it.
`?download=0` and `?download=false` show it, like leaving the parameter out.

The endpoint reads the invoice as the requesting user, with the `read` access of the invoices
collection, and answers what `GET /api/invoices/:id` answers for that user:

| Who asks | Answer |
|---|---|
| A user who may read the invoice | 200 and the PDF |
| A user whose `read` access leaves this invoice out | 404, the same body as for an id that does not exist |
| A user who may read no invoices, or nobody (with the default access) | 403 |
| A user who may read the invoice, but the invoice cannot be rendered | 422 with the reason, see [Invoices that are not rendered](#invoices-that-are-not-rendered) |

An invoice in the trash (a collection with Payload's `trash` option) answers 404, also with
`?trash=true` and also for a user who can read it in the trash. Restore it to get its PDF.

So set `collections.invoices.access.read` before customers use it, see
[Access control](./configuration.md#access-control). `endpoint: false` removes the endpoint and
leaves the function.

### The function

```typescript
import { renderInvoicePdf } from '@xtr-dev/payload-billing/pdf'

const pdf = await renderInvoicePdf({ payload, id: invoice.id }) // a Buffer
```

| Argument | |
|---|---|
| `payload` or `req` | One of them. Pass `req` when you have one: the invoice is then read in the request's transaction, and the hooks and option functions get that request |
| `id` or `invoice` | The invoice's id, or the document when you already have it (depth 0 is enough). The document can be of your generated `Invoice` type |
| `overrideAccess` | With `id`. `true` by default, like the Local API. `false` reads the invoice as `user` (or `req.user`) and throws Payload's `NotFound` or `Forbidden` like any read |
| `user` | The user for `overrideAccess: false` |
| `overrides` | Options that replace those of `invoicePdf` for this one render, for example `{ locale: 'nl-NL' }`. Each option given here replaces the plugin's option of that name as a whole: `labels` and `hooks` given here are not merged with the plugin's. `notes` given here is printed in place of the invoice's `customerNotes`, see [Text for the customer](#text-for-the-customer) |

> **`renderInvoicePdf` checks no access unless you ask it to.** Like the Local API it reads the
> invoice with `overrideAccess: true` by default. Passing `req` or `user` does not change that:
> `renderInvoicePdf({ req, id })` renders any invoice for any caller, and so does a document you
> pass as `invoice`. In a route of your own that serves the PDF to the person asking, pass
> `overrideAccess: false`:

```typescript
// a route of your own, for example a Payload endpoint handler with `req`
const pdf = await renderInvoicePdf({ req, id, overrideAccess: false })
```

That reads the invoice as `req.user` with the collection's `read` access and throws Payload's
`NotFound` or `Forbidden` when they may not read it. The plugin's own endpoint does this.

Besides those, the function throws an `APIError` with `status: 422` for an invoice that cannot be
rendered, see below.

### Invoices that are not rendered

The endpoint answers 422, and `renderInvoicePdf` throws an `APIError` with `status: 422`, with a
message that starts with `This invoice cannot be rendered as a PDF:` and names the reason. This
is decided before any option function, template or hook runs.

- **A field the PDF needs is missing or has the wrong type**: `number`, `currency`, `subtotal`,
  `taxAmount`, `amount`, `items` (at least one), and per line `description`, `quantity` and
  `unitAmount`. The message names the field, for example `"items.0.unitAmount" is missing or is
  not a number`. This is what a customer gets when
  [field-level `read` access](https://payloadcms.com/docs/access-control/fields) hides one of
  these fields from them: no PDF, instead of one that prints `€0.00` where the hidden figure
  belongs. The same goes for `discountAmount`, a line's `totalAmount` and the figures of
  `taxBreakdown` when they are present and not numbers.

  Fields the figures do not depend on may be hidden or missing, and their part of the page is
  then left out: `customerInfo`, `billingAddress`, `customerNotes`, `dueDate`, `paidAt`, `status`.
  Two hidden fields change what is printed without a refusal, so do not hide them on their own:
  without `discountAmount` the discount row is missing and the printed rows do not add up to the
  total, and without `taxBreakdown` the tax is printed as one row instead of a row per rate.
- **The currency is not one `Intl.NumberFormat` knows**, for example a stored `ZZ`.
- **The invoice is over the [limits](#limits)**: too many lines or too much text.

### Limits

A render is synchronous CPU work. While it runs, the Node.js process serves nothing else, and
its time grows with the invoice: one line takes 30 to 60 ms (about 200 ms the first time, when
pdfmake is loaded), 200 lines about 0.1 s, and without a limit a megabyte of line descriptions
took 3.7 s and four megabytes 14.8 s, during which other requests waited. So the plugin does
not render an invoice over these limits:

| `limits` | Default | Counts |
|---|---|---|
| `lines` | 1000 | The invoice's lines (`items`) |
| `characters` | 200,000 | The characters of all texts of the invoice together: number, customer and address fields, the lines' descriptions, tax labels and reasons, and `customerNotes` |
| `charactersPerText` | 20,000 | The characters of any one of those texts, and of the `notes` option's text |

At the defaults the largest invoice that is still rendered took 0.3 s (1000 short lines) to
0.7 s (200,000 characters) on a developer machine. Change them with the `limits` option:

```typescript
invoicePdf: defineInvoicePdf({
  limits: { lines: 200, characters: 50_000, charactersPerText: 5_000 },
}),
```

Each limit is a whole number of 1 or more; the ones you leave out keep their default. The limits
count the stored invoice. They do not count what your `seller`, `footer`, template or hooks add,
and they are not a timeout: a render that has started runs to its end. Nothing is cached, so
every request renders again; put your own rate limit in front of the endpoint if customers can
reach it.

## What the default template prints

- The title, and the seller: logo, name, address, email, phone, website, registration number
  and tax id.
- The customer from `customerInfo` and `billingAddress`, with their tax id.
- The invoice number, the invoice date (`issuedAt`, or `createdAt` for an invoice without one),
  the due date, and the status. An invoice with the status `paid` shows `Paid on` with `paidAt`.
  Any other status is printed as it is (`Void`, `Uncollectible`), also when the invoice has a
  `paidAt` from before it was closed.
- The lines: description, quantity, unit price and amount, and a tax column when a line has a
  rate.
- Subtotal, discount, a row per tax rate from `taxBreakdown` (`VAT 21% on €430.87`), and the
  total. With `pricesIncludeTax` the line prices and the subtotal include tax, so the subtotal
  is labelled `Subtotal incl. tax` (the `subtotalIncludingTax` label), the total comes first and
  the tax rows follow as `Includes …`.
  An invoice without a breakdown shows its `taxAmount` as one row, when it is not 0. That is an
  invoice without rates, and one whose tax total you set yourself.
- The `reason` of each tax category that has one, for example the reverse-charge sentence. It
  comes from the breakdown, or from the lines' `taxReason` on an invoice without a breakdown.
- The invoice's `customerNotes`, or the `notes` option for an invoice without them, and the
  seller's bank details.
- On every page: the `footer` text and `Page 1 of 2`.

A long invoice continues on the next page. The header row of the lines is repeated there, a line
is never split over two pages, and the totals stay together.

### Text for the customer

An invoice has two text fields. `notes` holds internal notes and is never printed.
`customerNotes` is for the customer and is printed under the totals.

The `notes` option of `invoicePdf` is the text for invoices that have no `customerNotes`: payment
terms, a thank-you. When an invoice has `customerNotes`, those are printed and the option is
not. To print both on such an invoice, add the second text in a
[hook](#change-the-document-in-a-hook).

`notes` in the `overrides` of one `renderInvoicePdf` call is different: it is the text you chose
for that render, and it is printed in place of the invoice's `customerNotes`. An override that
gives no text (an empty string, or a function that returns `null`) leaves the `customerNotes`.

Amounts are formatted by `Intl.NumberFormat` for the invoice's currency and the `locale` option,
from the stored whole cents without a floating point division. Currencies without decimals (JPY)
and with three (KWD) print as they should.

## Options

All are optional.

| Option | Default | |
|---|---|---|
| `seller` | none | The seller's details: `name`, `address` (lines), `email`, `phone`, `website`, `registrationNumber`, `taxId`, `bank` (`iban`, `bic`, `name`, `accountHolder`) and `logo`. An object or a function, see [Seller details from a global](#seller-details-from-a-global) |
| `labels` | English | The template's texts, merged over the defaults. See [Labels](#labels) |
| `locale` | `en` | BCP 47 locale for amounts, numbers and dates, see [Locale and time zone](#locale-and-time-zone) |
| `timeZone` | `invoiceNumbers.timeZone`, or `UTC` | IANA time zone the dates are printed in, see [Locale and time zone](#locale-and-time-zone) |
| `limits` | `lines: 1000`, `characters: 200000`, `charactersPerText: 20000` | The largest invoice that is rendered, see [Limits](#limits) |
| `pageSize` | `A4` | `A4` or `LETTER` |
| `colors` | dark slate | `accent`, `text`, `muted` and `line`, as CSS hex values |
| `footer` | none | Text at the bottom of every page. A string or a function of `{ invoice, payload, req }` |
| `notes` | none | Text under the totals of an invoice without `customerNotes`, see [Text for the customer](#text-for-the-customer). A string or a function of `{ invoice, payload, req }` |
| `filename` | `invoice-<number>` | A function of `{ invoice, payload, req }` that returns the download's name without `.pdf`. Characters other than ASCII letters, digits, `.`, `-` and `_` are replaced by `-`, and the name is cut to 100 characters. If the function returns something that is not a string, the default name is used |
| `font`, `fonts` | `Roboto` | See [Fonts](#fonts) |
| `hooks.beforeRender` | none | Functions that change the document, see [Change the document in a hook](#change-the-document-in-a-hook) |
| `template` | the default template | A function that builds the whole document, see [Replace the template](#replace-the-template) |
| `endpoint` | `true` | `false` removes `GET /api/invoices/:id/pdf` |

### Seller details from a global

`seller` can be a function, for details that are edited in the admin panel or differ per tenant.
It gets `{ invoice, payload, req }`:

```typescript
invoicePdf: defineInvoicePdf({
  seller: async ({ payload, req }) => {
    const company = await payload.findGlobal({ slug: 'company', req })
    return {
      name: company.legalName,
      address: [company.street, `${company.postalCode} ${company.city}`],
      taxId: company.vatNumber,
    }
  },
}),
```

The `company` global is yours; the plugin does not add one.

`logo` is a `data:` URL of a PNG or JPEG (`data:image/png;base64,…`), or the absolute path of
such a file on the server. It is scaled to fit 140 by 60 points. A relative path, a `file:` URL
and a web URL are refused, and so is a file or `data:` URL that is not a PNG or JPEG: the render
fails with an error that starts with
`invoicePdf.seller.logo`. The plugin reads the file for each render and hands the image on as a
`data:` URL, which is also what `view.seller.logo` holds in a template or hook.

The seller's values are printed as text. A value that is not a string, for example an object your
function took from stored data, is left out.

### Locale and time zone

`locale` decides how amounts, quantities and dates are written: `€1,234.56` and `Dec 13, 2026`
with `en`, `€ 1.234,56` and `13 dec 2026` with `nl-NL`. It does not translate the labels, see
[Labels](#labels).

Some locales have digits of their own (`ar-EG`, `fa-IR`). The default font has only the digits 0
to 9, so with the default font the plugin always prints those. Set `font` to a
[font of your own](#fonts) and the locale's digits are used. The same goes for letters: a locale
whose currency sign or month names are in a script the font lacks (`ja-JP` writes yen as `￥`,
`ar-KW` writes the dinar in Arabic) needs a font that has it.

`timeZone` decides on which day an instant falls. The invoice date, due date and paid date are
stored as instants and printed as the calendar day they are in that time zone. The default is
the time zone of [`invoiceNumbers`](./invoices.md#invoice-numbers), so that an invoice issued at
23:30 UTC on 31 December with `Europe/Amsterdam` gets a number of the new year and the date
`Jan 1`. If you set `invoicePdf.timeZone` to something else, the printed date and the year in the
number can disagree for invoices issued around midnight.

A date sent without a time, such as `dueDate: '2027-01-31'`, is stored as midnight UTC. In a time
zone west of UTC that instant is still the day before, and the PDF prints `Jan 30, 2027` with
`America/New_York`. Send such dates with a time that falls on the intended day in your time zone,
for example noon UTC (`2027-01-31T12:00:00.000Z`).

Both options are checked when Payload starts: a time zone or locale the runtime does not know
stops the startup with an error that names the option.

### Labels

Every text of the default template is a label. Pass the ones you want to change:

```typescript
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
```

`DEFAULT_INVOICE_PDF_LABELS`, exported from `@xtr-dev/payload-billing/pdf`, has all keys with their English
text. Labels with a value in braces: `page` (`{page}`, `{pages}`), `paidOn` (`{date}`), `taxOn`
and `includesTax` (`{label}`, `{net}`).

The labels of the tax rates come from your tax categories, not from here, see
[Tax categories](./invoices.md#tax-categories).

### Fonts

The default font is Roboto, which comes with pdfmake. It has Latin, Greek and Cyrillic letters.
It has no Chinese, Japanese, Korean, Arabic or Hebrew, and no emoji: those print as empty boxes.
For such a script, add a font that has it and name it:

```typescript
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
```

The paths are absolute paths of TTF files on the server.

With a `font` other than `Roboto`, numbers and dates use the digits of the `locale`, see
[Locale and time zone](#locale-and-time-zone).

## Change the document in a hook

`hooks.beforeRender` is a list of functions that run after the template has built the document
and before it is rendered. A hook may be async. Each gets:

| | |
|---|---|
| `definition` | The pdfmake document definition |
| `sections` | The named parts of the default template: `header`, `details`, `lines`, `totals` and `remarks`. They are the objects inside `definition.content`, so changing one changes the document |
| `view` | The invoice as the template sees it, see [The invoice view](#the-invoice-view) |
| `invoice` | The stored invoice document |
| `format` | `money(cents)`, `date(value)`, `number(value)` and `label(template, values)`, set up for the invoice's currency, locale and time zone |
| `labels` | The labels after your overrides |
| `options` | `colors`, `font`, `footer` and `pageSize` as resolved |
| `req`, `payload` | The request and the Payload instance |

Change `definition` or a section in place, or return a new definition. The hooks run in order,
each on the result of the one before.

**Add a paragraph** under the totals:

```typescript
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
```

**Add a column** to the lines. `sections.lines.table.body[0]` is the header row, and row `i + 1`
is `view.lines[i]`. A column needs a width and a cell in every row:

```typescript
// one entry of hooks.beforeRender
({ sections }) => {
  const table = sections.lines!.table
  ;(table.widths as string[]).unshift('auto')
  table.body.forEach((row, index) => {
    row.unshift(index === 0 ? { text: 'Pos.', bold: true, fontSize: 8 } : String(index))
  })
}
```

**Add a line** to the totals, here a deposit that was already paid. `sections.totals.table.body`
has two cells per row, a label and an amount:

```typescript
// one entry of hooks.beforeRender
async ({ format, invoice, req, sections, view }) => {
  const { docs } = await req.payload.find({
    collection: 'deposits', // a collection of your own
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
}
```

`sections` is empty when you replaced the template, because your template has parts of its own.

A hook cannot make the renderer fetch URLs, and the only files the renderer may read are the
font files of the `fonts` option. It may not read the file you named as `logo` either: the
plugin reads that one itself. So an image in a hook has to be a `data:` URL.

What a hook puts in the document is yours to check: pdfmake takes an object where a text can
stand as an instruction (a link, an image, a QR code). The texts in `view` are always strings.
A value you read from `invoice` (or `view.invoice`, the same document) or from your own
collections is whatever was stored, so convert it with `String(...)` before you put it in.

## Replace the template

`template` builds the whole document. It gets the same arguments as a hook without `definition`
and `sections`, and returns a pdfmake document definition:

```typescript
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
```

Set `defaultStyle.font` to a font from the `fonts` option or to `Roboto`.

To start from the default template and change its structure, call it:

```typescript
import { defaultInvoicePdfTemplate, defineInvoicePdf } from '@xtr-dev/payload-billing/pdf'

invoicePdf: defineInvoicePdf({
  template: (args) => {
    const { definition, sections } = defaultInvoicePdfTemplate(args)
    sections.header.columns.reverse() // seller on the left
    return { ...definition, watermark: { text: 'COPY', opacity: 0.08 } }
  },
}),
```

## The invoice view

Templates and hooks get the invoice as a view: the stored document reduced to what an invoice
prints, with optional fields settled. Amounts are in the currency's smallest unit.

| Property | |
|---|---|
| `number`, `status`, `currency` | As stored |
| `subtotal`, `discountAmount`, `taxAmount`, `amount` | The invoice's totals. With `pricesIncludeTax` the subtotal is the sum of prices that include tax |
| `issueDate`, `dueDate`, `paidAt` | `Date` or `null`. `issueDate` is `issuedAt`, or `createdAt` when that is empty |
| `seller` | The resolved `seller` option, with a `logo` file read into a `data:` URL |
| `customer` | `name`, `company`, `email`, `phone`, `taxId` (each a string or `null`) and `address`, the billing address as lines |
| `lines` | Per line: `description`, `quantity`, `unitAmount`, `totalAmount`, `taxRate` and `taxLabel` (the label, or the rate with a percent sign; `null` without a rate) |
| `pricesIncludeTax` | Whether the line prices include tax |
| `taxBreakdown` | Per rate: `label`, `rate`, `netAmount`, `taxAmount`, `reason` and `taxCategory` |
| `taxReasons` | The distinct reasons why no tax is charged, in order: from the breakdown, or from the lines' `taxReason` when there is no breakdown |
| `notes` | The text under the totals: `notes` from the `overrides` of this render, else the invoice's `customerNotes`, else the resolved `notes` option, else `null` |
| `invoice` | The stored document, for fields of your own |

The customer comes from `customerInfo` and `billingAddress` on the invoice. With
[`customerRelationSlug` and `customerInfoExtractor`](./configuration.md#customers) those are
filled when the invoice is saved; an invoice that has only the relationship prints no customer block, so fill it
in a hook from your customer document.

## Attach the PDF to an email

With [`@xtr-dev/payload-mailing`](https://github.com/xtr-dev/payload-mailing), add the
attachment in its `beforeSend` hook. Put the invoice's id in the email's variables when you queue
it, and read it back here:

```typescript
import { renderInvoicePdf } from '@xtr-dev/payload-billing/pdf'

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
```

`invoice` is of your generated `Invoice` type here, which `renderInvoicePdf` accepts. The
function reads nothing itself then and checks no access, which is right for an email your server
sends. The PDF is rendered when the email is sent and is not stored.

## Deployment

- **Next.js needs no configuration** with `next build` and `next start`. The plugin loads pdfmake
  from `node_modules` at run time and keeps it out of the bundle.
- **`output: 'standalone'` and serverless deployments have not been tested.** They copy only the
  files that Next.js traces, and a package that is kept out of the bundle may be missed. If
  rendering fails there with a missing module or font file, add pdfmake to
  [`outputFileTracingIncludes`](https://nextjs.org/docs/app/api-reference/config/next-config-js/output#caveats).
- A render happens in the request and is synchronous CPU work: 30 to 60 ms for an invoice of a
  few lines, up to about 0.7 s for the largest invoice the default [limits](#limits) let
  through, and no other request is served by that process meanwhile. For many PDFs at once,
  render them in a job, one after the other.

## What it does not do

- It does not store PDFs. Each request renders the invoice as it is then, so an invoice that
  changes after it was sent prints differently. Store the Buffer yourself, for example in an
  upload collection, when you need the file as it was sent.
- It does not make credit notes or PDF/A, and embeds no e-invoice XML (Factur-X, ZUGFeRD, UBL).
- It adds no download button to the admin panel. The plugin ships no React components. Open
  `/api/invoices/<id>/pdf` while signed in to the admin panel.
