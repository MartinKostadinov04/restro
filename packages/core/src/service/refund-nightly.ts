// The nightly backup read of refunds (#503): a provider's notice can be lost, so once per service day
// the worker reads back every payment the night captured, with its refunds, through the same seam
// reads and the same command as a notice (`readPayment`, `readRefunds`, `payment.observe`). A refund
// no notice told Restro of then gets its row, its storno to-do and the owners' push like any other;
// one Restro made is confirmed; one that carries Restro's stamp with no row of ours stops the route.
//
// When: two hours after a venue's service day ended (`NIGHTLY_READ_AFTER_MS`), on the hourly tick
// whose hour holds that moment, so each venue's night is read once, in its own time zone and
// against its own day end. A tick the worker missed (it was down for that hour) is not made up: the
// read is a backup, and the notices remain the way refunds arrive. On a day the clocks change, the
// hour may come twice or not at all; reading twice records the same values.
//
// What: the night's captured payments of one card, and every captured card of a group payment
// (#546: each card is its own provider payment and its own reading). A booking's prepayment taken
// is read too, on its booking's night (the payment's `service_date`, #584): `payment.observe` keeps
// its refunds like a table's and marks the reservation's money given back, and keeps its dispute
// like a table's (#656), so a dispute no longer holds the rest of its reading.
//
// A refund nobody knows the end of (`refundNotKnown`) is read on every night after its own too, for
// `NOT_KNOWN_READ_DAYS` days, at an account Restro still reaches: the provider may hold it again, make
// it or fail it after the night it belongs to was read (#1412).
//
// Provider ids stay here and in the worker (rule 3).

