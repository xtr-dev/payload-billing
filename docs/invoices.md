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
  [An explicit number](#an-explicit-number).) With `reset: 'never'` only the 24 hours apply. The 24 hours are there because the
  admin panel stores a chosen day at noon in the browser's time zone, which for "today" can be
  some hours ahead.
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
(`overrideAccess: true`). That is how invoices from another system are imported. Through REST,
GraphQL, the admin panel and the Local API with `overrideAccess: false`, a `number` on create is
refused with a 400 on the field, and so is an update that sends another number than the invoice
has, for a draft as for an issued invoice. Sending the number an invoice already has, as the
admin panel does on every save, is not a change. The reason: a chosen number can lie anywhere in
this or a later series (next year's first number, taken today), or look like a number of the
series without being one. With `invoiceNumbers: 'timestamp'` the field stays editable for
everyone, as it was in 0.16.

A `number` your code passes is stored as it is and does not move the counter. It has to be
unique: a number that is in use is refused with a validation error on the field. Spaces around it
are removed, on create and on update. Apart from that, numbers are compared as text, exactly:
`inv-2026-0007` is another number than `INV-2026-0007`, and so is one with a space or an
invisible character inside it. A `number` that is not text is refused with a 400.

When your number has the form of the series (you create `INV-2026-0007` yourself while the
counter is at 5), the counter steps over it when it gets there: the invoices after
`INV-2026-0006` are `INV-2026-0008` and so on. Invoices in the trash count too. The steps are
stored with the invoice that is created, so the next create starts after them.

This also holds for a series that has no counter yet, such as the first invoice the plugin
numbers on a database that already holds `INV-2026-0001` to `INV-2026-1200`: it gets
`INV-2026-1201`. The numbers in use are looked up a hundred to a thousand at a time, so a run of
a few thousand costs that one request a few lookups.

One request steps over at most 10,000 numbers in a row. Past that, the create is refused with a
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

Two requests that finalize the same draft at the same moment (a double click, a webhook next to
a user) draw one number between them, and both answer with it. The first one draws the number
and stores it on the invoice at once, before the rest of its update; the second waits for that:
on Postgres for the first request's commit, on a database without transactions up to 5
seconds, after which it is refused with a 409 and can be sent again. On MongoDB as a replica set
the second request can be ended by a write conflict instead, which it reports as a 503; nothing
of it is stored.

A request that only saves something else on the draft at that moment (a note, a line) does not
undo the finalizing. An update writes `number`, `issuedAt` and `status` only when it changes
them, so the slower request cannot put back the placeholder, the empty date or `draft` that it
read before the invoice was issued; it answers with the invoice as it is stored. This does not
apply when you turn on `versions: { drafts: true }` for the collection.

If finalizing fails after the number was drawn (a hook of yours throws, a field is invalid): with
transactions the number goes back to the series with everything else. Without transactions the
draft keeps the number it drew, stays a draft, and uses that number when it is finalized again,
so no number is lost. While a request is finalizing a draft, the sequences collection holds a
marker for it (`key: 'finalizing:invoices:<id>'`). A server that stops at that moment, on a
database without transactions, leaves the marker behind; finalizing that draft answers 409 for
one minute, after which the marker is taken over.

Nothing stops you from setting an issued invoice back to `draft`. It keeps its number.

Do not turn on Payload's `versions` for the invoices collection together with
`assign: 'finalize'`: restoring a version from before the invoice was issued puts the
placeholder back, and the next status change draws a second number. (On Postgres,
`versions: { drafts: true }` does not work with this collection at all: Payload's own `_status`
and the invoice's `status` get the same enum name.)

### Copies

Payload's duplicate (the admin panel's "Duplicate", `payload.duplicate`,
`POST /api/invoices/:id/duplicate`) makes a new invoice from the lines and the customer of the
original. The copy does not take over the original's number, status, `issuedAt`, `dueDate`,
`paidAt` or `payment`: it is a draft with the next number of the series (or a placeholder with
`assign: 'finalize'`), dated when it is created.

### What a series without gaps needs

Tax authorities in many countries expect the numbers of issued invoices to run without gaps. The
plugin assigns consecutive numbers. Whether the series stays complete also depends on your
project:

1. **Use a database with transactions**: Postgres, MongoDB as a replica set, or SQLite with
   `transactionOptions`. There the counter is rolled back together with an invoice that could not
   be stored. Without transactions a create that fails after its number was drawn has used that
   number, see [What each database guarantees](#what-each-database-guarantees).
2. **Assign numbers on finalizing** (`assign: 'finalize'`) if you delete drafts.
3. **Do not delete issued invoices.** Set them to `void`. The default access lets every admin
   user delete invoices. To allow that for drafts only:

   ```typescript
   collections: {
     invoices: {
       access: {
         delete: ({ req }) =>
           req.user?.collection === 'users' ? { status: { equals: 'draft' } } : false,
       },
     },
   }
   ```

4. **Do not change a number afterwards from your own code.** Callers of the API cannot set or
   change a number; the Local API can.
5. **Do not pass explicit numbers** in the form of the series, or accept that they are yours to
   keep in order.
6. **Keep hooks on invoices short** on Postgres and on MongoDB as a replica set. A request holds
   the series from the moment it draws its number until its transaction ends, hooks included, so
   a hook that takes ten seconds holds up every other invoice of that series for ten seconds
   (on MongoDB: of every series). On Postgres each waiting request also keeps a connection of
   the pool, so with more requests waiting than the pool has connections (10 by default in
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
| MongoDB as a replica set | Never | All succeed, numbered in a row. Requests wait in a queue | The number is given back |
| SQLite with `transactionOptions` | Never | SQLite allows one write transaction at a time and Payload does not wait for it: most of several creates at once fail with `SQLITE_BUSY`, also with `'timestamp'` numbers. Those that succeed are numbered in a row | The number is given back |
| SQLite without transactions (Payload's default) | One server process: never. Several processes on one file: not supported, answered invoices can be lost and their numbers issued again, see below | One server process: all succeed, numbered in a row | The number is used up: a gap. That includes a create that Payload's own validation refuses, because the number is drawn before the fields are checked |
| MongoDB without a replica set | Never | All succeed, numbered in a row | The number is used up: a gap, also for a create that validation refuses |

So for a series without gaps under load, use Postgres or MongoDB as a replica set. SQLite fits
one server process.

- **SQLite, several server processes on one file.** Not supported: use one server process, or
  Postgres. It is a fault of Payload's SQLite adapter, measured on Payload 3.96 without this
  plugin too: after a process is refused a write once because the file was locked (`database is
  locked`), it goes on answering creates with documents that are not in the file afterwards
  (143 answered, 1 stored in one run). With the plugin's counter the counter is lost with them,
  so after a restart the same numbers are issued again. With the adapter's default
  `busyTimeout` (0) that happens within the first requests. `busyTimeout: 20000` on
  `sqliteAdapter` makes the error rare, and four processes creating invoices at once stored all
  of them, numbered in a row, in four measured runs of 1,200; in two others one request
  waited longer than the 20 seconds, and 51 and 115 answered invoices were lost.
  What the plugin can detect, and does: at start it logs a warning when the SQLite adapter has
  no `busyTimeout` (it cannot see how many processes use the file). A process that gets the
  locked-file error where the plugin can see it logs an error and answers every later request
  for an invoice number with a 503 until it is restarted. The plugin sees that error when
  it draws a number, and in an invoice request over REST or GraphQL that failed with it; it
  does not see it in other collections or in a write your own code makes through the Local API.
- **Postgres, waiting.** A request waits for the request before it to end its transaction, for
  at most 30 seconds (Postgres' `lock_timeout`, set for the statement that draws the number and
  put back afterwards; a shorter one of your own is kept). After that it is refused with a 503
  that says to try again, and so is a request that Postgres ended because of a deadlock: code of
  yours that, in one transaction, writes a row and then creates an invoice, while another
  request creates an invoice and then writes that row. One transaction that draws a number and
  is never ended (a hook that hangs) therefore costs every other create 30 seconds and a 503,
  for as long as it stays open; set `idle_in_transaction_session_timeout` on the database to
  have Postgres end such a transaction. Without a transaction (`disableTransaction: true`) there
  is no connection to set the limit on, and the request waits as long as the database lets it.

- **Postgres** runs the counter in the request's transaction at the default isolation level,
  `read committed`. With `transactionOptions: { isolationLevel: 'repeatable read' }` or
  `'serializable'`, most requests that had to wait for another one's number fail with a
  serialization error, answered as a 503, and have to be sent again; do not use those levels
  with a counter.
- **MongoDB as a replica set** aborts one of two transactions that write the same document
  instead of making one wait. So requests that are going to draw a number wait in a queue first:
  a document in the sequences collection (`lock:invoice-numbers`) hands out tickets, and requests
  are served in the order they arrived. A request waits at most 30 seconds and is then refused
  with a 503 that says to try again. If two requests draw at the same moment after all, MongoDB
  ends one of them and the caller gets the same 503. Neither case can give a number twice.
- **MongoDB, a server that stops while it has the turn.** The server whose turn it is reports to
  the queue every second. When it has been silent for 10 seconds, measured on the database's
  clock (the clocks of your servers do not have to agree), the queue moves on. If the server
  died in the middle of its transaction, MongoDB keeps that transaction open until
  `transactionLifetimeLimitSeconds` has passed and its periodic clean-up has run: measured 60
  to 90 seconds with the default of 60 (about one and a half times the limit). Until then every
  request for an invoice number is refused with a 503. A request that was still waiting in the
  queue when its server stopped costs the others 2 seconds, and these add up: a server that
  stops with 100 requests waiting holds up the other servers for about 200 seconds.
- **MongoDB, a transaction that is never ended.** A request that keeps the turn for more than
  65 seconds is passed in the same way (measured after about 74 seconds). This is code that
  opened a transaction, created an invoice in it and never committed or rolled back. Until it
  is passed, other requests wait and are refused with a 503 after 30 seconds; after it, they are
  refused with a 503 at once until MongoDB has ended that transaction (up to 90 seconds after it
  started, with the default limit).
- **MongoDB, payments.** A payment that is set to `succeeded` marks its invoice paid in the same
  transaction, and with `assign: 'finalize'` that gives a draft invoice its number. Such a
  request takes its place in the queue before anything else, like a create. When the status
  comes from a provider (webhook, sync, the test provider), a write that MongoDB ends with a
  conflict is repeated by the plugin, for up to 10 seconds.
- **MongoDB, one queue.** All series share the queue, so invoices of different series wait for
  each other, and with `assign: 'finalize'` every update that sets a status other than `draft`
  waits in it, also for an invoice that already has its number.
- **MongoDB, the indexes.** Payload builds MongoDB indexes in the background after it has
  started, unless you set `ensureIndexes: true` on the adapter. The counter does not need any of
  them. The unique index on an invoice's `number` is what refuses a number you pass yourself
  when it is in use, so the plugin looks for that index before the first invoice of a server
  process is written and builds it if it is missing. If MongoDB cannot build it, because two
  stored invoices already have the same number, creating invoices fails (a 500 for the caller;
  the server log names the cause) until one of the two has another number or is deleted.
- **MongoDB, your own transaction.** When you create an invoice with a `req` whose transaction
  has already read or written something, and another request commits a number before yours draws
  one, MongoDB refuses yours with a write conflict, which the plugin reports as a 503. Run the
  transaction again.
- The collection is hidden in the admin panel and closed to REST and GraphQL. To look at a
  counter, use the Local API:

  ```typescript
  const { docs } = await payload.find({ collection: 'billing-sequences' })
  // [{ key: 'invoice:2026', value: 41 }]: the last number handed out in 2026 was 41
  ```

  The key is the series name, followed by `:` and the year with `reset: 'yearly'`. On MongoDB the
  result also has the queue's document (`key: 'lock:invoice-numbers'`, no `value`). To move a
  series forward, raise `startAt`.

## Amounts

Every figure of an invoice is a whole number in the currency's smallest unit: cents for EUR and
USD, whole units for a currency without decimals such as JPY.

| Field | Accepted |
|---|---|
| `items[].quantity` | A whole number from 1 |
| `items[].unitAmount` | A whole number from 0 |
| `discountAmount` | A whole number from 0 up to `subtotal`. Empty counts as 0 |
| `taxAmount` | A whole number from 0, or empty. With `pricesIncludeTax` it cannot exceed `amount` |

No figure may exceed 9,007,199,254,740,991 (`Number.MAX_SAFE_INTEGER`): not the ones you send, and
not a line total, `subtotal`, a calculated tax amount or `amount`. Above it JavaScript no longer
keeps whole numbers apart, and SQLite cannot return such a value at all.

Anything else is refused before the invoice is written, with status 400 and the field in the
error (`items.0.quantity`, `discountAmount`, `amount`): a fraction such as `1.5`, text or an
object where a number belongs, a negative amount, a figure above the maximum. Nothing is stored
and nothing is rounded for you. Text that is a number, such as `"12"`, is the exception: Payload
turns it into the number 12 before the check. The check is in the collection's hooks, so it holds on create and
on update, for the Local API, REST and the admin panel alike.

`subtotal`, `amount`, `taxBreakdown` and a line's `totalAmount` are calculated on every create and
every update. A value you send for them is overwritten.

Payments and refunds follow the same rule for their `amount`. A payment that goes through a
provider has a lower maximum, see [Fields of a new payment](./payments.md#fields-of-a-new-payment).

An invoice that an earlier version stored with a fraction or a negative tax amount stays as it
is. It can be read, and an update that changes none of its figures (a status change, a note, a
payment that marks it paid) succeeds and leaves its totals alone. The first update that changes
a line, the discount or the tax is checked as a whole, and has to correct the old figure in the
same request.

Nothing locks an invoice once it is issued or paid: whoever has update access can still change
its lines, discount, tax, number and date of issue, and the totals follow. A payment that paid
the invoice keeps its own `amount`. To stop that, restrict updates with the `access` option of
the collection or a hook of your own in `collections.invoices.extend`.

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
| `rate` | Percent, from 0 to 100, with at most four decimals: `21`, `5.5`, `9.975` |
| `label` | What the invoice prints for the rate. Optional; without it the percentage is printed |
| `reason` | Why no tax is charged, for a category at 0%: reverse charge, export, exemption. Optional. It is stored with the invoice and printed on the [PDF](./invoice-pdf.md) |

The keys (`high`, `reverse`) are examples. A line names a category by its key:

```typescript
const invoice = await payload.create({
  collection: 'invoices',
  data: {
    // currency, customerInfo and billingAddress as usual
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
- a rate that is not exactly a number with at most four decimals. `0.1 + 0.2` in JavaScript is
  0.30000000000000004 and is refused; send `0.3`.

### What a line stores

When a category is applied to a line, the plugin copies the category's `rate`, `label` and
`reason` onto the line as `taxRate`, `taxLabel` and `taxReason`. A line keeps that copy for as
long as it keeps its category. Changing a rate in the options, or removing a category, therefore
does not change invoices that exist. This also holds for drafts: to give a draft's line the new
rate, remove the line and add it again.

The plugin recognises a stored line by its row `id`. The admin panel sends the ids back. With the
Local API or REST, an update that sends `items` without ids replaces the lines, and those get the
rates of the current options. If one of them names a category that has been removed from the
options, the update is refused with status 400 and `Unknown tax category "low"`. Code that reads
an invoice and sends its lines back has to send the row ids along to keep the lines as they are.

On a line with a category, `taxRate`, `taxLabel` and `taxReason` cannot be set: a value you send
is replaced by the category's, or by the line's stored copy. The admin panel shows them as
editable fields all the same, and a change there is dropped without a message.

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
   share is rounded down to the cent. The cents that are left go, one each, to the groups whose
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

Line amounts may be negative there, which invoice lines cannot be: each group's tax is then the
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
- There are no credit notes yet. Invoice lines cannot be negative.
- It does not lock issued or paid invoices, see [Amounts](#amounts).
- The admin panel shows `taxCategory` as a text field, not as a list of your categories.
