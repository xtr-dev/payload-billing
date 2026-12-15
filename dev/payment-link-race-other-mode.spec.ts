// A payment and its invoice when a request stops halfway, on Postgres and MongoDB with
// Payload's transactions turned off, which is also how MongoDB runs without a replica set.
// See the suite for what is tested and why, and for why SQLite is left out.
import { describePaymentLinkRaces } from './helpers/paymentLinkRaceSuite'

describePaymentLinkRaces('other')
