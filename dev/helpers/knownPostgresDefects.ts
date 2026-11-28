import { test } from 'vitest'

import { usesPostgres } from './databaseAdapter'

/**
 * `test` for a test that cannot pass on Postgres yet, because of one defect in the plugin:
 * its collection hooks read and write related documents without the request they were given,
 * so that work runs on another database connection than the request's transaction.
 *
 * Postgres runs every Payload operation in a transaction, and there this has two effects:
 *
 * - A write from the hook waits for a row lock the transaction itself holds. Creating a
 *   refund or an invoice that points at a payment locks that payment's row until the
 *   transaction ends (the foreign key), and the hook then updates the same payment from
 *   outside it: to add the refund to `payment.refunds`, or to link the payment back to the
 *   invoice. The transaction waits for the hook and the hook for the transaction. In the
 *   tests the lock timeout set in dev/helpers/databaseAdapter.ts ends the wait, the hook
 *   logs the error and the link is never written; without a lock timeout the request hangs.
 * - A read from the hook does not see what the transaction has not committed yet. When a
 *   refund becomes `succeeded`, the hook that derives the payment's `refunded` /
 *   `partially_refunded` status adds up the succeeded refunds without the one being saved,
 *   so the payment stays `succeeded`.
 *
 * SQLite without transactions, the default the other run uses, has neither effect. On
 * Postgres such a test is expected to fail (`test.fails`) rather than skipped: the run turns
 * red as soon as the plugin is fixed, which is the signal to use plain `test` again.
 */
export const testFailingOnPostgres: typeof test.fails = usesPostgres ? test.fails : test
