# Invoices

How invoices get their number and date of issue. The fields of an invoice are listed in the
[reference](./reference.md#invoices); creating and charging one is in the
[README](https://github.com/xtr-dev/payload-billing#create-an-invoice-and-charge-it).

## Invoice numbers

An invoice created without a `number` gets the next one of its series: `INV-2026-0001`,
`INV-2026-0002` and so on, starting at 1 again each calendar year. The numbers are consecutive,
also when several servers create invoices at the same moment.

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
| `startAt` | `number \| ({ series, year, date, invoice }) => number` | `1` | The first sequence of a series, see [Start where another system stopped](#start-where-another-system-stopped) |
| `series` | `string \| ({ year, date, invoice }) => string` | `'invoice'` | Which series an invoice draws from, see [Several series](#several-series) |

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

Every invoice has a date of issue, `issuedAt`. The plugin sets it to the current time when it
assigns the number. You can pass your own on create, for example to date an invoice on the last
day of the month.

The series of an invoice is the year of `issuedAt` in `timeZone`. An invoice created at 23:30 UTC
on 31 December is `INV-2027-0001` with `timeZone: 'Europe/Amsterdam'`, where it is already 00:30
on 1 January, and the last invoice of 2026 with the default `'UTC'`. Set `timeZone` to the zone
your bookkeeping uses.

An invoice you date in another year draws from that year's series: on 3 January 2027, an invoice
with `issuedAt: '2026-12-31T12:00:00.000Z'` gets the next number of 2026. Its number is then
higher than those of invoices dated later in 2026 only if you issued none in between, so decide
with your bookkeeper whether you date invoices back at all.

### An explicit number

A `number` you pass on create is stored as it is and does not move the counter. It has to be
unique: a number that is in use is refused with a validation error on the field.

When your number has the form of the series (you create `INV-2026-0007` yourself while the
counter is at 5), the counter steps over it when it gets there: the invoices after
`INV-2026-0006` are `INV-2026-0008` and so on. It steps over at most 50 taken numbers in a row.
After that the create fails with an error that names `invoiceNumbers.startAt`: set it to the first
free number.

### Start where another system stopped

`startAt` is the first sequence of a series. It is read when the first number of that series is
drawn. After that the stored counter decides, and changing the option has no effect on that
series.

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
- When its status changes to anything but `draft`, the placeholder is replaced by the next number
  of the series and `issuedAt` is set. Later status changes keep both.
- An invoice created with another status gets its number at once.
- A draft you gave a number of your own keeps it.

Nothing stops you from setting an issued invoice back to `draft`. It keeps its number.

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

4. **Do not change a number afterwards.** The `number` field can be edited in the admin panel.
   Make it read-only with `extend` if your users should not.
5. **Do not pass explicit numbers** in the form of the series, or accept that they are yours to
   keep in order.

### What each database guarantees

The counter of a series is one document in the `billing-sequences` collection
(`collections.sequences` renames it). The plugin raises it with a single statement inside the
request that stores the invoice.

| Database | Concurrent creates | A create that fails after its number was drawn |
|---|---|---|
| Postgres | Consecutive. A second request waits for the first to commit | The number is given back |
| MongoDB as a replica set | Consecutive. Requests that draw a number take turns | The number is given back |
| SQLite with `transactionOptions` | Consecutive | The number is given back |
| SQLite without transactions (Payload's default) | Consecutive | The number is used up: a gap |
| MongoDB without a replica set | Consecutive | The number is used up: a gap |

- **Postgres** runs the counter in the request's transaction at the default isolation level,
  `read committed`. With `transactionOptions: { isolationLevel: 'repeatable read' }` or
  `'serializable'`, a request that waited for another one's number fails with a serialization
  error and has to be sent again.
- **MongoDB** aborts one of two transactions that write the same document instead of making one
  wait. So a request that is going to draw a number first takes a turn: a lock document in the
  sequences collection, held until the request's transaction ends. A request waits at most 20
  seconds for its turn and is then refused with status 503. A server that stops while it holds
  the turn blocks the series for up to 60 seconds.
- **MongoDB, your own transaction.** When you create an invoice with a `req` whose transaction
  has already read or written something, and another request commits a number before yours draws
  one, MongoDB refuses yours with a write conflict (`TransientTransactionError`). Run the
  transaction again, as for any write conflict.
- The collection is hidden in the admin panel and closed to REST and GraphQL. To look at a
  counter, or to move one, use the Local API:

  ```typescript
  const { docs } = await payload.find({ collection: 'billing-sequences' })
  // [{ key: 'invoice:2026', value: 41 }]: the last number handed out in 2026 was 41
  ```

  The key is the series name, followed by `:` and the year with `reset: 'yearly'`. On MongoDB the
  collection also holds the lock document (`lock:invoice-numbers`).