import {
  authOrganization,
  type DbPool,
  paymentAccounts,
  paymentHolds,
  paymentRefunds,
  payments,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'

import { accessRemovedAt } from '../payment-connection'
import { addDaysToDay, serviceDate, serviceDayStartsAt } from '../service-day'
import { moneyTakenSql } from './pay'
import { refundNotKnownSql } from './refund-result'

/** The read comes this long after the venue's service day ended. */
export const NIGHTLY_READ_AFTER_MS = 2 * 3_600_000

/** The tick runs hourly: a venue is due on the one tick inside this window after the moment. */
export const NIGHTLY_READ_WINDOW_MS = 3_600_000

/** The most provider payments of one venue's night one read takes (a club night holds far fewer). */
export const NIGHTLY_READ_CAP = 2_000

/**
 * For how long a refund that ended as not known is read again every night. Stripe says a card refund
 * it holds fails after 45 days at the latest (docs.stripe.com/refunds), so nothing new comes later.
 */
export const NOT_KNOWN_READ_DAYS = 60

/**
 * The service day a venue's nightly read is due for at `now`, or null when none is: the day that
 * ended at the start of today's service day, once that is between two and three hours ago.
 */
export function nightlyReadDay(now: Date, timeZone: string, dayEndsAt: string): string | null {
  const since = now.getTime() - serviceDayStartsAt(now, timeZone, dayEndsAt).getTime()
  if (since < NIGHTLY_READ_AFTER_MS || since >= NIGHTLY_READ_AFTER_MS + NIGHTLY_READ_WINDOW_MS) {
    return null
  }
  return addDaysToDay(serviceDate(now, timeZone, dayEndsAt), -1)
}

/** One provider payment to read back: a payment of one card, or one card of a group payment. */
export interface NightlyRefundRead {
  readonly tenantId: string
  readonly venueId: string
  /** The payment's own service day: the night read, or an earlier one with a refund not known. */
  readonly serviceDate: string
  readonly paymentId: string
  /** The card of a group payment; null on a payment of one card. */
  readonly holdId: string | null
  readonly providerKind: string
  /** *Backend*: the provider's ids; only the worker reads them. */
  readonly accountRef: string
  readonly providerPaymentRef: string
}

/** The provider payments of every venue whose nightly read is due at `now`. */
export async function nightlyRefundReads(
  pool: DbPool,
  now: Date,
): Promise<readonly NightlyRefundRead[]> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const found: NightlyRefundRead[] = []
  for (const organisation of organisations) {
    await withTenant(pool, organisation.id, async (tx) => {
      const venueRows = await tx
        .select({ id: venues.id, timezone: venues.timezone, dayEndsAt: venues.serviceDayEndsAt })
        .from(venues)
      for (const venue of venueRows) {
        const day = nightlyReadDay(now, venue.timezone, venue.dayEndsAt)
        if (day === null) continue
        const account = and(
          eq(paymentAccounts.venueId, payments.venueId),
          eq(paymentAccounts.providerKind, payments.providerKind),
        )
        const notKnown = await tx
          .select({
            paymentId: paymentRefunds.paymentId,
            holdId: paymentRefunds.holdId,
            providerKind: payments.providerKind,
            chargedAt: sql<
              string | null
            >`coalesce(${paymentHolds.providerAccountRef}, ${payments.providerAccountRef}, ${paymentAccounts.accountRef})`,
            accountKind: paymentAccounts.providerKind,
            accountRef: paymentAccounts.accountRef,
            checks: paymentAccounts.checks,
          })
          .from(paymentRefunds)
          .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
          .innerJoin(paymentAccounts, account)
          .leftJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
          .where(
            and(
              eq(paymentRefunds.venueId, venue.id),
              refundNotKnownSql,
              gt(
                paymentRefunds.unknownAt,
                new Date(now.getTime() - NOT_KNOWN_READ_DAYS * 86_400_000),
              ),
            ),
          )
          .limit(NIGHTLY_READ_CAP)
        const reached = notKnown.filter(
          ({ chargedAt, providerKind, accountKind, accountRef, checks }) =>
            chargedAt !== null &&
            !accessRemovedAt(
              { providerKind: accountKind, accountRef, checks },
              { providerKind, accountRef: chargedAt },
            ),
        )
        const again = reached.filter((row) => row.holdId === null).map((row) => row.paymentId)
        const cardsAgain = reached.flatMap((row) => row.holdId ?? [])
        // The night itself comes first under the cap: it is read this once.
        const nightFirst = desc(eq(payments.serviceDate, day))
        const single = await tx
          .select({
            paymentId: payments.id,
            serviceDate: payments.serviceDate,
            providerKind: payments.providerKind,
            // The account that charged the card, which may not be the venue's by now (D213 §1).
            accountRef: sql<
              string | null
            >`coalesce(${payments.providerAccountRef}, ${paymentAccounts.accountRef})`,
            providerPaymentRef: payments.providerPaymentRef,
          })
          .from(payments)
          .innerJoin(paymentAccounts, account)
          .where(
            and(
              eq(payments.venueId, venue.id),
              or(
                // Its close not proven counts too (D202): the money was taken all the same.
                and(eq(payments.serviceDate, day), moneyTakenSql()),
                inArray(payments.id, again),
              ),
              isNull(payments.sharedMinor),
              isNotNull(payments.providerPaymentRef),
            ),
          )
          .orderBy(nightFirst, asc(payments.id))
          .limit(NIGHTLY_READ_CAP)
        const cards = await tx
          .select({
            paymentId: payments.id,
            serviceDate: payments.serviceDate,
            holdId: paymentHolds.id,
            providerKind: paymentHolds.providerKind,
            accountRef: sql<
              string | null
            >`coalesce(${paymentHolds.providerAccountRef}, ${payments.providerAccountRef}, ${paymentAccounts.accountRef})`,
            providerPaymentRef: paymentHolds.providerPaymentRef,
          })
          .from(paymentHolds)
          .innerJoin(payments, eq(payments.id, paymentHolds.paymentId))
          .innerJoin(paymentAccounts, account)
          .where(
            and(
              eq(payments.venueId, venue.id),
              or(
                and(eq(payments.serviceDate, day), eq(paymentHolds.state, 'captured')),
                inArray(paymentHolds.id, cardsAgain),
              ),
              isNotNull(payments.sharedMinor),
              isNotNull(paymentHolds.providerPaymentRef),
            ),
          )
          .orderBy(nightFirst, asc(payments.id), asc(paymentHolds.id))
          .limit(NIGHTLY_READ_CAP)
        const base = { tenantId: organisation.id, venueId: venue.id }
        for (const row of single) {
          if (row.accountRef === null || row.providerPaymentRef === null) continue
          found.push({
            ...base,
            serviceDate: row.serviceDate,
            paymentId: row.paymentId,
            holdId: null,
            providerKind: row.providerKind,
            accountRef: row.accountRef,
            providerPaymentRef: row.providerPaymentRef,
          })
        }
        for (const row of cards) {
          if (row.accountRef === null || row.providerPaymentRef === null) continue
          found.push({
            ...base,
            serviceDate: row.serviceDate,
            paymentId: row.paymentId,
            holdId: row.holdId,
            providerKind: row.providerKind,
            accountRef: row.accountRef,
            providerPaymentRef: row.providerPaymentRef,
          })
        }
      }
    })
  }
  return found
}
