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

A server that runs from Next.js `output: 'standalone'`, which is what most Docker images ship,
needs one more import and two Next.js settings, or it answers that same 501 with pdfmake
installed. See
[Standalone output and Docker images](#standalone-output-and-docker-images).

## Get a PDF

### The endpoint

```
GET /api/invoices/:id/pdf
```

The path follows the invoices collection's slug. The answer has `Content-Type: application/pdf`,
a file name (`invoice-INV-2026-0001.pdf`) and `Cache-Control: private, no-store`. Add
`?download=1` (or `?download` without a value) to make the browser save the file instead of showing it.
`?download=0` and `?download=false` show it, like leaving the parameter out.

The endpoint reads the invoice as the requesting user, with the `read` access of the invoices
collection, and answers what `GET /api/invoices/:id` answers for that user:

| Who asks | Answer |
|---|---|
| A user who may read the invoice | 200 and the PDF |
| A user whose `read` access leaves this invoice out | 404, the same body as for an id that does not exist |
| A user who may read no invoices, or nobody (with the default access) | 403 |
| A user who may read the invoice, but the invoice cannot be rendered | 422 with the reason, see [Invoices that are not rendered](#invoices-that-are-not-rendered) |
| Any user, while two other PDFs are already being made for that same user | 503 with a `Retry-After` header, see [Many requests at once](#many-requests-at-once). This is answered before the invoice is read, so also for an invoice that does not exist or that the user may not read |
| A user who may read the invoice, while the queue is full | 503 with a `Retry-After` header |

One difference from `GET /api/invoices/:id`: the endpoint does not use a `fallback-locale`
query parameter. That only shows when you added localized fields to the invoices collection and
print them: they are read in the request's locale with the fallback of your localization
config.

An id is read as the collection's own endpoint reads it. With numeric ids, `0x1` and a number of
thousands of digits name no invoice and answer 404.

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
rendered, see below. It never throws the endpoint's 503: calls wait for their turn, see
[Many requests at once](#many-requests-at-once).

### Invoices that are not rendered

The endpoint answers 422, and `renderInvoicePdf` throws an `APIError` with `status: 422`, with a
message that starts with `This invoice cannot be rendered as a PDF:` and names the reason. This
is decided before any option function, template or hook runs.

- **A field the PDF needs is missing**: `number`, `currency`, `subtotal`, `taxAmount`, `amount`,
  `items` (at least one), and per line `description`, `quantity` and `unitAmount`. The message
  names the field: `"items.0.unitAmount" is missing. The PDF needs this field; a field that the
  requesting user may not read is left out of the document.` This is what a customer gets when
  [field-level `read` access](https://payloadcms.com/docs/access-control/fields) hides one of
  these fields from them: no PDF, instead of one that prints `€0.00` where the hidden figure
  belongs.
- **A field the PDF needs is empty or of the wrong type in the stored invoice.** The message says
  what is stored: `"amount" is empty (null) in the stored invoice`, `"taxAmount" is NaN (not a
  number)`, `"amount" is a text`. The same goes for `discountAmount`, a line's `totalAmount` and
  the figures of `taxBreakdown` when they are present and not numbers.

  For a `taxAmount` or
  `discountAmount` that 0.16.0 stored as `NaN`, [UPGRADING.md](../UPGRADING.md) has the step
  that repairs them. One empty field is accepted: `taxAmount: null`, which version 0.16.0 stored
  for an invoice created without a tax amount. Such an invoice is printed without a tax row.
- **An amount is not a whole number of the currency's smallest unit**, for example a `subtotal` of
  `100.2` cents. Versions up to 0.16.0 stored such figures.

  A PDF prints whole units, and figures
  that are each rounded on their own do not add up: 3 × 33.4 with tax 0.4 would print as
  `€1.00 + €0.00 = €1.01`. The plugin does not choose which figure to change; correct the invoice
  and its PDF is rendered. [UPGRADING.md](../UPGRADING.md) has a query that finds these invoices.
  A `quantity` may have up to four decimals (`1.5` hours) as long as the amounts are whole.
- **The currency is not one `Intl.NumberFormat` knows**, for example a stored `ZZ`.
- **The invoice is over the [limits](#limits)**: too many lines, too much text, or too many words.
- **A part of the document would be wider than the page.** The default template breaks long
  words, and when the columns still do not fit next to each other it lays the invoice out a
  second time in a compact form, see [Long words](#long-words). What is refused is what does
  not fit then either: figures, dates or column headings that are together wider than the
  page, or something a `beforeRender` hook added, such as a table with a wide fixed column. The
  message names the part and the fields: `the lines of the invoice would be wider than the
  page: their table needs 730 points where 515 are available, also with every long word broken.
  Quantities, unit prices and amounts are printed whole, on one line each; the longest are
  "items.0.quantity", "items.3.unitAmount" and "items.3.totalAmount". The headings of the
  columns (invoicePdf.labels) are printed on one line too.` For a part that is not the
  template's own, it starts with `the document would be wider than the page`. A document from
  your own `template` is not checked.
- **The `footer` text needs more than 30 lines.** The footer is printed on every page and the
  bottom margin grows with it; a footer that leaves no room for the invoice is refused. The
  message starts with `the text of the footer option`.

Fields the figures do not depend on may be hidden or missing, and their part of the page is then
left out: `customerInfo`, `billingAddress`, `customerNotes`, `dueDate`, `paidAt`, `status`.

Some hidden fields change what is printed without a refusal, so do not hide them from someone
who gets the PDF:

| Hidden field | What the PDF prints |
|---|---|
| `discountAmount` | No discount row; the printed rows do not add up to the total |
| `taxBreakdown` | The tax as one row instead of a row per rate |
| `pricesIncludeTax` | An invoice with prices including tax as one with prices excluding tax: `Subtotal` on a figure that includes tax, and rows that do not add up |
| `issuedAt` | `createdAt` as the invoice date |
| `items.taxRate`, `items.taxLabel` | No tax column |
| `items.taxReason`, `taxBreakdown.reason` | No reason text, such as the reverse-charge sentence |

### Limits

A render is synchronous CPU work. While it runs, the Node.js process serves nothing else, and
its time grows with the invoice: one line takes 30 to 60 ms (about 200 ms the first time, when
pdfmake is loaded) and 200 lines about 0.1 s.

What costs time is not the number of characters
but the number of pieces the text is laid out in. Each word is one piece, and so is each line
break and each character of a script that is written without spaces. Without a limit on those,
a description of 20,000 line breaks took 22 s and 3,776 pages, and 200,000 Chinese characters
took 14 s. So the plugin does not render an invoice over these limits:

| `limits` | Default | Counts |
|---|---|---|
| `lines` | 1000 | The invoice's lines (`items`). The rows of `taxBreakdown` are held to the same number |
| `characters` | 200,000 | The characters of all texts of the invoice together: number, customer and address fields, the lines' descriptions, tax labels and reasons, the labels and reasons of `taxBreakdown`, and `customerNotes` |
| `charactersPerText` | 20,000 | The characters of any one of those texts, and of each text of the `seller`, `footer` and `notes` options |
| `words` | 40,000 | The words of all texts of the invoice together |
| `wordsPerText` | 4,000 | The words of any one of those texts, and of each text of the `seller`, `footer` and `notes` options |

A word is a run of letters and digits, with the punctuation around it. A line break counts as a
word.

So does each character that can end a line on its own, such as a Chinese, Japanese or
Korean character, a symbol, an emoji or a hyphen inside a word, and each character of a word
that is [too long to stay whole](#long-words), plus one for the word itself. A character is a
UTF-16 code unit, so most emoji count as two. A text is counted as it is stored, with its
spaces.

Spaces between words count nothing, with three exceptions that each count one per character: a
row of more than 30 spaces, a tab or another space that is not the ordinary one, and a space
next to punctuation where a line is not normally broken (before a `!` or `/` that stands on its
own, after an opening bracket, around a dash). A no-break space is not a space here: words
joined by no-break spaces are one word. When that word is too long to stay whole, its no-break
spaces are printed as ordinary spaces and it counts as the words it is made of.

Ordinary text meets the character limits first: 200,000 characters of English prose are 30,000
to 35,000 words. The word limits are for text of other kinds. An invoice may hold somewhat
fewer than 40,000 Chinese characters in total, because the words of its other texts, such as
the number and the customer's name and address, count toward the same 40,000: ten descriptions
of 3,999 characters each are refused. One description may hold 3,999 of them, or 3,998 line
breaks between its first and last word.

At the defaults, the largest invoices we could build took 0.3 to 1.2 s and up to 1000 pages.

40,000 words took 0.9 s as ten long descriptions, 0.7 s as 1000 lines of 39 words, 0.8 s as
line breaks only, and 0.7 s in the customer's name and address. 1000 tax rows with a reason of
39 words each took 1.2 s. 200,000 characters of ordinary words took 0.8 s, also with a no-break
space between all the words (0.5 s), and 1.1 to 1.2 s in Hebrew or Arabic with the default
font, which prints them as replacement characters. 1000 short lines took 0.35 s.

These are
single runs on a developer machine that was busy with other work (load average 7 to 17 on 16
threads), so expect less on an idle server of the same speed. The process stood at 200 to
320 MB of memory after such a render, against 200 to 230 MB before it.

Three things take longer than that, all with an invoice near the limits:

- **An invoice that is laid out twice.** When the columns do not fit, the invoice is laid out a
  second time in the [compact form](#long-words), so it costs two renders one after the other,
  and other requests are served between the two. Such invoices of 1000 lines, 1000 tax rows or
  ten descriptions of 3,990 words took 1.6 to 5.7 s in all and left the process at 310 to
  360 MB, in the minutes in which the 200,000 characters above took 1.3 s (load average 17
  to 21).
- **A `footer` of several lines.** The footer is laid out again on every page, and its words
  are counted once. On an invoice of 1000 pages, a footer of one line took 1.2 s, of three lines
  1.7 s and of ten lines 3.4 s. A footer of 30 lines, the most the plugin accepts, leaves half
  of each page to the invoice: 2001 pages, 35 s in which the process served nothing else, and
  1.6 GB. Keep the footer to a few lines, or lower `limits.lines` and `limits.words` with a
  long one.
- **A `seller.address` of many long entries.** The limits hold for each entry and nothing
  bounds how many there are: 50 entries of 3,999 words took 3.8 s and 720 MB. This is your own
  option, so it only happens when your configuration or your `seller` function produces it.

Only someone who may create or edit invoices can make an invoice that large.

Change the limits with the `limits` option:

```typescript
invoicePdf: defineInvoicePdf({
  limits: { lines: 200, characters: 50_000, charactersPerText: 5_000 },
}),
```

Each limit is a whole number of 1 or more; the ones you leave out keep their default. A key that
is not one of the five stops the startup.

The limits count the stored invoice and the texts of
the `seller`, `footer` and `notes` options. They do not count what your template or hooks add,
and they are not a timeout: a render that has started runs to its end. Nothing is cached:
every request renders again, unless the same user's request for the same document is being
rendered at that moment, see below.

### Many requests at once

Renders that run at the same time do not finish sooner. They share the one thread, every
answer waits until the last render is done, and all their documents are in memory together:
50 requests at once for an invoice of 200,000 characters gave the first answer after 40 s and
took 2 GB. So the plugin renders one PDF at a time in each Node.js process and lets the others
wait their turn. After each render it starts no other for a quarter of the time that render
took, at most 0.25 s, and not before the event loop has gone round once for every 20 ms of that
render, at most thirty times, so that the other requests that came in are served and new
connections are taken in.

| `queue` | Default | |
|---|---|---|
| `concurrent` | 1 | How many renders run at the same time in one process. More than 1 does not make them faster |
| `waiting` | 20 | How many endpoint requests may wait for a render, besides the ones being rendered. A request that finds no place is answered 503 |
| `perRequester` | 2 | How many requests of one user may be under way at a time: reading the invoice, waiting or rendering. A request over that number is answered 503 at once, before its invoice is read, while other users are still served |

**One user cannot take the queue.** A user holds at most two places, one PDF being made and one
waiting, so the default 21 places serve ten users who each ask for two invoices at once. A
user's third request is refused before anything is read for it, whatever its URL. Requests of
one user for the same invoice are answered from one render: a browser that sends the request
twice, or a script that asks for one invoice over twelve connections, costs one render at a
time and one place.

The 21 places are for all users together. Eleven users who each keep two requests going hold
all of them, and every other user is answered 503 until one of those stops. Each of the eleven
needs an invoice they may read. If your customers create their own accounts, put a rate limit
in front of the endpoint or raise `waiting`.

In our measurements ten customers asked at the same moment for two invoices of 1000 lines
each. All twenty requests got their PDF and none a 503: the first after 0.5 to 0.8 s, then
one about every 0.6 to 0.9 s, the last after 12 to 17 s, and the process peaked at 780 MB.
Fifty requests at once from one customer for one such invoice were all answered within 3 s.

While one customer kept asking for such an invoice in a loop, another customer's small PDF,
which takes 0.04 s on its own, got no 503 and took:

| The one customer's requests | Median | Longest |
|---|---|---|
| 12 connections, the same URL every time | 0.55 to 1.0 s | 2.4 s |
| 60 connections, the same URL every time | 1.2 to 2.3 s | 3.4 s |
| 12 connections, a different query string on every request | 1.4 to 1.6 s | 5.0 s |
| 24 or 60 connections, a different query string on every request | 2.1 to 2.2 s | 3.1 s |
| 60 connections, two query strings in turn | 2.2 to 2.4 s | 4.2 s |
| 200 connections, a different query string on every request | 1.8 s (Postgres), 4.1 s (MongoDB), 8.0 s (SQLite) | 10.6 s |
| 200 connections, the same URL every time (SQLite only) | one answer, after 24 s | |

With the same URL the customer's requests share renders, and each of them reads the invoice.
With a different query string on every request the customer holds two places and every other
request is refused before its read: 130 to 750 refusals a second up to 60 connections, and
300 to 1400 with 200. With two query strings in turn the customer holds two places and the
other requests share those two renders.

The customer never holds more than two places. The
wait still grows with the number of connections, because every request costs the thread
something before it is refused or joins a render. A rate limit in front of the endpoint is
what bounds that.

These are runs on SQLite, Postgres and MongoDB on a developer machine that was busy with other
work (load average 3 to 19 on 16 threads).

A user is a logged-in user or an API key, by collection and id. All requests without a user
count as one user together, so they share two places. That matters when your `read` access
lets anonymous requests read invoices, for example through a link with a token: one visitor
who keeps two requests going has every other visitor answered 503, while logged-in users are
served as usual. Raise `perRequester` on such a site, or serve the PDF from a route of your
own that tells visitors apart and calls `renderInvoicePdf`.

A request shares a render only when it comes from the same user, with the same query string
(apart from `download`) and locale, and its own read of the invoice returned exactly the same
document. Every such request reads the invoice itself, with that user's access. So a user who
lost access gets a 403 or 404, a request that read a changed invoice gets a render of its own,
and two users never share one, also when they may see the same fields. Nothing is kept after
the answer: the next request renders again.

Your option functions and hooks run once for requests that are answered together, and they
run when the first of those requests arrives, not when its turn comes. Two things follow:

- What they print should depend only on the user (collection and id), the locale, the query
  string and the invoice. A hook that prints a request header, a cookie, another field of
  `req.user` or the way the user logged in puts the value of the first request into the PDF
  of every request answered with it. For requests without a user these are different
  visitors. Access to the invoice is not affected: every request reads it itself.
- A request that shares a render which was already waiting gets what your functions read when
  that render was asked for. After a save of the [seller global](#seller-details-from-a-global),
  a PDF asked for in the same second can still print the old seller. A saved invoice is never
  printed in its old version.

The 503 has a `Retry-After` header with a number of seconds, estimated from how long the last
renders took, and one of two bodies: `{ "errors": [{ "message": "The server is rendering other
invoice PDFs. Try again in a moment." }] }` when the queue is full, and `... "The server is
already rendering other invoice PDFs for you. Try again in a moment." ...` when the user holds
two places already. The second is answered before the invoice is read, so a user with two
PDFs under way gets it for any id, also one that does not exist or that they may not read.

The first comes after the read: a request for an invoice the user may not read gets its 403
or 404, takes no place in the queue and does not learn that it is full. The number of seconds
is an estimate. While other clients keep the queue full, a retry after exactly that time can
be refused again.

```typescript
invoicePdf: defineInvoicePdf({
  queue: { waiting: 50, perRequester: 10 },
}),
```

Raise `perRequester` when one user fetches PDFs for many people, for example a storefront
server that calls the endpoint with a single API key. Set it as high as `concurrent + waiting`
and the share per user is off.

`renderInvoicePdf` calls of your own code wait in the same queue, without a limit on how many
wait and without a 503. They take turns with the endpoint's requests: while a job of yours
renders a thousand invoices, a request to the endpoint waits for one or two of the job's
renders, not for the job. In our measurement a job of 1000 small invoices took 39 s, and the
182 requests to the endpoint that came in during it were answered in 30 ms at the median and
72 ms at most.

What the queue does not do:

- It does not limit how often one user asks. A user who keeps asking for a large invoice
  keeps the process rendering, and every other PDF then waits for one or two of that user's
  renders and the pauses after them: the table above, and 0.3 to 0.65 s when the user asks
  once a second.

  Other requests are slower too. A read of the current user, 5 ms on its own,
  took 0.1 to 0.6 s at the median and 1.7 s at most during the loops of up to 60 connections,
  and with 200 connections up to 1.1 s at the median and 20 s at most. Put a rate limit in
  front of the endpoint if that matters to you.
- It does not limit the reads of many users together. A request that holds one of its user's
  two places reads its invoice before it gets a place in the queue or a 503. A request that
  may share a render reads its invoice too, and those read four at a time per user. So sixty
  connections of one user cost at most six reads at a time.

  Sixty different users at once
  are sixty reads at once, like the same burst on `GET /api/invoices/:id`: 200 connections
  opened at the same moment by twenty customers, each for a large invoice of their own, kept
  the process from answering anything else for 5 to 6 s (SQLite).
- It does not make Node.js take in new connections faster. A server whose thread is busy
  accepts a few connections per render, so 200 connections opened at the same moment by one
  customer for one large invoice kept a request that came just after them waiting 9 s
  (SQLite). All 200 were answered from the renders of those 9 s. With a different query
  string on each of the 200, three got a PDF, 197 a 503 within 0.8 s, and the request that
  came after them waited 2 s.
- It does not stop a render whose client went away. The render runs to its end and holds its
  place until then.
- It does not bound the memory of your own job. Every pending `renderInvoicePdf` call has read
  its invoice and built its document before it waits: 40 calls for invoices of 1000 lines
  started together brought the process to 1.1 GB in our measurement. Start a job's calls a
  few at a time.
- It is per process. With several server processes or serverless instances each has its own
  queue and its own two places per user.

## What the default template prints

- The title, and the seller: logo, name, address, email, phone, website, registration number
  and tax id.
- The customer from `customerInfo` and `billingAddress`: company, name, address, email address
  and tax id. A field the invoice does not have is left out.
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

A long invoice continues on the next page. The header row of the lines is repeated there. A
line is not split over two pages unless it is taller than a page by itself (a description of
several thousand characters), and the totals stay together on one page unless they have more
rows than fit on one (some 45 tax rows). Nothing is left out in either case.

### Long words

Text is wrapped between words. A word that is too long for its place is broken where the line
ends, without a hyphen: a URL in a description, a product key, an invoice number of 60
characters.

That goes for a run of more than 30 characters without a space in a description,
name, address line or note, more than 24 in the invoice number or the status, and more than 16
in a tax label. Amounts, quantities and dates are never broken and never cut off; a long text
next to them gets more lines instead. An invoice number or a tax label of more than 24
characters gets a column of a set width and wraps in it.

A no-break space (U+00A0, and the narrow one and the figure space) keeps what it joins on one
line: `1 000 €`, `Dr. Jansen`, a phone number. That holds while the joined run is within the
lengths above. In a longer run, such as a sentence pasted from a web page with a no-break space
between all its words, the no-break spaces are printed as ordinary spaces and the line is
broken between the words. Words joined by an invisible joiner (U+2060, U+FEFF, U+200D) or by a
non-breaking hyphen are one word, and are broken like any long word.

Some invoices do not fit the page that way: figures of fifteen or more digits in every column
next to words of wide letters, in most cases. The template then lays the invoice out a second
time in a compact form.

Every run of more than 6 characters may be broken, the invoice number,
the status and the tax labels are wrapped in narrow columns, and the figures stay whole. Your
`beforeRender` hooks run again for that second layout, with `options.compact` set to `true`.
An invoice with so much text that the compact form would be over the [limits](#limits) for
words is refused instead, like one that does not fit in the compact form either, see
[Invoices that are not rendered](#invoices-that-are-not-rendered).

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
| `limits` | `lines: 1000`, `characters: 200000`, `charactersPerText: 20000`, `words: 40000`, `wordsPerText: 4000` | The largest invoice that is rendered, see [Limits](#limits) |
| `queue` | `concurrent: 1`, `waiting: 20`, `perRequester: 2` | How many renders run at once, how many endpoint requests may wait, and how many places one user may take, see [Many requests at once](#many-requests-at-once) |
| `pageSize` | `A4` | `A4` or `LETTER` |
| `colors` | dark slate | `accent`, `text`, `muted` and `line`, as CSS hex values |
| `footer` | none | Text at the bottom of every page. A string or a function of `{ invoice, payload, req }` |
| `notes` | none | Text under the totals of an invoice without `customerNotes`, see [Text for the customer](#text-for-the-customer). A string or a function of `{ invoice, payload, req }` |
| `filename` | `invoice-<number>` | A function of `{ invoice, payload, req }` that returns the download's name without `.pdf`, or a promise of it. It runs before the render. Characters other than ASCII letters, digits, `.`, `-` and `_` are replaced by `-`, and the name is cut to 100 characters. If the function returns something that is not a string, the default name is used |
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
to 9, so with the default font the plugin always prints those.

Set `font` to a
[font of your own](#fonts) and the locale's digits are used. The same goes for letters. A
currency sign the font lacks is replaced by the currency's code: `ja-JP` writes yen with a
full-width `￥` and `ar-KW` writes the dinar in Arabic, and with the default font they print
`JPY` and `KWD`. A locale whose words are in such a script needs a font that has it.

Dates work the same way. With the default font they are printed in the Gregorian calendar, also
for a locale that counts years differently: `fa-IR` and `th-TH` print the year 2026, not 1405 or
2569. A month name in a script the default font lacks is replaced by its number, so `fa-IR` and
`ja-JP` print `2026/12/14` and `th-TH` prints `14/12/2026`. With a font of your own the
locale's calendar and month names are used.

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
stops the startup with an error that names the option. So do a `pageSize` other than `A4` or
`LETTER`, a `font` that is not a family in `fonts`, a `seller.logo` that is not a `data:` URL or
an absolute path, a limit or queue value that is not a whole number, and a key of `limits` or
`queue` that does not exist. The `overrides` of a `renderInvoicePdf` call get the same checks
when the call is made. A `seller` that is a function is checked when it runs.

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
It has no Chinese, Japanese, Korean, Arabic, Hebrew or Thai, no emoji and few symbols (no `✓`,
for one).

A character the font has no glyph for is printed as the replacement character `�`, one for each
character: a tax label `消費税 10%` prints as `��� 10%`. The plugin asks the font which
characters it has and replaces the others in every text of the document before it is laid out:
the invoice's fields, the `seller`, `notes`, `footer` and `labels` options, and what `format`
returns. A missing glyph is more than an empty box: a PDF viewer draws it
about twice as wide as it was measured, so a label in Japanese was printed over the amount next
to it. Besides that:

- a space the font lacks is printed as an ordinary space (or no-break space), and characters
  that show nothing in any font (joiners, direction marks, variation selectors) are left out;
- an amount whose currency sign the font lacks is written with the currency code: `THB 1,234.56`
  where the locale would write `฿1,234.56`;
- a date whose month name the font lacks is written in numbers, see
  [Locale and time zone](#locale-and-time-zone).

Roboto also lacks the digits of other scripts: full-width (`１０`), Arabic-Indic, Devanagari,
Bengali and Thai digits. The amounts, quantities and dates that the plugin formats never
contain them, but stored text can: a tax label typed as `VAT １０%` prints as `VAT ��%`, the
same as `VAT ２０%`, and an invoice number that your code stored with such digits prints as
`INV-����-����` like every other number of that shape. The answer is still 200 and nothing is
logged.

Numbers from the plugin's own series are written with the digits 0 to 9. Add a font
that has the script if your invoices can hold such text.

Text that your own template or a hook puts into the document is not replaced, apart from what
it takes from `view`, `labels` and `format`.

For a script that Roboto lacks, add a font that has it and name it:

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

The paths are absolute paths of TTF or OTF files on the server. The four entries may name the
same file when the family has no bold or italic face.

The replacement works with your font as
with Roboto, by asking the font: characters it has are printed as they are, and only the ones
it lacks become `�` (or `?`, when the font has no `�`). A font that has the invoice's scripts
is therefore not affected. An invoice in Japanese with an emoji in a tax label still needs
either a font with that emoji or accepts the `�`: pdfmake uses one font family for a text and
does not fall back to another.

With a `font` other than `Roboto`, numbers and dates use the digits of the `locale`, see
[Locale and time zone](#locale-and-time-zone).

## Change the document in a hook

`hooks.beforeRender` is a list of functions that run after the template has built the document
and before it is rendered. A hook may be async. Each gets:

| | |
|---|---|
| `definition` | The pdfmake document definition |
| `sections` | The named parts of the default template: `header`, `details`, `lines`, `totals` and `remarks`. They are the objects inside `definition.content`, so changing one changes the document. `remarks` gets its space above after the hooks ran, when it holds anything; set its `margin` yourself to choose another |
| `view` | The invoice as the template sees it, see [The invoice view](#the-invoice-view) |
| `invoice` | The stored invoice document |
| `format` | `money(cents)`, `date(value)`, `number(value)` and `label(template, values)`, set up for the invoice's currency, locale and time zone |
| `labels` | The labels after your overrides |
| `options` | `colors`, `font`, `footer` and `pageSize` as resolved, and `compact: true` on the second layout of an invoice that did not fit the page, see [Long words](#long-words) |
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
- **`output: 'standalone'` needs an import and two Next.js settings** when the project is built
  with Turbopack, see [Standalone output and Docker images](#standalone-output-and-docker-images).
- **Serverless deployments have not been tested.** They ship the files that Next.js traces, like
  a standalone build, so the same setup is the place to start.
- A render happens in the request and is synchronous CPU work: 30 to 60 ms for an invoice of a
  few lines, and 0.3 to 1.2 s in our measurements for the largest invoices the default
  [limits](#limits) let through, on a busy machine; more for an invoice that is laid out twice
  or with a long `footer`, see there. No other request is served by that process
  meanwhile. Renders run one at a time per process, and the endpoint answers 503 when more than
  twenty requests wait or one user asks for more than two PDFs at a time, see
  [Many requests at once](#many-requests-at-once). Lower the limits if a pause of a second is
  too long for your server.

### Standalone output and Docker images

With `output: 'standalone'`, Next.js copies to `.next/standalone` only those files of
`node_modules` that it traced from an import. The plugin hides its import of pdfmake from the
bundler on purpose: pdfmake is optional, and a project without it has to build. An import the
bundler does not see is not traced either.

What follows from that depends on the bundler. These are the results with Next.js 16.5,
pdfmake 0.3.16 and Payload 3.96, with pnpm and with npm:

- **Turbopack**, the default of `next build` since Next.js 16, leaves pdfmake out. Every PDF
  answers 501 with `Invoice PDFs need the "pdfmake" package, which is not installed.`, although
  the package is in your `package.json`. In a standalone server the message goes on to say that
  the build left the package out.
- **webpack** (`next build --webpack`) reads the built files once more, finds the import there
  and ships pdfmake with its fonts. PDFs work without the lines below, and with them.

For Turbopack, import the plugin's `pdfmake` entry in your Payload config:

```js
// payload.config.ts
import '@xtr-dev/payload-billing/pdfmake'
```

And add two settings to the Next.js config, one of which needs the folder pdfmake is in:

```js
// next.config.mjs
import { withPayload } from '@payloadcms/next/withPayload'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The folder of this file, which is the folder Next.js reads the patterns below from.
const projectDirectory = path.dirname(fileURLToPath(import.meta.url))
// The folder pdfmake is really in, found the way Node finds the package from this file.
const pdfmakeDirectory = path.dirname(createRequire(import.meta.url).resolve('pdfmake/package.json'))

export default withPayload({
  output: 'standalone',
  serverExternalPackages: ['pdfmake'],
  outputFileTracingIncludes: {
    '/*': [path.join(path.relative(projectDirectory, pdfmakeDirectory), 'fonts/Roboto/*.ttf')],
  },
})
```

Each part does one thing:

- **The import** hands the plugin two imports of pdfmake that the bundler can see. Next.js
  traces them, with the fifteen packages pdfmake depends on, and the plugin renders with what
  they load. pdfmake is still loaded at the first PDF, not when the server starts. Add the line
  only to a project that has pdfmake installed: without the package the build stops with
  `Module not found: Can't resolve 'pdfmake'`.
- **`serverExternalPackages`** keeps pdfmake out of the server bundle. Compiled into the bundle
  it looks for its fonts in a directory that does not exist, and every PDF answers 500.
- **`outputFileTracingIncludes`** adds the four files of the Roboto font. Turbopack traces
  pdfmake's code but not its fonts, which the package only names by their path.
- **The two constants** give that setting the path of the fonts, see below.

**The path of the fonts.** Next.js reads the patterns of `outputFileTracingIncludes` from the
project folder, which is the folder of the Next.js config, and not from the folder the command
was started in. So the example takes both ends of the path from the config file: its own folder,
and the folder in which Node finds pdfmake from there. `require.resolve` returns the real
folder. That matters in two cases:

- With pnpm, `node_modules/pdfmake` is a link. A pattern through the link
  (`./node_modules/pdfmake/fonts/Roboto/*.ttf`) made the webpack build write a directory with
  only the fonts in place of the link, and the server answered 501 again.
- In a workspace, pdfmake can be in the `node_modules` of the workspace root, and the app's own
  `node_modules` has no `pdfmake` at all. This is so with npm workspaces. The pattern then
  starts with `..`.

`pdfmake/package.json` can be resolved because pdfmake 0.3.16 has no `exports` field, which
would hide it.

We ran the example as it is printed here with Next.js 16.5.1, built with Turbopack and with
webpack, and each standalone server answered with the PDF: in a single project with pnpm, in a
pnpm workspace and in an npm workspace with the app in a subfolder, and with `next build
<folder>` started from another folder. In the workspaces no `outputFileTracingRoot` was needed.

Next.js took the folder of the lockfile as the root of the tracing, and the standalone output
held the workspace from its root, with the server at `app/server.js`. A project that sets
`outputFileTracingRoot` itself was not tested; pdfmake's folder has to be inside that root.
The same code also worked as `next.config.ts`, in a project whose `package.json` has
`"type": "module"`.

**The key `'/*'`.** Next.js matches each key of `outputFileTracingIncludes` as a glob against
the path of every route, and a key counts when it matches any part of the path. Payload's REST
API, where the PDF endpoint is, is the route `/api/[...slug]`.

`'/*'` matches it, and every
other route except the home page `/`. That is the reason for the key: a page or route of your
own that calls `renderInvoicePdf` gets the fonts too. In a standalone build all routes share
one `node_modules`, so one route with the fonts is enough. To see what a build did, look for
`Roboto` in `.next/server/app/(payload)/api/[...slug]/route.js.nft.json`, which lists the files
traced for that route.

**Other commands.** The import and both settings can stay in place for every command; only
`output: 'standalone'` is about the Docker build. With them, `next dev` and `next build` with
`next start` rendered the same PDF. The Payload config is also loaded outside Next.js, and the
import works there: `payload generate:types` ran, and a script under `payload run` and a test
under vitest each rendered a PDF. Outside a bundler the import only registers, and Node loads
pdfmake from `node_modules` at the first render.

Fonts of your own, from the [`fonts` option](#fonts), are files of your project: copy them into
the image at the paths the option names.

To check an image, ask it for a PDF. A build can pass and the image can start without pdfmake,
because the package is only loaded at the first render. What the server answers tells you which
part is missing:

| Answer | Log line | Cause |
|---|---|---|
| 501 | `Invoice PDFs need the "pdfmake" package, which is not installed. […] This server runs from Next.js standalone output` | pdfmake was not traced. Add the import. |
| 500 | `Invoice PDFs: a font file that pdfmake ships is not on the disk (/ROOT/node_modules/…)` | Turbopack compiled pdfmake into the bundle. Add `serverExternalPackages`. |
| 500 | `The "path" argument must be of type string or an instance of Buffer or URL. Received an instance of URL` | webpack compiled pdfmake into the bundle. Add `serverExternalPackages`. |
| 500 | `Invoice PDFs: a font file that pdfmake ships is not on the disk (` a path in your image `)` | The fonts were not traced. Add `outputFileTracingIncludes`. |

#### Without the import

A project that cannot add the import has two other ways.

The first is to build with webpack, `next build --webpack`, which needs none of the above.

The second is to copy pdfmake into the standalone output after the build, with every package it
depends on. `outputFileTracingIncludes` cannot do that on its own.

It copies the files that a
pattern matches and does not follow what those files import, so each of the sixteen packages
would have to be listed. With pnpm that is still not enough: the packages are in directories of
their own under `node_modules/.pnpm` and find each other through links to directories, which a
pattern does not copy. With `'./node_modules/pdfmake/**/*'` as the only pattern, the server
answered 500 with `Cannot find module 'pdfkit'`.

This script copies the sixteen packages whole, as plain directories next to each other, which
works with any package manager. Run it from the project's directory after `next build`, and
before the Dockerfile copies `.next/standalone` to the image:

```js
// scripts/copy-pdfmake.mjs
import { cpSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

const target = '.next/standalone/node_modules'
const copied = new Set()

/** The real directory of package `name` as Node finds it from `from`: in the nearest node_modules up the tree. */
const find = (name, from) => {
  for (let directory = from; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, 'node_modules', name)
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate)
    if (directory === path.dirname(directory)) throw new Error(`${name} is not installed`)
  }
}

const copy = (name, from) => {
  if (copied.has(name)) return
  copied.add(name)
  const directory = find(name, from)
  // Whole packages, with links replaced by what they point to: the font files come along, and
  // the result does not depend on the package manager's layout.
  cpSync(directory, path.join(target, name), { recursive: true, dereference: true })
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'))
  for (const dependency of Object.keys(dependencies)) copy(dependency, directory)
}

copy('pdfmake', process.cwd())
console.log(`Copied ${copied.size} packages into ${target}: ${[...copied].join(', ')}`)
```

The script keeps one copy of each package name. That fits pdfmake 0.3.16, whose packages each
come in one version. It adds about 23 MB to the image; the setup above adds about 4 MB.

## What it does not do

- It does not store PDFs. Each request renders the invoice as it is then, so an invoice that
  changes after it was sent prints differently. Store the Buffer yourself, for example in an
  upload collection, when you need the file as it was sent.
- It does not make credit notes or PDF/A, and embeds no e-invoice XML (Factur-X, ZUGFeRD, UBL).
- It adds no download button to the admin panel. The plugin ships no React components. Open
  `/api/invoices/<id>/pdf` while signed in to the admin panel.
