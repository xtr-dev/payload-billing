# Invoices

How invoices get their number and date of issue, and how tax is calculated. The fields of an
invoice are listed in the
[reference](./reference.md#invoices); creating and charging one is in the
[README](https://github.com/xtr-dev/payload-billing#create-an-invoice-and-charge-it).

## Invoice numbers

An invoice created without a `number` gets the next one of its series: `INV-2026-0001`,
`INV-2026-0002` and so on, starting at 1 again each calendar year. No two invoices get the same
number, also when several servers create invoices at the same moment. Whether the numbers also
run without gaps depends on your database, see
[What each database guarantees](#what-each-database-guarantees).

```typescript
billingPlugin({
  invoiceNumbers: {
    timeZone: 'Europe/Amsterdam',
  },
})
```

| Option | Type | Default | |
|---|---|---|---|
| `format` | `({ sequence, year, date, invoice, series }) => string \| Promise<string>` | `INV-<year>-<sequence>`, the sequence padded to four digits. With `reset: 'never'`: `INV-<sequence>` | Builds the number. The result must contain `sequence` |
| `reset` | `'yearly' \| 'never'` | `'yearly'` | `'yearly'` starts each calendar year at `startAt`. `'never'` keeps counting |
| `timeZone` | IANA time zone name | `'UTC'` | The zone in which the date of issue is read to find its year |
| `assign` | `'create' \| 'finalize'` | `'create'` | When the number is assigned, see [Drafts](#drafts) |
| `startAt` | `number \| ({ series, year, date, invoice }) => number` | `1` | The lowest sequence of a series, see [Start where another system stopped](#start-where-another-system-stopped) |
| `series` | `string \| ({ year, date, invoice }) => string` | `'invoice'` | Which series an invoice draws from, see [Several series](#several-series) |

A value that cannot work stops Payload at startup with an error that names the option: an
unknown time zone, an `assign` or `reset` that is not one of the two choices, a `startAt` that is
not a whole number of 0 or more.

Pass `invoiceNumbers: 'timestamp'` for the numbers the plugin generated up to 0.16:
`INV-<unix time in ms>-<three random digits>`. Those are unique but not consecutive, and they need
no counter.

`format` receives:

| | |
|---|---|
| `sequence` | The position in the series: `startAt` for the first invoice, then one more each time |
| `year` | The calendar year of `date` in `timeZone` |
| `date` | The date of issue, as a `Date` |
| `invoice` | The invoice as it is about to be stored, with its totals and customer details. It has no `id` when the number is assigned on create |
| `series` | The name of the series |

```typescript
invoiceNumbers: {
  // 2026.00042
  format: ({ sequence, year }) => `${year}.${String(sequence).padStart(5, '0')}`,
}
```

### The year and the date of issue

Every invoice the plugin issues has a date of issue, `issuedAt`. The plugin sets it to the
current time when it assigns the number, and at the latest when the invoice leaves `draft`: a
draft that got its number some other way (written by your code, or created by 0.16) is dated
when its status changes to anything else. The date of an issued invoice can be changed but not
removed: `issuedAt: null` on an invoice that is not a draft is refused with a 400, for every
caller. Invoices that 0.16 and older issued have no `issuedAt`; they stay as they are and can
still be saved.

The series of an invoice is the year of `issuedAt` in `timeZone`. An invoice created at 23:30 UTC
on 31 December is `INV-2027-0001` with `timeZone: 'Europe/Amsterdam'`, where it is already 00:30
on 1 January, and the last invoice of 2026 with the default `'UTC'`. Set `timeZone` to the zone
your bookkeeping uses.

Who may choose the date depends on how the invoice is written:

- **Through REST, GraphQL or the admin panel** (and the Local API with `overrideAccess: false`)
  a date of issue has to lie in the current calendar year, read in `timeZone`, and at most 24
  hours ahead. Anything else is refused with a 400 on `issuedAt`. Otherwise everyone who may
  create invoices could start the series of 2027 today, and a typing error in a year would start
  a series. (Such a caller cannot choose a `number` either, see
  [An explicit number](#an-explicit-number).) With `reset: 'never'` only the 24 hours apply.

  The
  24 hours are there because the admin panel stores a chosen day at noon in the browser's time
  zone, which for "today" can be some hours ahead. For the same reason one date outside the
  current year is accepted: a moment of the last 24 hours. On 1 January a user west of
  `timeZone` is still in the old year, and their "today" is a date of last year; the invoice
  then gets a number of last year's series. A date of next year is never accepted, however
  near: next year's numbers are not handed out before the year has begun in `timeZone`.
- **From your own code**, with the Local API as it is by default (`overrideAccess: true`), any
  date is accepted. That is how you import invoices of earlier years: on 3 January 2027, an
  invoice created with `issuedAt: '2026-12-31T12:00:00.000Z'` gets the next number of 2026. Its
  number is then higher than those of invoices dated later in 2026 only if you issued none in
  between, so decide with your bookkeeper whether you date invoices back at all.

The same limit applies when a draft is finalized: a draft that carries a date from last year
cannot be finalized through the API until it is given a date in this year; sending
`issuedAt: null` together with the new status dates it now. A value that is not a date is refused
with a 400 for every caller.

`issuedAt` can be changed afterwards, within the same limits. The number does not follow: an
invoice that was numbered in 2026 keeps `INV-2026-…` whatever its date says later.

The plugin dates an invoice after it has drawn the number, so within a series a higher number
has the same or a later `issuedAt`. Two cases differ: dates you pass yourself, and a request that
was waiting for its number when the year ended. That one keeps the moment it arrived, so that its
date stays in the year of its number.

### An explicit number

Only your own code can give an invoice a number: the Local API as it is by default
(`overrideAccess: true`). That is how invoices from another system are imported.

Through REST,
GraphQL, the admin panel and the Local API with `overrideAccess: false`, a `number` on create is
refused with a 400 on the field, and so is an update that sends another number than the invoice
has, for a draft as for an issued invoice. Sending the number an invoice already has, as the
admin panel does on every save, is not a change. The reason: a chosen number can lie anywhere in
this or a later series (next year's first number, taken today), or look like a number of the
series without being one. With `invoiceNumbers: 'timestamp'` the field stays editable for
everyone, as it was in 0.16.

In the admin panel the **Number** field is therefore read-only when numbers come from a series,
on the create form and on the edit form. It is empty on a new invoice and shows the number after
the first save.

A `number` your code passes is stored as it is and does not move the counter. It has to be
unique: a number that is in use is refused with a validation error on the field.

Spaces around it
are removed, on create and on update. Apart from that, numbers are compared as text, exactly:
`inv-2026-0007` is another number than `INV-2026-0007`, and so is one with a space or an
invisible character inside it. A `number` that is not text is refused with a 400.

When your number has the form of the series (you create `INV-2026-0007` yourself while the
counter is at 5), the counter steps over it when it gets there: the invoices after
`INV-2026-0006` are `INV-2026-0008` and so on. Invoices in the trash count too. The steps are
stored with the invoice that is created, so the next create starts after them.

The counter compares without the white space around a number. Versions up to 0.16.0 stored a
number as it was sent, so a database from then can hold `"INV-2026-0007 "` or
`" INV-2026-0007"`. Those are stepped over like `INV-2026-0007`, whether or not the upgrade
step `trimInvoiceNumbers` has trimmed them yet. White space here is what JavaScript's
`trim()` removes, which is what the plugin removes from a number it stores: the space, the
tab and the line endings, and also the no-break space, the byte order mark and the other
Unicode spaces that a paste or an import can leave on a number.

A character that `trim()`
keeps, such as the zero width space, is part of the number. The invoices with such numbers are read once
and then again every 30 seconds, because finding them means looking at every invoice. This
version never stores such a number itself, so the list only grows through another program: an
instance of 0.16.0 that still runs during a deploy, or a tool that writes to the database. A
padded number written that way is stepped over at the latest 30 seconds later.

This also holds for a series that has no counter yet, such as the first invoice the plugin
numbers on a database that already holds `INV-2026-0001` to `INV-2026-1200`: it gets
`INV-2026-1201`. The numbers in use are looked up a hundred to a thousand at a time, so a run of
a few thousand costs that one request a few lookups.

One request steps over at most 10,000 numbers in a row: with exactly 10,000 in use it still gets
the one after them. Past that, the create is refused with a
409 whose message says to send the request again. By the time the 409 arrives the series has
been moved past the numbers that request looked at (also when it had no counter before), so the
next request continues from there. To pass a longer run without any refusal, raise `startAt`.

### Start where another system stopped

`startAt` is the lowest sequence a series hands out. The first invoice of a series gets it. A
series whose counter is below it jumps to it with the next invoice, so raising `startAt` later
moves a series forward. Lowering it changes nothing: a series never counts back.

```typescript
invoiceNumbers: {
  // 357 invoices were issued elsewhere in 2026. Later years start at 1.
  startAt: ({ year }) => (year === 2026 ? 358 : 1),
}
```

A plain number (`startAt: 1001`) applies to every series and every year.

### Several series

Every series counts on its own. `series` picks one per invoice, and `format` is told which:

```typescript
invoiceNumbers: {
  // `brand` is a field of your own, added to invoices with `collections.invoices.extend`.
  series: ({ invoice }) => ((invoice as { brand?: string }).brand === 'studio' ? 'studio' : 'invoice'),
  format: ({ sequence, series, year }) =>
    `${series === 'studio' ? 'ST' : 'INV'}-${year}-${String(sequence).padStart(4, '0')}`,
}
```

Give every series its own prefix. Two series that format to the same number collide on the unique
`number` field.

### Drafts

With the default `assign: 'create'` every invoice takes a number when it is created, drafts
included. A draft that is deleted leaves a gap.

With `assign: 'finalize'` an invoice gets its number when it is issued:

- An invoice created as `draft` (the default status) gets the placeholder
  `DRAFT-<unix time in ms>-<three digits>` as its number and no `issuedAt`.
- When its status changes from `draft` to anything else, the placeholder is replaced by the next
  number of the series and `issuedAt` is set. Later status changes keep both.
- An invoice created with another status gets its number at once.
- A draft your code gave a number of its own keeps it, and is dated when it leaves `draft`.

A draft is also numbered when a hook of yours takes it out of `draft` after the plugin's own
hooks have run: a `beforeChange` hook you added behind the plugin's with
`collections.invoices.extend`, or a hook on the `status` field. The plugin looks at the invoice
once more after it was stored, and an invoice that is no longer a draft and still has a
placeholder gets its number and `issuedAt` then, in the same transaction where the database has
them. If drawing the number fails, the request fails; without transactions the invoice is set
back to `draft` first. `paidAt` is not added at that point: a hook of yours that sets
`status: 'paid'` after the plugin's hooks has to set `paidAt` as well.

An invoice with another status than `draft` and a `DRAFT-` number can still come about in two
ways:

- **A hook of yours throws before the plugin has looked**, on SQLite without
  `transactionOptions` or MongoDB without a replica set, with `versions` on for the invoices
  collection. The plugin looks at the stored invoice in its `afterChange` hook.

  An
  `afterChange` hook on one of your fields, or a collection `afterChange` hook that
  `collections.invoices.extend` placed before the plugin's, runs earlier. When a hook of yours
  has set the status as described above and such a hook then throws, the request is answered
  with a 500 and the invoice is stored with the new status, its `DRAFT-` number, no `issuedAt`
  and, for `paid`, no `paidAt`. The next save of that invoice gives it its number and dates.
  On Postgres and on MongoDB as a replica set the whole request is rolled back, and without
  `versions` the invoice is stored as a draft.
- **A number released under `assign: 'create'`**, see
  [A number that was assigned stays](#a-number-that-was-assigned-stays).

Two requests that finalize the same draft at the same moment (a double click, a webhook next to
a user) draw one number between them. What the second one gets depends on the database:

| Database | The second request |
|---|---|
| Postgres | Waits for the first one's commit and answers with the number the invoice got |
| MongoDB as a replica set | Waits up to 5 seconds for the first one, and is then refused with a 409: one that names the number the invoice got, or, when the first request is still at work, one that says to try again. Now and then it is a 503 that says to try again instead (9 of about 700 refused requests when measured) |
| SQLite, MongoDB without a replica set | Waits up to 5 seconds for the first one and answers with its number; after that it is refused with a 409 and can be sent again. Both requests are answered with success, so an `afterChange` hook of yours runs for both: a hook that sends the invoice by mail sends it twice |

On MongoDB as a replica set a request writes to the draft before it draws the number, inside its
transaction. MongoDB lets one transaction at a time write a document, so a request that cannot
have the draft is refused before any number exists for it: neither the refused request nor any
retry while the first one is still at work uses a number. On a database without transactions
the first request puts a marker in the sequences collection (`key: 'finalizing:invoices:<id>'`)
for the time it works, draws the number and stores it on the invoice at once, before the rest of
its update.

A request that only saves something else on the draft at that moment (a note, a line) does not
undo the finalizing. An update writes `number`, `issuedAt`, `status`, `paidAt` and `payment`
only when it changes them, so the slower request cannot put back the placeholder, the empty
date or `draft` that it read before the invoice was issued.

A save answers with the invoice
as its own write left it. When something wrote the invoice again before the answer was put
together (a hook of yours, or a payment), the save answers with the invoice as it is stored
then. A payment that is stored after that is not in the answer: such a save can answer
`status: 'open'` for an invoice that is `paid` a moment later, and the next save made from
that answer is refused with the 409 described under
[A form saved after the payment](#a-form-saved-after-the-payment). Read the invoice again when
you need its status after a save that may have overlapped a payment.

If finalizing fails after the number was drawn (a hook of yours throws, a field is invalid): on
Postgres the number goes back to the series with everything else. Without transactions the
draft keeps the number it drew, stays a draft, and uses that number when it is finalized again,
so no number is lost.

That holds for a failure before the invoice is written. An `afterChange`
hook of yours that throws after it cannot undo the write on a database without transactions:
the request is answered with a 500 and the invoice is stored as issued, with its number and
date. (With `versions` that is every `afterChange` hook; without, the ones that run after the
plugin's.)

On MongoDB as a replica set the draft gets its placeholder back and the number is
used up: a gap.

A server that stops while it finalizes a draft:

- **Postgres:** the database ends the transaction when the connection is gone; the draft can be
  finalized at once and the number is back in the series.
- **MongoDB as a replica set:** MongoDB keeps the stopped server's transaction until it is 60
  seconds old (its `transactionLifetimeLimitSeconds`) and looks for such transactions every 30
  seconds, so the draft is held for 60 to 90 seconds, a few seconds more on a busy machine (64 to 94
  seconds in 40 measured stops). Until
  then, finalizing that draft is refused with a 409 that says to try again, and uses no number;
  after that it works. Other invoices are not held up. If the server had drawn its number
  already, that number is a gap.
- **Without transactions:** the marker stays behind, and finalizing that draft answers 409 for
  60 seconds, after which the marker is taken over. A number that the stopped server had
  already stored on the draft is used then.

  A server that stops in the few milliseconds
  between drawing the number and storing it on the draft leaves that number unused: a gap. On
  MongoDB the 60 seconds are counted on the database's clock, so servers whose
  clocks differ do not take each other's markers over. A server that stopped after it had
  stored the number on the draft holds nobody up: the draft is finalized with that number at
  once, and the stopped server's marker stays in the sequences collection, where it does no
  harm and can be deleted.

Nothing stops your own code from setting an issued invoice back to `draft`. It keeps its number.

#### A number that was assigned stays

Once an invoice has a number of the series, or one your code gave it, no write replaces it with
a placeholder: not a save of a document that was read while the invoice was a draft, not a
restored version, not the Local API. Such an update is refused with a 409 that names the
number. Leave `number` out of the update, or read the invoice again. An update that sets
`number` to nothing (`null`, `''`) is refused with a 400, also as a draft save with
`?draft=true`.

Your own code can still change a number into another number through the Local API. With
`assign: 'finalize'` it can also give a number up for a placeholder on purpose, together with
`status: 'draft'`:

```typescript
await payload.update({
  collection: 'invoices',
  id,
  data: { number: 'DRAFT-1766000000000-001', status: 'draft' },
  context: { billingReleaseInvoiceNumber: true },
})
```

The number that was given up does not go back to the series: no invoice has it from then on,
and the counter goes on from where it was. That is a gap, on every database, Postgres included.
When the invoice leaves `draft` again it gets a new number. The flag is for your own code: a
request over REST or GraphQL cannot set `context`, and the Local API with
`overrideAccess: false` is refused with a 400 also when it passes the flag.

Use this with `assign: 'finalize'` only. With the default `assign: 'create'` no status change
numbers an invoice, so the placeholder stays the invoice's number when it is opened again:
an issued invoice with a `DRAFT-` number, which later saves keep. There, give the invoice the
number you want it to have instead.

#### Versions

`versions` without drafts works: every save is kept, and restoring a version does not bring
back another number or date of issue for callers of the API (the restore is refused with a
400), nor a placeholder over a number for anyone.

`versions: { drafts: true }` is not supported for the invoices collection, and the plugin logs a
warning at start when it is on. An invoice has its own `draft` status; with Payload's drafts
next to it, a draft version can hold another number, date and status than the invoice itself,
`?draft=true` skips the field checks, and every update writes back all the fields it read, so
the protection against overlapping saves described above does not apply. (On Postgres it does
not start at all: Payload's own `_status` and the invoice's `status` get the same enum name.)

### Changes at the same moment

A payment that arrives while somebody saves the invoice it belongs to is the case that matters
most here: the provider is told once that its message was received, so a save that undoes it
would leave a collected payment on an invoice that says `open`.

- A save that read the invoice before the payment and writes after it does not put back the old
  `status`, `paidAt` or `payment`: an update only writes those when it changes them. The same
  holds on the payment for `status`, `providerId`, `providerData` and `invoice`.
- A save that changes the status itself, based on a status the invoice no longer has, is
  refused with a 409 ("changed by another request, its status is now paid") when it would take
  the invoice back or sideways: to `open` or `void` when a payment has just marked it `paid`.
  It goes through when it takes the invoice further (a draft that was opened in the meantime
  can still be marked paid) or asks for the status the invoice already got.
- The same holds for an update that was on its way before the payment and got to read the
  invoice only after it (it waited in a hook of yours that runs before the read, or for the
  database). An update of one invoice that sets a status notes the status that is stored when
  it begins. When the invoice has another status by the time the update reads it, the update
  may take it further, not back or sideways. Both are readings of the stored invoice; the
  servers' clocks play no part, so servers whose clocks differ do not refuse each other's
  status changes.
- The plugin's own update of the invoice after a payment reads the invoice again when it meets
  that 409, and settles it as it is then.

On SQLite with several server processes, a request can wait so long for the database that it
only starts after the payment has been stored. To the plugin that is a request made after the
payment, and the rules of [A form saved after the payment](#a-form-saved-after-the-payment)
decide: it cannot take the invoice out of `paid` without the current `updatedAt`.

On Postgres and on MongoDB as a replica set the check holds until the request has written:
Postgres makes the second request wait for the first, and MongoDB ends one of the two (see
[What each database guarantees](#what-each-database-guarantees)). On SQLite and on MongoDB
without a replica set nothing can hold the invoice between a check and a write, so a new status
is written there with a statement of its own, after the other fields of the update, that only
applies while the invoice still has the status the request read. The same statement stores
`paidAt` and `payment` when the update changes them, and a new `updatedAt`, so an invoice is
never stored with the date it was paid and the status of before.

Of two status changes at the
same moment the database applies one, and the other is judged by what that one stored. That
covers the time from an update's read of the invoice to its write. It does not cover a
decision made before that read: the plugin decides what a payment means for the invoice on a
read of its own, and a status stored between that read and the update's is written over (see
"MongoDB without a replica set, a status change next to a payment" under
[What each database guarantees](#what-each-database-guarantees)). Three things follow from the
separate statement on those databases:

- When the status change is refused with the 409, the other fields of that update have been
  stored already. There is no transaction to take them back.
- An `afterChange` hook on a field of the invoice runs before that statement: it is given the
  old status, and the old `paidAt` and `payment`, and finds the old ones in the database. The
  collection's `afterChange` hooks that you add get the new values.
- When a hook of yours throws between the update's write and that statement (an `afterChange`
  hook on a field, or a collection `afterChange` hook that `extend` placed before the
  plugin's), the invoice keeps its old status, without the new `paidAt` and `payment`. If the
  update was the plugin's, after a payment, the payment is stored as `succeeded` by then and
  the failure is logged.

  The invoice is settled the next time the provider reports that the
  payment succeeded: when it delivers its message again, or by `syncPaymentFromProvider`. An
  update of the payment that sends `status: 'succeeded'` again does not settle it, see
  [When a payment marks its invoice paid](./payments.md#when-a-payment-marks-its-invoice-paid),
  which also says how to settle it yourself. Until then a `succeeded` payment points at an
  invoice that is not `paid`.

Invoices with `versions` are the exception. Payload stores a version right after the update's
write, so the status is part of that write there, and a status change that arrives in the few
milliseconds between another request's last check and its write can still be written over.

### A form saved after the payment

The other case is a form that was opened before the payment arrived and is saved after it. The
save carries the invoice as it was when the form was opened, with `status: 'open'` in it. In
0.16.0 that save set the paid invoice back to `open` and emptied `paidAt`. Two rules prevent
it, for callers of the API: REST, GraphQL, the admin panel, and the Local API with
`overrideAccess: false`.

**A save made from another copy is refused.** When an update sends an `updatedAt` that is not
the invoice's stored `updatedAt`, it is answered with a 409, "This invoice was changed after
you opened it. Reload it and make your change again", and nothing is written.

The admin
panel's edit form sends `updatedAt` with every save, so this is what an admin sees who saves a
form that a payment has overtaken. The two are compared as moments, to the millisecond: the
same moment written with another time zone offset is the same `updatedAt`. A value that is
later than the stored one (a date a client made up, the present time) is refused like an
older one. An update that sends no `updatedAt` is not refused by this rule.

The comparison does not depend on the servers' clocks, with one exception. Every update
leaves the invoice with a later `updatedAt` than the one that update read, also when the
server that makes it has a clock that is behind (the plugin then stores the value it read
plus a millisecond), so a copy from before an update does not match the stored value again.

The exception is two updates of one document that overlap, on servers whose clocks differ,
or within one millisecond. The one that is written last was compared with what it read, not
with what the other one stored in between, so it can store a time that is not later than the
other one's.

A copy from between the two could then match once more. This holds for
payments as well. Which invoice a payment belongs to is not decided by `updatedAt`, see
[One payment, one invoice](./payments.md#one-payment-one-invoice).

**`paid` is left only on purpose.** An update that takes a `paid` invoice to another status, or
empties `paidAt` or `payment`, has to show that it was decided on the invoice as it is now: it
sends the invoice's current `updatedAt` along. Without `updatedAt` it is refused with a 400,
and with another `updatedAt` than the stored one with the 409 above. That is the case of a
client of your own that sends a whole document back, or a bulk update
(`PATCH /api/invoices?where=...`) that sets a status: neither takes a paid invoice back. A
bulk update that does send an `updatedAt` changes the invoices whose stored `updatedAt` is
exactly that value, which in practice is the one invoice it was read from, and is refused for
the others.

An invoice without a readable `updatedAt` (a MongoDB document whose field was removed by
hand) is not refused by the first rule, whatever a save sends, and cannot leave `paid` through
the API until it has one. Any save gives it one: save a note first, then send the `updatedAt`
of that answer.

```ts
// Reopen a paid invoice from your own front end: read it, then send what you read it at.
const { updatedAt } = await fetch(`/api/invoices/${id}`).then((response) => response.json())
await fetch(`/api/invoices/${id}`, {
  body: JSON.stringify({ status: 'open', updatedAt }),
  headers: { 'Content-Type': 'application/json' },
  method: 'PATCH',
})
```

Your own code is not held to either rule: the Local API overrides access by default, so
`payload.update({ collection: 'invoices', id, data: { status: 'open' } })` reopens a paid
invoice as before. Code that calls the Local API with `overrideAccess: false` for a user can
allow the change for one update with `context: { billingAllowStatusBack: true }`. The plugin's
own writes after a payment or a refund are never refused by these rules.

The same two rules hold for payments: a save with another `updatedAt` than the stored one
gets the 409, and a payment that is `succeeded`, `partially_refunded` or `refunded` leaves
those statuses, or loses its link to the invoice, only with the current `updatedAt` (see [Payments](./payments.md#a-form-saved-after-the-providers-message)).

An invoice can record only a payment that no other invoice records, and it writes itself
into that payment, see [One payment, one invoice](./payments.md#one-payment-one-invoice). An
API caller can moreover set `payment` only to a payment they can read, see
[Who may link a payment and an invoice](./payments.md#who-may-link-a-payment-and-an-invoice).

Restoring a version (with Payload's `versions` on) is a save of old data by definition. It is
not refused as an older copy, but it cannot take an invoice out of `paid` for a caller of the
API. `lockTotals` does not cover the status.

### Copies

Payload's duplicate (the admin panel's "Duplicate", `payload.duplicate`,
`POST /api/invoices/:id/duplicate`) makes a new invoice from the lines and the customer of the
original. The copy does not take over the original's number, status, `issuedAt`, `dueDate`,
`paidAt` or `payment`: it is a draft with the next number of the series (or a placeholder with
`assign: 'finalize'`), dated when it is created. A `status` sent along with the duplicate
(`POST /api/invoices/:id/duplicate` with `{ "status": "paid" }`, or `data` of
`payload.duplicate`) is ignored: the copy is a draft all the same. Change its status with an
update of the copy.

### Edit many

The admin panel's "Edit" on a selection in the list sends one bulk update
(`PATCH /api/invoices?where=...`) with only the fields that were chosen, and without
`updatedAt`. Payload carries it out invoice by invoice.

An invoice that refuses the change is
left as it was, and the others are changed: a paid invoice refuses a new status (see
[A form saved after the payment](#a-form-saved-after-the-payment)), and a locked invoice
refuses other figures. With Payload 3.96 the answer is then a 400 whose `errors` list the
refused invoices by id and whose `docs` hold the changed ones, and the admin panel shows
"Unable to update 1 out of 2 Invoices." So after that message part of the selection has the
new value. Filter the list on the old value to see which invoices are left.

### What a series without gaps needs

Tax authorities in many countries expect the numbers of issued invoices to run without gaps. The
plugin assigns consecutive numbers. Whether the series stays complete also depends on your
project:

1. **Use Postgres** (or SQLite with `transactionOptions`, for one request at a time). There the
   counter is rolled back together with an invoice that could not be stored.

   On MongoDB, and
   on SQLite without transactions, a create that fails after its number was drawn has used that
   number, see [What each database guarantees](#what-each-database-guarantees). If you have to
   prove that your numbers have no gaps, use Postgres. Use it too when anything besides one
   server process writes to the database: on SQLite such a writer can make the series hand
   out a number twice.
2. **Assign numbers on finalizing** (`assign: 'finalize'`) if you delete drafts. It also makes a
   failure after the draw rare on the databases that do not give numbers back: by the time a
   draft is finalized its fields have been stored and checked once, and little is left to fail.
3. **Do not delete issued invoices.** Set them to `void`. By default nobody can delete an
   invoice through the API. If your staff need to delete, allow it for drafts only:

   ```typescript
   collections: {
     invoices: {
       access: {
         // `role` is a field of your own users collection
         delete: ({ req }) =>
           req.user?.role === 'staff' ? { status: { equals: 'draft' } } : false,
       },
     },
   }
   ```

   A delete that arrives while the same draft is being finalized: on Postgres it waits for
   the finalize and is then judged by this rule on the invoice as issued, so it is refused. On
   MongoDB as a replica set one of the two requests is refused. On SQLite and on MongoDB
   without a replica set the delete can still remove the invoice that was issued a moment
   before. A delete of several invoices by a query (`DELETE /api/invoices?where=...`) is not
   held up on any database.

4. **Do not change a number afterwards from your own code.** Callers of the API cannot set or
   change a number; the Local API can change it into another number.
5. **Do not pass explicit numbers** in the form of the series, or accept that they are yours to
   keep in order.
6. **Keep hooks on invoices short** on Postgres. A request holds the series from the moment it
   draws its number until its transaction ends, hooks included, so a hook that takes ten
   seconds holds up every other invoice of that series for ten seconds.

   Each waiting request
   also keeps a connection of the pool, so with more requests waiting than the pool has connections (10 by default in
   node-postgres), every other query of that server process waits as well. A request waits at
   most 30 seconds for its number and is then refused with a 503.

### What each database guarantees

The counter of a series is one document in the `billing-sequences` collection
(`collections.sequences` renames it). The plugin raises it with a single statement, which the
database applies to one request at a time. That alone keeps two requests from getting the same
number, on every database, with or without transactions. The `number` field is unique as well,
which covers the numbers you pass yourself.

Whether a number can go unused is another matter, and that depends on transactions:

| Database | Two invoices with one number | Creates at the same moment | A create that fails after its number was drawn |
|---|---|---|---|
| Postgres | Never | All succeed, numbered in a row. A request waits for the one before it to commit | The number is given back |
| SQLite with `transactionOptions` | Never | SQLite allows one write transaction at a time and Payload does not wait for it: most of several creates at once fail with `SQLITE_BUSY`, also with `'timestamp'` numbers. Those that succeed are numbered in a row | The number is given back |
| SQLite without transactions (Payload's default) | Never while one server process is the only program that writes to the file. After another program has written to the file while the server runs, and with several server processes on one file, answered invoices can be lost and their numbers issued again, see below | One server process: all succeed, numbered in a row. While another program holds the file, a create is refused with a 503. It can be sent again when that program only reads (a backup, a dump, a reporting query); when it writes, see below | The number is used up: a gap. That includes a create that Payload's own validation refuses, because the number is drawn before the fields are checked |
| MongoDB, as a replica set or without one | Never | All succeed, each with a number of its own. No request waits for another, so the order of the numbers can differ from the order in which the invoices are stored | The number is used up: a gap, also for a create that Payload's validation refuses. The plugin's own checks (a missing customer, a quantity that is no number) come before the draw and use no number |

So for a series without gaps under load, use Postgres. On MongoDB numbers are unique and
consecutive, with a gap for every create that failed after its draw; `assign: 'finalize'` makes
those rare. SQLite fits one server process that is the only program writing to its file.

- **SQLite, another program that writes to the file.** Not supported, and the plugin cannot
  prevent what follows. It is a fault of Payload's SQLite adapter, measured on Payload 3.96
  without this plugin too. After the server is refused a write once because another connection
  was writing (`database is locked`), its own connection stays inside a transaction that is
  never committed. From then on the server answers creates and updates with success and shows
  them in its lists, but none of them is in the file, and they are gone when the process
  stops.

  The counter of the series is lost with them, so after the restart the numbers of the
  lost invoices are given to other invoices: two invoices were answered with the same number.
  Measured with one server process and the `sqlite3` command-line tool holding a write
  transaction for one second while one create arrived: that create was refused with the 503,
  the next five creates were answered 201 and an update 200, none of the six was in the file,
  and the first three creates after a restart got three of those five numbers again (4 of 4
  runs).
  `busyTimeout` does not prevent it: with `busyTimeout: 5000` and the same lock of one second
  the result was the same (2 of 2 runs). With `invoiceNumbers: 'timestamp'` the writes are
  lost in the same way, but no number is handed out twice.

  A program that writes can be: a second server process, `payload migrate` or
  `payload jobs:run` started next to the running server, a `sqlite3` session or a cron script
  that changes data, a backup or replication tool that keeps a table of its own in the file.
  What to do:

  - Let one server process be the only writer. Stop it before you run anything else that
    writes to the file, a restore included.
  - If other writers cannot be ruled out, use Postgres, or number invoices with
    `invoiceNumbers: 'timestamp'`, which rules out the double numbers and not the lost writes.
  - When a request was answered with the 503 about a locked file and the other program may
    have written, restart the server process. In the measured runs the writes after the
    restart were stored again.

    Then compare the invoices that were created since the 503
    with what was sent out: those that are missing from the database were lost.

  What the plugin does: at start it logs a warning when the SQLite adapter has no
  `busyTimeout`. It cannot see which other programs use the file, and with `busyTimeout` set
  there is no warning although the fault is the same.
- **SQLite, several server processes on one file.** Not supported either, for the reason
  above: each process is another writer to the others. With the adapter's default
  `busyTimeout` (0) writes are lost within the first requests (143 creates answered, 1 stored
  in one run). `busyTimeout: 20000` on `sqliteAdapter` makes that rarer and does not end it:
  four processes creating invoices at once stored all of them, numbered in a row, in four
  measured runs of 1,200; in two others one request waited longer than the 20 seconds, and 51
  and 115 answered invoices were lost. Two processes also overwrite each other's saves of one
  invoice, since an update rewrites the whole row: of 1,000 answered saves that overlapped a
  payment (a note, or the whole form), 53 were not in the file afterwards, with
  `busyTimeout: 20000`.
- **SQLite, one server process and another program that reads the file.** A backup,
  `sqlite3 .dump` or a reporting query holds the file for as long as it reads. With the
  adapter's default `busyTimeout` (0) a create at that moment cannot be written.

  The plugin
  answers that request with a 503 that says so; no number is used, the request can be sent
  again, and the requests after it are stored as usual (measured with a read transaction of
  one and two seconds and with backups of 40 MB and 400 MB: nothing answered was missing from
  the file). Set `busyTimeout` (for example `5000`) to have SQLite wait for the reader
  instead: with `busyTimeout: 20000` a create that met a read of one second was answered 201
  after 1.2 seconds. None of this holds for a program that writes, see the first point. The
  plugin sees the locked file when it draws a number, and in an invoice request over REST
  that failed with it; a write your own code makes through the Local API gets the adapter's
  own error.
- **Postgres, waiting.** A request waits for the request before it to end its transaction, for
  at most 30 seconds (Postgres' `lock_timeout`, set for the statement that draws the number and
  put back afterwards; a shorter one of your own is kept). After that it is refused with a 503
  that says to try again, and so is a request that Postgres ended because of a deadlock: code of
  yours that, in one transaction, writes a row and then creates an invoice, while another
  request creates an invoice and then writes that row. One transaction that draws a number and
  is never ended (a hook that hangs) therefore costs every other create 30 seconds and a 503,
  for as long as it stays open; set `idle_in_transaction_session_timeout` on the database to
  have Postgres end such a transaction.

  Without a transaction (`disableTransaction: true`) there
  is no connection to set the limit on, and the request waits as long as the database lets it.
  The same 30 seconds hold for the invoice itself. A status change of an invoice, the delete
  of one invoice (with numbers from a series) and the plugin's update after a payment first
  take the invoice's row. When
  another transaction holds that row (code of yours that updated the invoice and has not
  committed), they wait for it, and after 30 seconds are refused with a 503, "Timed out
  waiting for this document"; the invoice is unchanged.

- **Postgres** runs the counter in the request's transaction at the default isolation level,
  `read committed`. With `transactionOptions: { isolationLevel: 'repeatable read' }` or
  `'serializable'`, most requests that had to wait for another one's number fail with a
  serialization error, answered as a 503, and have to be sent again; do not use those levels
  with a counter.
- **MongoDB** ends one of two transactions that write the same document instead of making one
  wait. A counter inside the request's transaction would therefore refuse requests whenever
  two of them overlap.

  So on MongoDB the counter is never part of a transaction, with or
  without a replica set: the draw is one update that MongoDB applies to one request at a time
  and that is final at once. No request waits for another or is refused because of the series,
  and a server that stops in the middle of a request holds nobody up. The price is the gap: the
  rest of the request can still fail (a hook of yours, a field that is invalid, the server
  stopping), and its number is then not used by any invoice.
- **MongoDB, two requests for one invoice.** What MongoDB does with two transactions that write
  the same document also holds for your invoices: of two updates of one invoice at the same
  moment, one is ended with a write conflict and nothing of it is stored. Over REST the plugin
  answers it with a 503 that says to try again, in place of Payload's 500; the Local API throws
  MongoDB's error, and GraphQL reports it as Payload does.

  When the request that is ended had
  drawn a number, that number is a gap. A request that takes a draft out of `draft` does not
  get that far: it writes to the invoice before it draws, so the one that is ended has no
  number yet. When it lost to another request that finalized the draft, it is refused with a
  409 that names the number the invoice got; when it lost to a save of something else (a
  note, the whole form), with the 503, and the draft is still a draft.
- **MongoDB without a replica set, a status change next to a payment.** Without transactions
  nothing holds an invoice between the moment a request reads it and the moment it writes.
  When an admin sets an invoice to `void` in the same few milliseconds in which the provider
  reports its payment, the plugin can decide to mark the invoice paid on a read from just
  before the void and write `paid` just after it.

  The admin's request was answered 200 with
  `status: 'void'`, and the invoice is stored `paid`, with `paidAt` and its payment: the
  payment is not lost, the void is. Measured with the two requests sent within 50 ms of each
  other: 3 of 100 and 2 of 300 rounds.

  On a replica set it did not happen in 740 rounds, nor
  on SQLite with one server process in 500. The rule that a void invoice keeps its status
  when a payment arrives holds there whenever the void was stored before the plugin read the
  invoice. If that matters to you, run MongoDB as a replica set; a single node is enough.
- **MongoDB, the indexes.** Payload builds MongoDB indexes in the background after it has
  started, unless you set `ensureIndexes: true` on the adapter. The counter does not need any of
  them. The unique index on an invoice's `number` is what refuses a number you pass yourself
  when it is in use, so the plugin looks for that index before the first invoice of a server
  process is written and builds it if it is missing. If MongoDB cannot build it, because two
  stored invoices already have the same number, creating invoices fails (a 500 for the caller;
  the server log names the cause) until one of the two has another number or is deleted.
- The collection is hidden in the admin panel and closed to REST and GraphQL. To look at a
  counter, use the Local API:

  ```typescript
  const { docs } = await payload.find({ collection: 'billing-sequences' })
  // [{ key: 'invoice:2026', value: 41 }]: the last number handed out in 2026 was 41
  ```

  The key is the series name, followed by `:` and the year with `reset: 'yearly'`. To move a
  series forward, raise `startAt`.

## Locking issued invoices

Out of the box, everyone who may update invoices can change the lines and totals of an invoice
that was sent out or paid. `invoices.lockTotals` stops that:

```typescript
billingPlugin({
  invoices: { lockTotals: 'issued' }, // or 'paid'; off by default
})
```

An issued invoice is a document your customer has, and that your bookkeeping and your tax
return refer to by its number and its total. In most countries the rules for invoices expect
a mistake on it to be corrected with a credit note or a new invoice, so that both the original
and the correction can be shown. An invoice that changes after it was sent breaks that trail.

| Value | An invoice is locked when its status is |
|---|---|
| `'issued'` | anything but `draft` |
| `'paid'` | `paid` |
| `false` (default) | never |

On a locked invoice, a request through REST, GraphQL or the admin panel (and the Local API with
`overrideAccess: false`) is refused with a 400 that names the field when it changes:

- the lines (`items`), `discountAmount`, `pricesIncludeTax`, `taxAmount`, and with them the
  calculated `subtotal`, `taxBreakdown` and `amount`;
- `currency`;
- the addressee: `customer`, `customerInfo`, `billingAddress`;
- `number`;
- `status`, when the new status is one that is not locked: with `'issued'` back to `draft`,
  with `'paid'` to anything else. Otherwise a caller could unlock an invoice, change it and
  set the status back.

A request that sends these fields back as they are stored is not a change: the admin panel's
edit form sends the whole invoice on every save, and that keeps working. A figure that an
invoice from before 0.17 stored empty (`taxAmount: null`) counts as 0 in that comparison, so
such an invoice can still be annotated and marked paid. Still editable are
`status` within the locked statuses (`open` to `paid` or `void`), `notes`, `customerNotes`,
`dueDate`, `issuedAt` (within [its own rules](#the-year-and-the-date-of-issue)), `paidAt`,
`payment` and `metadata`.

The lock is for callers of the API. The plugin's own writes are not held to it: a payment that
succeeds marks its invoice paid, and refunds are recorded as before.

Your own code is not held
to it either: the Local API overrides access by default, so a script or a hook of yours can
correct a locked invoice or set it back to `draft`. One exception: a hook of yours that updates
the very invoice a caller of the API is updating, in that caller's request (`req` passed on), is
held to the lock like the caller. Do such a correction in a request of its own. A draft is never
locked, and a copy made with Payload's duplicate is a new draft.

Two things the lock does not cover. Restoring an older version, if you turned on Payload's
`versions` for the collection, puts back whatever that version held. And the lock does not stop
an invoice from being deleted; see
[What a series without gaps needs](#what-a-series-without-gaps-needs) for an access rule that
does.

## Amounts

Every figure of an invoice is a whole number in the currency's smallest unit: cents for EUR and
USD, whole units for a currency without decimals such as JPY.

| Field | Accepted |
|---|---|
| `items[].quantity` | A whole number from 1 |
| `items[].unitAmount` | A whole number. Negative for a [credit line](#credit-lines) |
| `discountAmount` | A whole number from 0 up to `subtotal`. Empty counts as 0 |
| `taxAmount` | A whole number from 0, or empty. With `pricesIncludeTax` it cannot exceed `amount` |

No figure may exceed 9,007,199,254,740,991 (`Number.MAX_SAFE_INTEGER`): not the ones you send, and
not a line total, `subtotal`, a calculated tax amount or `amount`. Above it JavaScript no longer
keeps whole numbers apart, and SQLite cannot return such a value at all.

Anything else is refused before the invoice is written, with status 400 and the field in the
error (`items.0.quantity`, `discountAmount`, `amount`): a fraction such as `1.5`, text or an
object where a number belongs, a negative amount other than a credit line, a figure above the maximum. Nothing is stored
and nothing is rounded for you. The check is in the collection's hooks, so it holds on create
and on update, by id and in bulk, for the Local API, REST, GraphQL and the admin panel alike.

**Text in a number field** is taken for a number only when all of it is one: digits, with an
optional minus sign in front and an optional decimal part. This holds for every number field
of an invoice: the four above, a line's `taxRate`, and the calculated fields below.

| Sent | Result |
|---|---|
| `"12"`, `"0012"`, `"9.975"` (for a rate) | The number 12, 12, 9.975, which then has to meet the field's rule |
| `""` | An empty field |
| `"1,000"`, `"12,5"`, `"12abc"`, `" 12 "`, `"1e3"`, `"0x10"`, `"+12"`, `"12."`, `".5"`, `"abc"` | 400 on the field |

Payload on its own reads text in a number field as far as it understands it, so `"1,000"` would
be stored as 1 and `"12,5"` as 12. If your amounts arrive as text in such a format, convert them
before you send them.

`items` has to be a list of lines. Anything else (a number, text, an object) is refused with 400
on `items`.

A line's row `id` is yours to send (see [What a line stores](#what-a-line-stores)), but two lines
of one request cannot have the same `id`, and on Postgres and SQLite a line cannot have the `id`
of another invoice's line: both are refused with 400 on `items.<n>.id`, and nothing changes. Leave
the `id` out for a new line. On MongoDB row ids only have to be unique within an invoice, so
there the second rule does not apply. On SQLite without `transactionOptions` one case is left:
two requests that introduce the same new `id` at the same moment both pass this check, and the
second then fails in the database with status 500 after its invoice was updated and its old
lines were removed.

`subtotal`, `amount`, `taxBreakdown` and a line's `totalAmount` are calculated on every create and
every update. A number you send for them is overwritten.

Payments and refunds follow the same rules for their `amount`, text included. A payment that goes
through a provider has a lower maximum, see
[Fields of a new payment](./payments.md#fields-of-a-new-payment).

An invoice that an earlier version stored with a fraction or a negative tax amount stays as it
is. It can be read, and an update that changes none of its figures (a status change, a note, a
payment that marks it paid, another description on a line) succeeds and leaves its totals alone.
The first update that changes a figure of a line, the discount or the tax is checked as a whole,
and has to correct the old figure in the same request.

An invoice that 0.16.0 stored with "not a number" as its `taxAmount` or `discountAmount` (it did
so when it was sent text such as `'abc'`) is treated as having 0 there, which is how 0.16.0
calculated its `amount`. The first update of the invoice stores the 0. Until then REST shows
the field as `null` and the Local API returns `NaN`.
[UPGRADING.md](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md) has a step that
repairs all of them at once.

Nothing locks an invoice once it is issued or paid: whoever has update access can still change
its lines, discount, tax, number and date of issue, and the totals follow. A payment that paid
the invoice keeps its own `amount`. To stop that, restrict updates with the `access` option of
the collection or a hook of your own in `collections.invoices.extend`.

### Credit lines

A line with a negative `unitAmount` is a credit line. Use it for a credit that belongs on the
same invoice as the charge, such as the unused part of a plan when a customer moves to another
plan in the middle of a period.

```typescript
items: [
  { description: 'Kiln plan, 18 Dec to 31 Dec', quantity: 1, unitAmount: 1355, taxRate: 21 },
  { description: 'Credit for unused time on Studio plan', quantity: 1, unitAmount: -677, taxRate: 21 },
]
// subtotal 678, taxAmount 142, amount 820
```

- A credit line carries its own rate or category, and its tax is calculated with the other
  lines of that rate. A credit at another rate than the charge gives a row with a negative
  amount and tax in `taxBreakdown`.
- The invoice total cannot go below 0. A credit that is larger than the rest is refused with a
  400 on `amount`. An invoice below 0 is a credit note, which the plugin does not make.
- A discount is refused (400 on `discountAmount`) when a credit line makes the total of a rate
  negative: a discount is spread over the rates in proportion to their totals.
- A refund of an invoice with a negative row in its breakdown splits its tax by the invoice's
  tax total, and stores no rows. See [Refunds](#refunds).

## Tax

An invoice line can carry a tax rate. The plugin then calculates the invoice's tax and keeps a
breakdown per rate. An invoice whose lines have no rate works as before: it keeps the `taxAmount`
you pass, or 0.

Nothing about a country is built in. The rates, their names and the texts on the invoice are
yours.

### Tax categories

Name your rates once in the plugin options:

```typescript
billingPlugin({
  tax: {
    categories: {
      high: { rate: 21, label: 'VAT 21%' },
      low: { rate: 9, label: 'VAT 9%' },
      zero: { rate: 0, label: 'VAT 0%' },
      reverse: {
        rate: 0,
        label: 'VAT reverse-charged',
        reason: 'VAT reverse-charged to the customer, article 196 of Directive 2006/112/EC',
      },
    },
  },
})
```

| | |
|---|---|
| `rate` | Percent, from 0 to 100, with at most four decimals: `21`, `5.5`, `9.975`. A rate you calculate has to be rounded first, see below |
| `label` | What the invoice prints for the rate. Optional; without it the percentage is printed |
| `reason` | Why no tax is charged, for a category at 0%: reverse charge, export, exemption. Optional. It is stored with the invoice and printed on the [PDF](./invoice-pdf.md) |

The keys (`high`, `reverse`) are examples. A line names a category by its key:

```typescript
const invoice = await payload.create({
  collection: 'invoices',
  data: {
    status: 'open',
    currency: 'EUR',
    customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
    billingAddress: { line1: '1 Example Street', city: 'Example City', postalCode: '1234 AB', country: 'NL' },
    items: [
      { description: 'Consultancy', quantity: 1, unitAmount: 10000, taxCategory: 'high' },
      { description: 'Books', quantity: 2, unitAmount: 2500, taxCategory: 'low' },
    ],
  },
})
// invoice.taxAmount is 2550: 21% of 100.00 plus 9% of 50.00
// invoice.amount is 17550
```

A line can also carry a plain percentage, with a label and a reason of its own if you want them
printed:

```typescript
{ description: 'Hosting', quantity: 1, unitAmount: 2900, taxRate: 21, taxLabel: 'VAT 21%' }
```

These are refused with status 400 and the line's field in the error (`items.1.taxCategory`,
`items.1.taxRate`):

- a category that is not in the options, or a `taxCategory` that is not text;
- a rate below 0 or above 100;
- a rate that is not exactly a number with at most four decimals. The plugin does not round a
  rate for you, because the line would then show another number than the one you sent. This
  matters for a rate you calculate: in JavaScript `0.1 + 0.2` is 0.30000000000000004 and
  `0.07 * 100` is 7.000000000000001, and both are refused, while `0.21 * 100` happens to be
  exactly 21.

  The error repeats the value it got. Round a calculated rate before you send it:
  `Number((0.07 * 100).toFixed(4))` is 7.

### What a line stores

When a category is applied to a line, the plugin copies the category's `rate`, `label` and
`reason` onto the line as `taxRate`, `taxLabel` and `taxReason`. A line keeps that copy for as
long as it keeps its category. Changing a rate in the options, or removing a category, therefore
does not change invoices that exist. This also holds for drafts: to give a draft's line the new
rate, remove the line and add it again.

The plugin recognises a stored line by its row `id`. The admin panel sends the ids back.

With the
Local API or REST, an update that sends `items` without ids replaces the lines, and those get the
rates of the current options. If one of them names a category that has been removed from the
options, the update is refused with status 400 and `Unknown tax category "low"`. Code that reads
an invoice and sends its lines back has to send the row ids along to keep the lines as they are.

On a line with a category, `taxRate`, `taxLabel` and `taxReason` cannot be set: a value you send
is replaced by the category's, or by the line's stored copy. The admin panel shows them as
editable fields all the same, and a change there is dropped without a message.

When you empty **Tax Category** on a stored line in the admin panel, the line keeps the rate and
label that the form sends back with it, as a line with a plain `taxRate`. Empty **Tax Rate** as
well for a line without tax.

A copy made with Payload's duplicate (the **Duplicate** button, `payload.duplicate`) is a new
invoice with new rows: its category lines get the rates of the current options, and the copy is
refused when one of them names a category that has been removed.

`taxRate` is stored as a number in percent, not as basis points and not as text. Basis points
would cut off rates such as 9.975%, and a number can be filtered, sorted and summed in queries
where text cannot. The plugin never calculates with the number as it is: it reads its decimal
text and turns it into a whole number of ten-thousandths of a percent, and all arithmetic is done
in whole numbers. A rate with up to four decimals is stored and read back unchanged on SQLite,
Postgres and MongoDB.

### Prices including or excluding tax

`pricesIncludeTax` is a field of the invoice, `false` by default.

- `false`: `unitAmount` and `discountAmount` are without tax. Tax is added on top.
- `true`: they include tax. The total is what the lines say, and the net amounts are derived.

```typescript
const invoice = await payload.create({
  collection: 'invoices',
  data: {
    status: 'open',
    currency: 'EUR',
    customerInfo: { name: 'Jane Doe', email: 'jane@example.com' },
    billingAddress: { line1: '1 Example Street', city: 'Example City', postalCode: '1234 AB', country: 'NL' },
    pricesIncludeTax: true,
    items: [
      { description: 'Workshop', quantity: 1, unitAmount: 999, taxCategory: 'high' },
      { description: 'Book', quantity: 1, unitAmount: 1090, taxCategory: 'low' },
    ],
  },
})
// invoice.amount is 2089, the sum of the prices
// invoice.taxAmount is 263: 173 of the 9.99 and 90 of the 10.90
```

### How the tax is calculated

All amounts are whole cents.

1. **Lines are grouped.** Lines with the same category and rate are one group. Lines with a plain
   rate are one group per rate. A category and a plain rate of the same percentage are separate
   groups. When at least one line has a rate, the lines without one form a group at 0%.

   2. **The discount is spread over the groups** in proportion to their line totals. Each group's
   share is rounded down to the cent.

   The cents that are left go, one each, to the groups whose
   share lost the largest fraction. Between equal fractions the group with the lowest rate gets
   the cent; between groups of the same rate, the plain rate comes before a category, and
   categories go by their key. The shares always add up to `discountAmount`.
3. **Tax is calculated once per group**, on the group's total after discount, not per line.
   - Prices excluding tax: tax = net × rate.
   - Prices including tax: tax = gross × rate ÷ (100 + rate), and net = gross − tax.
4. **Rounding is to the nearest cent, and half a cent rounds away from zero**: 10.5 cents become
   11, and −10.5 become −11.

The order of the lines does not change the totals. It only decides the order of the rows in the
breakdown.

No floating point arithmetic is involved: every amount is checked to be a whole number, a rate
is turned into a whole number of ten-thousandths of a percent, and all sums, products and
divisions are done on whole numbers of any size.

Rounding per group and rounding per line can differ by a cent. Three lines of 1.01 at 21% carry
0.2121 tax each: rounded per line that is 0.63, and on the group of 3.03 it is 0.64. The plugin
stores 0.64.

Three worked examples:

**Prices excluding tax.** Three items of 19.99 at 21%.

| | |
|---|---|
| `subtotal` | 5997 |
| Tax | 5997 × 21% = 1259.37, rounded 1259 |
| `amount` | 5997 + 1259 = 7256 |

**Prices including tax.** 9.99 at 21% and 10.90 at 9%.

| Rate | Gross | Tax | Net |
|---|---|---|---|
| 21% | 999 | 999 × 21 ÷ 121 = 173.38, rounded 173 | 826 |
| 9% | 1090 | 1090 × 9 ÷ 109 = 90 | 1000 |

`amount` is 2089 and `taxAmount` is 263.

**Three rates and a discount, prices excluding tax.** Lines of 100.00 at 21%, 50.00 at 9% and
25.00 at 0%, with a discount of 10.00.

| Rate | Lines | Exact share of the discount | Share | Net | Tax |
|---|---|---|---|---|---|
| 21% | 10000 | 571.43 | 571 | 9429 | 9429 × 21% = 1980.09, rounded 1980 |
| 9% | 5000 | 285.71 | 286 | 4714 | 4714 × 9% = 424.26, rounded 424 |
| 0% | 2500 | 142.86 | 143 | 2357 | 0 |

Rounded down the shares are 571 + 285 + 142 = 998. The two cents left go to the largest fractions,
.86 and .71. `taxAmount` is 2404 and `amount` is 17500 − 1000 + 2404 = 18904.

### The stored breakdown

The plugin stores the result on the invoice in `taxBreakdown`, one row per group in the order the
groups appear on the invoice:

```typescript
invoice.taxBreakdown
// [
//   { taxCategory: 'high', rate: 21, label: 'VAT 21%', reason: null, netAmount: 9429, taxAmount: 1980 },
//   { taxCategory: 'low', rate: 9, label: 'VAT 9%', reason: null, netAmount: 4714, taxAmount: 424 },
//   { taxCategory: null, rate: 0, label: null, reason: null, netAmount: 2357, taxAmount: 0 },
// ]
```

Read it for reports and for your own invoice layout instead of calculating again. These always
hold for an invoice with rates whose tax the plugin calculated (`taxOverridden` is `false`). With
a [tax amount of your own](#your-own-tax-amount) there are no rows, and only the `subtotal` and
`amount` lines of the table hold:

| | Prices excluding tax | Prices including tax |
|---|---|---|
| `subtotal` | Sum of the lines, without tax | Sum of the lines, with tax |
| `amount` | `subtotal − discountAmount + taxAmount` | `subtotal − discountAmount` |
| `taxAmount` | Sum of the rows' `taxAmount` | Sum of the rows' `taxAmount` |
| Sum of the rows' `netAmount` | `subtotal − discountAmount` | `amount − taxAmount` |
| Sum of the rows' `netAmount + taxAmount` | `amount` | `amount` |
| A row's `taxAmount` | `netAmount` × rate, rounded | (`netAmount + taxAmount`) × rate ÷ (100 + rate), rounded |

The totals are calculated again on every create and every update, whatever the request sends. A
field that is not sent is taken from the stored invoice.

`calculateInvoiceTotals`, exported from the main entry, is the same calculation without a
database, for a cart that shows the tax before the invoice exists:

```typescript
import { calculateInvoiceTotals } from '@xtr-dev/payload-billing'

const totals = calculateInvoiceTotals({
  lines: [{ amount: 10000, taxRate: 21 }, { amount: 5000, taxRate: 9 }],
  discountAmount: 1000,
  pricesIncludeTax: false,
})
// { subtotal: 15000, taxAmount: 2380, amount: 16380, taxBreakdown: [...] }
```

It takes the rate of each line, not a category key. A `taxCategory` on a line only keeps lines
of different categories with the same rate in separate rows.

It throws a `RangeError` on input it cannot calculate with, so check what a visitor typed before
you call it:

- a line `amount`, `discountAmount` or `taxAmountOverride` that is not a whole number, or is
  beyond 9,007,199,254,740,991 either way;
- a `taxRate` that is not a number from 0 to 100 with at most four decimals (text such as `'21'`
  included);
- a `discountAmount` below 0 or above the sum of the lines;
- a total above the maximum.

Line amounts may be negative there, as in a [credit line](#credit-lines): each group's tax is then the
tax of the positive amount with a minus sign. A discount cannot be combined with a group whose
total is negative.

### Your own tax amount

You can still pass `taxAmount` yourself, for tax that was calculated elsewhere. It is a whole
number of cents from 0.

- **Without rates on the lines** the figure is stored and added to the total. Nothing else
  happens, as in versions before tax rates existed.
- **With rates on the lines** your figure replaces the calculated tax. `taxOverridden` becomes
  `true` and `taxBreakdown` is empty: a total that was not calculated per rate cannot be divided
  over the rates, so the invoice shows it as one figure. The lines keep their rates.

One figure needs a second field on a new invoice: 0. A `taxAmount` of 0 on a create whose lines
have rates is not taken as your figure, and the tax is calculated. The reason is the admin
panel: its create form sends 0, the default of the field, for every invoice whose tax amount
the user left alone, and nothing tells that request from yours. To store a tax of 0 on lines
with rates, send `taxOverridden: true` with it:

```typescript
await payload.create({
  collection: 'invoices',
  data: { ...invoice, items: [{ description: 'Export order', quantity: 1, taxCategory: 'high', unitAmount: 10000 }], taxAmount: 0, taxOverridden: true },
})
// taxAmount 0, taxOverridden true, amount 10000
```

This holds for REST, GraphQL and the Local API alike. Any other figure is yours without the
flag, and so is a 0 on an invoice without rates.

In the admin panel's create form:

- Leave **Tax Amount** at 0 and the tax is calculated from the lines.
- Type a figure and it replaces the calculated tax. After the save **Tax Overridden** is ticked.
- For a tax of 0 on lines with a rate, leave **Tax Amount** at 0 and tick **Tax Overridden**.

On an update, a `taxAmount` that differs from the stored one counts as your figure. The same
value sent back, as the admin panel does with every field, changes nothing.

To withdraw your figure, send `taxAmount: null`. With rates on the lines the plugin calculates
the tax again, and setting `taxOverridden` to `false` does the same. Without rates the tax
becomes 0 and `amount` is `subtotal − discountAmount`.

With `pricesIncludeTax`, your figure says how much of the total is tax. The total stays
`subtotal − discountAmount`, and the figure cannot exceed it.

The plugin keeps apart whose figure the stored `taxAmount` is:

- **A figure it calculated is never kept.** It is calculated again on every write. When the
  last rate is taken off the lines, the tax becomes 0.
- **Your figure on an invoice with rates** stays until you withdraw it, also when the lines
  change, and also when the rates are taken off the lines.
- **Your figure on an invoice without rates** stays for as long as the lines have no rates. Once
  a line gets a rate or a category the plugin calculates the tax, unless the same update sends
  a new `taxAmount`.

One case cannot be told apart: an update that takes the last rate off the lines and sends a
`taxAmount` equal to the tax that was calculated before. The figure counts as sent back
unchanged, and the tax becomes 0. Send it once more in a second update.

A copy made with Payload's duplicate carries your figure over, and not a calculated one: the
copy's tax is calculated from its own lines.

### Refunds

A refund records how much of its amount is tax, in `taxAmount` and `taxBreakdown`. See
[The tax in a refund](./refunds.md#the-tax-in-a-refund).

### What the plugin does not do

- It does not validate tax ids. `customerInfo.taxId` is free text.
- It does not decide which category applies to a customer or a country. Your code sets the
  category of each line.
- Payments carry no tax. A payment's `amount` is what was paid.
- There are no credit notes yet. A [credit line](#credit-lines) can reduce an invoice to 0, not below.
- It does not lock issued or paid invoices, see [Amounts](#amounts).
- The admin panel shows `taxCategory` as a text field, not as a list of your categories. The
  help text under the field names the keys and rates you configured. A list would change the
  column's type on Postgres, which every host would have to migrate.
