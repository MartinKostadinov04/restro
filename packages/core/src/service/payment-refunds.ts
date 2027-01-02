// The refunds the venue made in its provider's dashboard, and the storno they leave to do (#222;
// D122 §8; decision log `docs/deliverables/2026-10-21-refunds-disputes-decision-log.md` 5.1–5.8).
//
// Restro never refunds (rule 7, D125 3.5): `payment.observe` reads the provider's refunds back and
// `reconcileRefunds` keeps one `payment_refunds` row per refund, matched by the provider's id
// (#261). A refund the provider says failed marks its row "didn't go through". The storno is the
// venue's own work at the till, so
// "Storno done" (`payment.storno_done`) only records who said it was made and when; Restro never
// checks the POS for it. It asks for `payments.storno`, as its Undo does: a PIN on the
// shared tablet, one tap on a person's own session.
//
// A refund that did not go through after its storno, or that a person recorded as not made (#1290),
// stays on Tonight for three days. "Got it" (`payment.refund_failed_seen`, same permission) clears it
// earlier: the Log is the whole record, the reads leave out a refund whose newest such entry says
// `seen`, the Undo writes `open`, and a new answer makes it news again (`failedRefundSeen`).
//
// Locks: the payment's route locks (`lockRoute`: the table's order, the refund alert, the payment),
// then the refund rows of the payment. A booking's prepayment has no table and no route (#584):
// `lockRefundRoute` locks its refund alerts, the payment, and nothing of a table; its reservation,
// where a reading touches it, comes after (`recordPrepaymentRefund`). A song request's payment has
// none either (#796) and is locked the same way.

import {
  alerts,
  logEntries,
  paymentHolds,
  paymentRefunds,
  payments,
  TABLE_PAYMENT_KINDS,
} from '@restro/db'
import { and, asc, eq, inArray, isNotNull, isNull, ne, not, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../ids'
import { addMinor, subtractMinor } from '../money'
import { readDelivery } from './alert-delivery'
import { closeAlertRows, openAlertsOf, reopenAlertRows } from './alert-rows'
import {
  alertPermission,
  PAYMENT_REFUND_HELD_KIND,
  PAYMENT_REFUNDED_KIND,
  PAYMENT_UNCONFIRMED_KIND,
} from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { PAID_TWICE_DETAIL, paidTwice, paidTwiceEnded } from './paid-twice'
import { type Locked, lockAccountRow, lockRoute, refusedLock } from './pay-route'
import { prepaymentOf, songPaymentOf, tablePaymentOf } from './payment-kind'
import { failedRefundSeen, failedRefundStanding } from './payment-todos'
import { advancePrepaymentOf } from './refund-advance'
import { settleFailedAlerts, settleTwiceAlerts } from './refund-alerts'
import { OWN_REFUND_ORIGINS, ownRefund } from './refund-origins'
import { noReceiptFor, receiptNotKnown } from './refund-receipt'
import {
  refundHeld,
  refundMadeInFull,
  refundNotKnown,
  refundNotKnownSql,
  standingAnswer,
} from './refund-result'
import { refundCallOpenSql } from './refund-steps'
import { advanceHeld } from './reservations/money'
import { accepted, refused, type ServiceResult } from './results'
import { REFUND_CARD_TRIES } from './share-refund-state'
import { changedSince, tokenEntry, UndoTokenSchema } from './undo'

const refundId = idSchema('rf')

/** A refund row as the commands and the reads see it. */
export type RefundRow = typeof paymentRefunds.$inferSelect

/** A payment whose refunds are followed: a table's, or a booking's prepayment (#584). */
export type RefundPayment = typeof payments.$inferSelect

/** A payment locked for its refunds: the route's locks (`Locked`) or a prepayment's (#584). */
export interface RefundLocked {
  readonly payment: RefundPayment
  /** The open alert of each kind claimed, by kind. */
  readonly alerts: Locked['alerts']
}

/**
 * Where a refund's Log entry and alert point: a table's payment names its table and sitting, a
 * booking's prepayment its reservation (#584), a song request's payment its request (#796), never a
 * table it does not have.
 */
export function refundPlaceOf(
  payment: Pick<
    RefundPayment,
    'kind' | 'tableId' | 'sittingId' | 'reservationId' | 'songRequestId'
  >,
): { tableId?: string; sittingId?: string; reservationId?: string; songRequestId?: string } {
  const prepayment = prepaymentOf(payment)
  if (prepayment !== null) return { reservationId: prepayment.reservationId }
  const song = songPaymentOf(payment)
  if (song !== null) return { songRequestId: song.songRequestId }
  const table = tablePaymentOf(payment)
  return table === null ? {} : { tableId: table.tableId, sittingId: table.sittingId }
}

/**
 * True where a reading of the payment may show a stray refund (`reconcileRefunds`), which switches
 * the refund route off on the account's row. Asked before any lock, so it says yes too for Restro's
 * own refund whose answer was lost. A no stays a no under the lock: a row keeps the refund's id.
 */
export async function mayBeStray(
  stx: ServiceTx,
  paymentId: string,
  refunds: readonly ObservedRefund[] | null,
): Promise<boolean> {
  const stamped = (refunds ?? []).filter((r) => !r.failed && r.restroRefundId !== undefined)
  if (stamped.length === 0) return false
  const refs = stamped.map((refund) => refund.ref)
  const rows = await stx.tx
    .select({ ref: paymentRefunds.providerRefundRef })
    .from(paymentRefunds)
    .where(
      and(eq(paymentRefunds.paymentId, paymentId), inArray(paymentRefunds.providerRefundRef, refs)),
    )
  const known = new Set(rows.map((row) => row.ref))
  return refs.some((ref) => !known.has(ref))
}

/**
 * Locks a payment for its refunds (`payment.observe`, the storno and "Got it"): a table's payment
 * takes its whole route (`lockRoute`); a payment with no table (a booking's prepayment, #584, or a
 * song request's, #796) its refund alerts and then itself, in the same fixed order. `alertsAlsoOf`
 * names other payments whose alerts of these kinds are locked in the same sorted claim (#704).
 * `account`: the venue's payment account too, before the payment (`lockAccountRow`).
 */
export async function lockRefundRoute(
  stx: ServiceTx,
  id: string,
  alertKinds: readonly string[] = [],
  alertsAlsoOf: readonly string[] = [],
  account = false,
): Promise<RefundLocked | ServiceResult> {
  const [row] = await stx.tx
    .select({ kind: payments.kind })
    .from(payments)
    .where(and(eq(payments.id, id), eq(payments.venueId, stx.venueId)))
  if (row === undefined) return refused(null, 'payment_missing')
  if (isTableKind(row.kind)) {
    return lockRoute(stx, id, { alertKinds, alertsAlsoOf, account })
  }
  const open = new Map<string, { readonly id: string; readonly doneAt: Date | null }>()
  if (alertKinds.length > 0) {
    const subjects = [...new Set([id, ...alertsAlsoOf])]
    stx.rows.claim(
      'alert',
      subjects.flatMap((subject) => alertKinds.map((kind) => `${kind}:${subject}`)),
    )
    const rows = await stx.tx
      .select({
        id: alerts.id,
        kind: alerts.kind,
        doneAt: alerts.doneAt,
        subjectId: alerts.subjectId,
      })
      .from(alerts)
      .where(and(inArray(alerts.kind, [...alertKinds]), inArray(alerts.subjectId, subjects)))
      .orderBy(alerts.kind, alerts.subjectId)
      .for('update')
    for (const found of rows) {
      if (found.subjectId !== id) continue
      if (!open.has(found.kind) || found.doneAt === null) open.set(found.kind, found)
    }
  }
  if (account) await lockAccountRow(stx)
  stx.rows.claim('payment', [id])
  const [payment] = await stx.tx.select().from(payments).where(eq(payments.id, id)).for('update')
  if (payment === undefined || isTableKind(payment.kind)) return refused(null, 'payment_missing')
  return { payment, alerts: open }
}

/** A table's kind of payment, which its route locks whole. */
function isTableKind(kind: string): boolean {
  return (TABLE_PAYMENT_KINDS as readonly string[]).includes(kind)
}

/** The most refunds one reading carries: a provider's list stops well before it. */
export const REFUND_LIST_CAP = 1_000

/** One refund as the provider lists it, in the database's words. */
export interface ObservedRefund {
  readonly ref: string
  readonly amountMinor: number
  readonly failed: boolean
  /** The provider holds it: asked for, not made yet (#1398). */
  readonly pending: boolean
  /** Our refund row stamped on a refund Restro made (`refundLine`); none on the venue's own. */
  readonly restroRefundId?: string | undefined
}

/** What the provider says was refunded: its refunds that did not fail. */
export function refundTotalMinor(refunds: readonly ObservedRefund[]): number {
  return refunds
    .filter((refund) => !refund.failed)
    .reduce((total, refund) => addMinor(total, refund.amountMinor), 0)
}

/**
 * Whether the provider gave a whole charge back, by what one reading shows: its refunds that count
 * (`refundTotalMinor`) come to all of it, and it holds none of them (`refundMadeInFull`). Refunds
 * that were not read (null) say nothing.
 */
export function refundsCoverCharge(
  refunds: readonly ObservedRefund[] | null,
  capturedMinor: number,
): boolean {
  return (
    refunds !== null &&
    refundMadeInFull({
      capturedMinor,
      refundedMinor: refundTotalMinor(refunds),
      heldMinor: refundTotalMinor(refunds.filter((refund) => refund.pending)),
    })
  )
}

/**
 * Whether one reading shows a refund of a charge that failed while nothing speaks for its money: the
 * refunds made or held do not come to the whole charge, and none that the provider lists after it is of
 * as much. The provider lists the oldest first.
 */
export function refundFailedForGood(
  refunds: readonly ObservedRefund[],
  capturedMinor: number,
): boolean {
  if (refundTotalMinor(refunds) >= capturedMinor) return false
  return refunds.some(
    (refund, index) =>
      refund.failed &&
      !refunds
        .slice(index + 1)
        .some((later) => !later.failed && later.amountMinor >= refund.amountMinor),
  )
}

/** `a - b`, stopping at nothing: a total from before the ids may be less than its rows. */
function lessMinor(a: number, b: number): number {
  return b > a ? 0 : subtractMinor(a, b)
}

/** What one reading of a payment's refunds changed on record. */
export interface ReconciledRefunds {
  readonly added: number
  readonly failed: number
  readonly named: number
  readonly unmatched: number
  /** Restro's own refunds the provider's list now shows as made (a line refund read back). */
  readonly confirmed: number
  /** Refunds on record this reading first found held by the provider (#1398). */
  readonly held: number
  /** Refunds on record as held that this reading found made, Restro's own and the venue's. */
  readonly released: number
  /** Refunds made outside Restro that are told as made by this reading: new ones and released ones. */
  readonly madeOutside: number
  /** When the last of `madeOutside` was first found held; null where one was made at first sight. */
  readonly outsideSince: Date | null
  /** Refunds that carry our stamp and have no row of ours: made with Restro's key, not by Restro. */
  readonly stray: number
  /** The new rows of those refunds, oldest first: the stop that follows names the first (#503). */
  readonly strayRows: readonly { readonly refundId: string; readonly amountMinor: number }[]
}

/**
 * Brings the payment's refund rows in line with the provider's list (`refunds`, oldest first), by
 * the provider's id, never by an amount:
 * - A refund with no row is new: one row, one `record` Log entry and one alert for the venue's
 *   group. A refund that failed before Restro ever saw it makes no row: it has no storno to do.
 * - A refund the list says failed marks its row, and its alert closes. A row already answered is
 *   left for the accountant (Tonight reads it from the row).
 * - A refund the list says is held (`pending`, #1398) is on record as held, and told as held: nothing
 *   asks for its storno and no line says it was made. The reading that finds it made tells that.
 * - A refund that ended as not known (#1412) and is listed again is what the list says of it: held,
 *   made or failed, whatever a person answered meanwhile.
 * - A held one the list doesn't hold stays as it is, and `totalMinor` counts it (`unlistedRefundsMinor`):
 *   only `payment.refund_held` ends it, as not known.
 * - A row the list contradicts (back after failing, or more on the rows than the list adds up to:
 *   neither documented) is left as it is and counted `unmatched`, and the worker logs it.
 *
 * Rows and totals from before migration 0044 have no id, and a reading can't count them twice:
 * - A row with no id is given the id of a refund of exactly its amount, active refunds first, with
 *   no new Log entry or alert: it is that refund, already told. If that refund failed, the row is
 *   marked like any other.
 * - What the stored total holds beyond the rows with an id (`recorded`) stands for refunds already
 *   counted: a row of two refunds read at once, or a refund made before the rows existed. Refunds
 *   with no row use it up, oldest first, and make none; a refund it can't cover is new. Once every
 *   refund has a row, the stored total is what those rows add up to and `recorded` is nothing, so
 *   it can't hide a new refund.
 */
export async function reconcileRefunds(
  stx: ServiceTx,
  locked: RefundLocked,
  refunds: readonly ObservedRefund[],
  /** What the payment's total becomes: what the list adds up to, and `unlistedRefundsMinor`. */
  totalMinor: number,
  /**
   * For a reading of one card of a group payment (#546): that card's rows only, and what the card
   * held as refunded before. Left out, the payment's own rows and total, as ever.
   */
  card?: { readonly holdId: string; readonly refundedMinor: number },
  /** `nightly`: the worker's backup read of the night's refunds found them (#503), not a notice. */
  found?: 'nightly',
): Promise<ReconciledRefunds> {
  const { payment } = locked
  const rows = await stx.tx
    .select()
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.paymentId, payment.id),
        card === undefined ? undefined : eq(paymentRefunds.holdId, card.holdId),
      ),
    )
    .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
    .for('update')
  const byRef = new Map<string, RefundRow>()
  let recorded = card?.refundedMinor ?? payment.refundedMinor
  let rowsMinor = 0
  for (const row of rows) {
    if (row.providerRefundRef !== null) byRef.set(row.providerRefundRef, row)
    if (row.failedAt !== null) continue
    // A refund Restro sent that has no provider id yet is not in the provider's total.
    if (ownRefund(row) && row.providerRefundRef === null) continue
    rowsMinor = addMinor(rowsMinor, row.amountMinor)
    if (row.providerRefundRef !== null) recorded = lessMinor(recorded, row.amountMinor)
  }

  let named = 0
  // A refund Restro made carries its row's id: the row is named by it even when the answer of the
  // call was lost, and never by an amount.
  for (const refund of refunds) {
    if (refund.restroRefundId === undefined || byRef.has(refund.ref)) continue
    const row = rows.find((r) => r.id === refund.restroRefundId && ownRefund(r))
    if (
      row === undefined ||
      row.providerRefundRef !== null ||
      row.amountMinor !== refund.amountMinor
    ) {
      continue
    }
    await stx.tx
      .update(paymentRefunds)
      .set({ providerRefundRef: refund.ref, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(paymentRefunds.id, row.id))
    row.providerRefundRef = refund.ref
    byRef.set(refund.ref, row)
    // Named now, it is one of the provider's refunds: counted with them, and taken off below where
    // the provider says that it failed.
    if (row.failedAt === null) rowsMinor = addMinor(rowsMinor, row.amountMinor)
    named += 1
  }
  const unnamed = rows.filter(
    (row) => row.providerRefundRef === null && row.failedAt === null && row.origin === 'provider',
  )
  const activeFirst = [...refunds.filter((r) => !r.failed), ...refunds.filter((r) => r.failed)]
  for (const refund of activeFirst) {
    if (byRef.has(refund.ref)) continue
    const at = unnamed.findIndex((row) => row.amountMinor === refund.amountMinor)
    const row = unnamed[at]
    if (row === undefined) continue
    unnamed.splice(at, 1)
    await stx.tx
      .update(paymentRefunds)
      .set({ providerRefundRef: refund.ref, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(paymentRefunds.id, row.id))
    byRef.set(refund.ref, row)
    recorded = lessMinor(recorded, row.amountMinor)
    named += 1
  }

  let added = 0
  let failed = 0
  let unmatched = 0
  let confirmed = 0
  let held = 0
  let released = 0
  let madeOutside = 0
  let madeAtOnce = false
  let outsideSince: Date | null = null
  let stray = 0
  const strayRows: { refundId: string; amountMinor: number }[] = []
  const notThrough: RefundRow[] = []
  for (const refund of refunds) {
    const row = byRef.get(refund.ref)
    if (row === undefined) {
      if (refund.failed) continue
      if (refund.restroRefundId !== undefined) stray += 1
      if (refund.amountMinor <= recorded) {
        recorded = subtractMinor(recorded, refund.amountMinor)
        continue
      }
      const addedId = await addRefundRow(stx, locked, refund, card?.holdId ?? null, found)
      if (refund.restroRefundId !== undefined) {
        strayRows.push({ refundId: addedId, amountMinor: refund.amountMinor })
      }
      rowsMinor = addMinor(rowsMinor, refund.amountMinor)
      added += 1
      if (!refund.pending) {
        madeOutside += 1
        madeAtOnce = true
      }
    } else if (refund.failed && row.failedAt === null) {
      notThrough.push(row)
      rowsMinor = subtractMinor(rowsMinor, row.amountMinor)
      failed += 1
    } else if (refund.pending && !refund.failed && row.failedAt === null) {
      if (refundHeld(row)) continue
      await holdRefund(stx, locked, row)
      held += 1
    } else if (!refund.failed && row.failedAt === null && row.pendingAt !== null) {
      // Held until now, or not known for a while, and made.
      if (ownRefund(row)) {
        await confirmRefund(stx, locked, row)
        confirmed += 1
      } else {
        await releaseOutside(stx, locked, row, found)
        madeOutside += 1
        if (outsideSince === null || row.pendingAt > outsideSince) outsideSince = row.pendingAt
      }
      released += 1
    } else if (
      !refund.failed &&
      row.failedAt === null &&
      ownRefund(row) &&
      row.confirmedAt === null
    ) {
      // Read back: only now is the refund "refunded" for the guest (D72).
      await confirmRefund(stx, locked, row)
      confirmed += 1
    } else if (!refund.failed && row.failedAt !== null) {
      // Back after failing: not documented, and the row stays marked. The total counts it, so it
      // must not count as `recorded` for a later refund.
      recorded = lessMinor(recorded, refund.amountMinor)
      // Except where nobody knew how it ended (#1290): the provider does.
      if (await reviveNotRefunded(stx, payment, row, refund.ref)) {
        if (refund.pending) {
          await holdRefund(stx, locked, row)
          held += 1
        } else if (ownRefund(row)) {
          await confirmRefund(stx, locked, row)
          confirmed += 1
        } else {
          await releaseOutside(stx, locked, row, found)
          madeOutside += 1
          released += 1
          const since = row.pendingAt ?? row.seenAt
          if (outsideSince === null || since > outsideSince) outsideSince = since
        }
        rowsMinor = addMinor(rowsMinor, row.amountMinor)
      } else {
        unmatched += 1
      }
    }
  }
  // Last, once every other row stands as the list says: the next try's amount is worked out from
  // what this reading leaves of the card (`nextTryMinor`).
  for (const row of notThrough) await markRefundFailed(stx, locked, row, totalMinor)
  await settleTwiceAlerts(
    stx,
    payment,
    refunds.flatMap((refund) => {
      const row = byRef.get(refund.ref)
      if (row === undefined || row.failedAt === null) return []
      return [{ refundId: row.id, made: !refund.failed && !refund.pending }]
    }),
  )
  await settleFailedAlerts(stx, payment)
  if (rowsMinor > totalMinor) unmatched += 1
  return {
    added,
    failed,
    named,
    unmatched,
    confirmed,
    held,
    released,
    madeOutside,
    outsideSince: madeAtOnce ? null : outsideSince,
    stray,
    strayRows,
  }
}

/**
 * The provider holds a refund on record (#1398): it is not made, whatever was written before. The app
 * before migration 0108 confirmed such a refund at its first reading, and an older reading can be
 * written after a newer one: the next reading, at most an hour later, puts both right. A refund made
 * outside Restro gets its Log line; Restro's own has "refund being sent" already.
 */
async function holdRefund(stx: ServiceTx, locked: RefundLocked, row: RefundRow): Promise<void> {
  await stx.tx
    .update(paymentRefunds)
    .set({
      pendingAt: sql`now()`,
      confirmedAt: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentRefunds.id, row.id))
  if (!ownRefund(row)) await logSeen(stx, locked, row, 'held')
}

/**
 * A refund made outside Restro that the provider held is made (#1398): from now on it reads as one
 * that was made at its first reading, its storno is asked for in the service day it was first seen
 * on, and the venue's group is told. The owners were told that it was started, where that push went
 * out; then they get no second one. Where the refund was told as made before (by the app before
 * migration 0108, or by a newer reading written first), nobody is told again; nor where somebody
 * recorded its storno, or that no receipt was printed, while nobody knew how it ended (#1412). What a
 * person answered about it then is over: the provider says it.
 */
async function releaseOutside(
  stx: ServiceTx,
  locked: RefundLocked,
  row: RefundRow,
  found: 'nightly' | undefined,
): Promise<void> {
  const { payment } = locked
  await stx.tx
    .update(paymentRefunds)
    .set({
      pendingAt: null,
      unknownAt: null,
      answer: null,
      answeredAt: null,
      answeredBy: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentRefunds.id, row.id))
  await closeHeldAlert(stx, row)
  await logSeen(stx, locked, row, 'seen')
  if (row.stornoAt !== null || row.noReceiptAt !== null) return
  const told = await stx.tx
    .select({ id: alerts.id, details: alerts.details, doneAt: alerts.doneAt })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_REFUNDED_KIND),
        eq(alerts.subjectId, payment.id),
        sql`${alerts.details} ->> 'refundId' = ${row.id}`,
      ),
    )
  const heldOnes = told.filter((alert) => alert.details.held === true)
  await closeAlertRows(
    stx,
    heldOnes.filter((alert) => alert.doneAt === null),
  )
  if (heldOnes.length < told.length) return
  const ownersTold = heldOnes.find(
    (alert) =>
      alert.details.ownersToldBy !== undefined || readDelivery(alert.details).push !== undefined,
  )
  await insertRefundAlert(stx, payment, row.id, {
    amountMinor: row.amountMinor,
    seenAt: await stx.dbNow(),
    noReceipt: await noReceiptOf(stx, payment, row.holdId),
    held: false,
    ...(found === undefined ? {} : { found }),
    ...(ownersTold === undefined ? {} : { ownersToldBy: ownersTold.id }),
  })
}

/**
 * Records that nobody knows how a refund ended that the provider has (#1412): Restro was removed from
 * the account (`access_lost`), or the provider's complete list doesn't hold a refund it held
 * (`not_listed`). Nothing says that it was made or that it failed, so its amount goes on counting as
 * asked for: `pending_at` stays, or is set for one of Restro's own that no reading ever showed, whose
 * amount then joins `refunded_minor`. A person finds out at the provider (`payment.refund_answer`), and
 * a later reading that shows the refund wins over both. The caller locked the payment, the row and the
 * alerts of `NOT_KNOWN_ALERT_KINDS`.
 */
export async function recordNotKnown(
  stx: ServiceTx,
  payment: RefundPayment,
  row: RefundRow,
  reason: 'access_lost' | 'not_listed',
): Promise<void> {
  await stx.tx
    .update(paymentRefunds)
    .set({
      unknownAt: sql`now()`,
      pendingAt: sql`coalesce(${paymentRefunds.pendingAt}, now())`,
      confirmedAt: null,
      answer: null,
      answeredAt: null,
      answeredBy: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentRefunds.id, row.id))
  if (row.pendingAt === null) await countRefund(stx, payment, row, 'add')
  await logNotKnown(stx, payment, row, reason)
  await closeHeldAlert(stx, row)
  await closeRefundAlert(stx, payment, row)
}

/** The alerts that `recordNotKnown` and `countRefund` may close or bring back. */
export const NOT_KNOWN_ALERT_KINDS = [
  PAYMENT_REFUNDED_KIND,
  PAYMENT_REFUND_HELD_KIND,
  PAYMENT_UNCONFIRMED_KIND,
] as const

/** The Log's line that nobody knows whether a refund went through. */
export async function logNotKnown(
  stx: ServiceTx,
  payment: RefundPayment,
  row: Pick<RefundRow, 'id' | 'amountMinor' | 'holdId'>,
  reason: 'access_lost' | 'not_listed',
): Promise<void> {
  await stx.log({
    kind: 'payment.refund_unknown',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState: 'unknown',
    reason,
    details: {
      refundId: row.id,
      amountMinor: row.amountMinor,
      providerKind: payment.providerKind,
      ...cardOf(row),
    },
  })
}

/**
 * What `refunded_minor` still counts of a card or a payment of one card although the provider's
 * complete list doesn't hold it: refunds it held before. Leaving them out would let the same money be
 * given back twice, for nobody knows how they ended (#1412). Nothing where the list holds them all.
 */
export async function unlistedRefundsMinor(
  stx: ServiceTx,
  paymentId: string,
  holdId: string | null,
  refunds: readonly ObservedRefund[],
): Promise<number> {
  const rows = await stx.tx
    .select({ ref: paymentRefunds.providerRefundRef, amountMinor: paymentRefunds.amountMinor })
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.paymentId, paymentId),
        holdId === null ? undefined : eq(paymentRefunds.holdId, holdId),
        isNotNull(paymentRefunds.providerRefundRef),
        isNotNull(paymentRefunds.pendingAt),
        isNull(paymentRefunds.failedAt),
      ),
    )
  return rows
    .filter((row) => !refunds.some((refund) => refund.ref === row.ref))
    .reduce((total, row) => addMinor(total, row.amountMinor), 0)
}

/**
 * Adds a refund to `refunded_minor`, of its card and of the payment, or takes it off, when no reading
 * of the provider does it: nobody can read how it ended (#1412). Never above what was charged, and never
 * below what the other refunds on record come to. A card that is no part of what the payment took
 * (`observeCard`) leaves the payment's total as it is. The caller locked the payment and the alerts.
 */
export async function countRefund(
  stx: ServiceTx,
  payment: RefundPayment,
  row: Pick<RefundRow, 'id' | 'holdId' | 'amountMinor'>,
  way: 'add' | 'take',
): Promise<void> {
  const [hold] =
    row.holdId === null
      ? []
      : await stx.tx.select().from(paymentHolds).where(eq(paymentHolds.id, row.holdId))
  const { capturedMinor, refundedMinor } = hold ?? payment
  if (capturedMinor === null) return
  const others =
    way === 'add'
      ? []
      : await stx.tx
          .select({ amountMinor: paymentRefunds.amountMinor })
          .from(paymentRefunds)
          .where(
            and(
              eq(paymentRefunds.paymentId, payment.id),
              row.holdId === null ? undefined : eq(paymentRefunds.holdId, row.holdId),
              ne(paymentRefunds.id, row.id),
              isNull(paymentRefunds.failedAt),
              or(
                eq(paymentRefunds.origin, 'provider'),
                isNotNull(paymentRefunds.confirmedAt),
                isNotNull(paymentRefunds.pendingAt),
              ),
            ),
          )
  const standing = others.reduce((total, other) => addMinor(total, other.amountMinor), 0)
  const next = Math.min(
    capturedMinor,
    way === 'add'
      ? addMinor(refundedMinor, row.amountMinor)
      : Math.max(standing, lessMinor(refundedMinor, row.amountMinor)),
  )
  if (hold !== undefined) {
    await stx.tx
      .update(paymentHolds)
      .set({ refundedMinor: next, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(paymentHolds.id, hold.id))
    if (payment.capturedMinor === null || noReceiptFor(payment, hold)) return
  }
  const total =
    hold === undefined ? next : addMinor(lessMinor(payment.refundedMinor, refundedMinor), next)
  await stx.tx
    .update(payments)
    .set({ refundedMinor: total, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(payments.id, payment.id))
  await followPaidTwice(stx, payment, total)
}

/**
 * The row of a payment answered "Paid twice" follows its refunded total (D221). Once all of it is
 * asked for or made, the row leaves Tonight, so nobody refunds it a second time. Where a refund then
 * did not go through and less than all of it is left (#1398), the same row comes back as it was, and
 * told to nobody again. `payment` is as stored before this total, so the same reading written
 * twice brings it back once. Only the full refund ever closes this row: it has no Done button, and
 * the end of the day leaves it.
 */
export async function followPaidTwice(
  stx: ServiceTx,
  payment: RefundPayment,
  refundedMinor: number,
): Promise<void> {
  if (paidTwiceEnded({ ...payment, refundedMinor })) {
    await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_UNCONFIRMED_KIND))
  } else if (paidTwiceEnded(payment)) {
    await reopenAlertRows(stx, payment.id, PAYMENT_UNCONFIRMED_KIND, PAID_TWICE_DETAIL)
  }
}

/** Closes the alert that a refund was held for a day (#1398): it is made, failed, or not known. */
async function closeHeldAlert(
  stx: ServiceTx,
  row: Pick<RefundRow, 'id' | 'paymentId'>,
): Promise<void> {
  await closeAlertRows(
    stx,
    await openAlertsOf(stx, row.paymentId, PAYMENT_REFUND_HELD_KIND, row.id),
  )
}

/** The Log's line about a refund made outside Restro: held by the provider, made, or failed. */
async function logSeen(
  stx: ServiceTx,
  locked: RefundLocked,
  row: Pick<RefundRow, 'id' | 'amountMinor' | 'holdId'>,
  toState: 'held' | 'seen' | 'failed',
): Promise<void> {
  const { payment } = locked
  await stx.log({
    kind: 'payment.refund_seen',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState,
    details: {
      refundId: row.id,
      amountMinor: row.amountMinor,
      providerKind: payment.providerKind,
      ...cardOf(row),
    },
  })
}

/**
 * A person recorded "It wasn't refunded", and the provider says that the refund was made (#1290): the
 * row no longer counts as failed, so its money is in every total again. The answer and who gave it
 * stay on the row. Two rows of one line or card can't both stand (the unique indexes): where the money
 * was asked back again meanwhile, the new refund ends unsent (`endRepeat`), whoever ended this one.
 * Where the new one may have gone through, both stay as they are, told as any refund back after
 * failing. True where the row stands again. The caller locked it.
 */
export async function reviveNotRefunded(
  stx: ServiceTx,
  payment: RefundPayment,
  row: RefundRow,
  /** *Backend*: the provider's id of the refund, which names the row from now on. */
  providerRefundRef: string,
): Promise<boolean> {
  if (row.unknownAt === null) return false
  const repeat = await askedAgain(stx, payment, row)
  if (repeat === null) {
    if (standingAnswer(row) !== 'not_refunded') return false
  } else if (!(await endRepeat(stx, payment, row, repeat))) {
    return false
  }
  await stx.tx
    .update(paymentRefunds)
    .set({ failedAt: null, providerRefundRef, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(paymentRefunds.id, row.id))
  row.failedAt = null
  // Only now: on a line of several parts the alert stays open while this one stands.
  if (repeat !== null) await closeRefundAlert(stx, payment, repeat)
  return true
}

/**
 * Ends a refund asked for again, because the first one did go through after all (#1290): it is not
 * sent, and not tried again. A storno already recorded on it was for this money, so it moves to the
 * first; where that one has its own, it stays, and the manager is told that one is too many
 * (`refundsFailed`). False, and nothing changed, where the provider may have it: it was
 * sent, or a call of it is open. The caller holds the payment's lock, which `attempting` takes too, so
 * no call can begin meanwhile.
 */
async function endRepeat(
  stx: ServiceTx,
  payment: RefundPayment,
  first: RefundRow,
  repeat: RefundRow,
): Promise<boolean> {
  if (repeat.providerRefundRef !== null || repeat.answer !== null) return false
  const [call] = await stx.tx
    .select({ open: refundCallOpenSql })
    .from(paymentRefunds)
    .where(eq(paymentRefunds.id, repeat.id))
  if (call?.open !== false) return false
  const moves = repeat.stornoAt !== null && first.stornoAt === null
  await stx.tx
    .update(paymentRefunds)
    .set({
      failedAt: sql`now()`,
      ...(moves ? { stornoAt: null, stornoBy: null } : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentRefunds.id, repeat.id))
  if (moves) {
    await stx.tx
      .update(paymentRefunds)
      .set({ stornoAt: repeat.stornoAt, stornoBy: repeat.stornoBy })
      .where(eq(paymentRefunds.id, first.id))
  }
  await stx.log({
    kind: 'payment.refund_sent',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState: 'failed',
    reason: 'already_refunded',
    details: {
      refundId: repeat.id,
      amountMinor: repeat.amountMinor,
      providerKind: payment.providerKind,
      ...cardOf(repeat),
    },
  })
  return true
}

/** The other refund of the same line or card that stands, or null: the money was asked back again. */
export async function askedAgain(
  stx: ServiceTx,
  payment: RefundPayment,
  row: RefundRow,
): Promise<RefundRow | null> {
  // One made outside Restro names no line: nothing says that another gave the same money back.
  if (!ownRefund(row)) return null
  const [other] = await stx.tx
    .select()
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.paymentId, payment.id),
        eq(paymentRefunds.origin, row.origin),
        row.linePosition === null
          ? isNull(paymentRefunds.linePosition)
          : eq(paymentRefunds.linePosition, row.linePosition),
        row.holdId === null ? isNull(paymentRefunds.holdId) : eq(paymentRefunds.holdId, row.holdId),
        isNull(paymentRefunds.failedAt),
        ne(paymentRefunds.id, row.id),
      ),
    )
    .limit(1)
  return other ?? null
}

/** A refund Restro sent, read back in the provider's list and not failed: its row is confirmed. */
async function confirmRefund(stx: ServiceTx, locked: RefundLocked, row: RefundRow): Promise<void> {
  const { payment } = locked
  await stx.tx
    .update(paymentRefunds)
    .set({ confirmedAt: sql`now()`, pendingAt: null, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(paymentRefunds.id, row.id))
  await closeHeldAlert(stx, row)
  await stx.log({
    kind: 'payment.refund_sent',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState: 'confirmed',
    details: {
      refundId: row.id,
      amountMinor: row.amountMinor,
      providerKind: payment.providerKind,
      ...cardOf(row),
    },
  })
}

/**
 * A refund the provider says did not go through: its row is marked and its alert closes. One card's
 * refund of a group payment's line is tried again instead (`afterRefundFailed`).
 */
async function markRefundFailed(
  stx: ServiceTx,
  locked: RefundLocked,
  row: RefundRow,
  refundedMinor: number,
): Promise<void> {
  await stx.tx
    .update(paymentRefunds)
    .set({ failedAt: sql`now()`, pendingAt: null, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(paymentRefunds.id, row.id))
  await closeHeldAlert(stx, row)
  await logSeen(stx, locked, row, 'failed')
  await afterRefundFailed(stx, locked, row, refundedMinor)
}

/** The card of a group payment a refund went to, for the Log's details; nothing on one card. */
export function cardOf(row: Pick<RefundRow, 'holdId'>): { holdId?: string } {
  return row.holdId === null ? {} : { holdId: row.holdId }
}

export { REFUND_CARD_TRIES } from './share-refund-state'

/**
 * The payments one line's refund may go to (D181, #683): a bill that took a party's prepayment off
 * and that prepayment, whichever of the two is locked; null for any other payment, whose line's
 * refund stays on itself. Plain reads: the other payment is not locked (`LOCK_RANKS`).
 */
export async function advanceLinePayments(
  stx: ServiceTx,
  payment: RefundPayment,
): Promise<readonly string[] | null> {
  if (payment.kind === 'prepayment' && payment.reservationId !== null) {
    const [bill] = await stx.tx
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.venueId, stx.venueId),
          eq(payments.advanceReservationId, payment.reservationId),
          advanceHeld(payments),
        ),
      )
    return bill === undefined ? null : [payment.id, bill.id]
  }
  if (payment.advanceMinor === 0) return null
  const prepayment = await advancePrepaymentOf(stx.tx, payment)
  return prepayment === null ? [payment.id] : [payment.id, prepayment.id]
}

/**
 * What the next try of a refund that did not go through asks for (#1290): as much as the failed row,
 * and never above what the card still holds: what was captured, less what went back (the venue's own
 * refunds in its provider's dashboard included), less Restro's other refunds of it that are not read
 * back yet. Nothing once nothing is left.
 */
async function nextTryMinor(
  stx: ServiceTx,
  payment: RefundPayment,
  row: RefundRow,
  refundedMinor?: number,
): Promise<number> {
  const [hold] =
    row.holdId === null
      ? []
      : await stx.tx
          .select({
            capturedMinor: paymentHolds.capturedMinor,
            refundedMinor: paymentHolds.refundedMinor,
          })
          .from(paymentHolds)
          .where(eq(paymentHolds.id, row.holdId))
  const card = row.holdId === null ? payment : hold
  const standing = await stx.tx
    .select({ amountMinor: paymentRefunds.amountMinor })
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.paymentId, payment.id),
        row.holdId === null ? isNull(paymentRefunds.holdId) : eq(paymentRefunds.holdId, row.holdId),
        inArray(paymentRefunds.origin, [...OWN_REFUND_ORIGINS]),
        isNull(paymentRefunds.failedAt),
        isNull(paymentRefunds.confirmedAt),
        isNull(paymentRefunds.pendingAt),
        ne(paymentRefunds.id, row.id),
      ),
    )
  let left = lessMinor(card?.capturedMinor ?? 0, refundedMinor ?? card?.refundedMinor ?? 0)
  for (const other of standing) left = lessMinor(left, other.amountMinor)
  return Math.min(left, row.amountMinor)
}

/**
 * After a refund row did not go through. One card's refund of a group payment's line, and one part
 * of a line's refund on a bill that used a party's prepayment (D181: the card's or the prepayment's),
 * is tried again, as a new row of the same payment with the day the staff tapped, until its tries
 * run out; the line reads "refund being sent" meanwhile (D72). The new row asks for as much as the
 * failed one, or for what is left of the card where that is less (`nextTryMinor`); with nothing left
 * there is no new try. One whose result was not known for a while (`unknown_at`, #1290) is never
 * tried again by itself: a person may have given that money back meanwhile. The alert about the
 * refund closes only once no row of the line stands any more; on a payment with one card, at once.
 * Where no try is left and the guest still has to get money back that the provider had listed as
 * refunded, the venue's people are told (#1412, `settleFailedAlerts`).
 */
export async function afterRefundFailed(
  stx: ServiceTx,
  locked: RefundLocked,
  row: RefundRow,
  /** What a reading just showed as refunded of the card; left out, what is stored. */
  refundedMinor?: number,
): Promise<void> {
  await tryAgainOrEnd(stx, locked, row, refundedMinor)
  await settleFailedAlerts(stx, locked.payment, { payment: locked.payment, row })
}

/** `afterRefundFailed`: the next try, or the end of the refund's alert. */
async function tryAgainOrEnd(
  stx: ServiceTx,
  locked: RefundLocked,
  row: RefundRow,
  refundedMinor: number | undefined,
): Promise<void> {
  const { payment } = locked
  if (row.unknownAt !== null) return closeRefundAlert(stx, payment, row)
  // A card's whole refund of a group payment that ended before its close (D202, #1068) is tried
  // again, as a new row with its own key, until its tries run out; the lines go back only once it
  // is sent or its last try failed (`payment.undone`), and Tonight lists that last try for a
  // manager (`refundsFailed`).
  if (row.origin === 'share_ended' && row.holdId !== null) {
    const tries = await stx.tx
      .select({ id: paymentRefunds.id })
      .from(paymentRefunds)
      .where(
        and(
          eq(paymentRefunds.paymentId, payment.id),
          eq(paymentRefunds.origin, 'share_ended'),
          eq(paymentRefunds.holdId, row.holdId),
        ),
      )
    if (tries.length >= REFUND_CARD_TRIES) return
    const amountMinor = await nextTryMinor(stx, payment, row, refundedMinor)
    // The venue gave the rest back itself: nothing is left to try (`shareRefundsEnded`).
    if (amountMinor === 0) return
    const id = newId('rf')
    await stx.tx.insert(paymentRefunds).values({
      id,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      paymentId: payment.id,
      origin: 'share_ended',
      holdId: row.holdId,
      amountMinor,
      seenAt: await stx.dbNow(),
      serviceDate: row.serviceDate,
      ...stx.provenance,
    })
    await stx.log({
      kind: 'payment.refund_requested',
      paymentId: payment.id,
      ...refundPlaceOf(payment),
      toState: 'requested',
      reason: 'retry',
      details: {
        refundId: id,
        retryOf: row.id,
        amountMinor,
        ...cardOf(row),
        providerKind: payment.providerKind,
      },
    })
    return
  }
  const lineRows = await sharedLineRows(stx, payment, row)
  if (lineRows === null) return closeRefundAlert(stx, payment, row)
  const tries = lineRows.filter(
    (other) => other.paymentId === payment.id && other.holdId === row.holdId,
  ).length
  const amountMinor =
    tries < REFUND_CARD_TRIES ? await nextTryMinor(stx, payment, row, refundedMinor) : 0
  if (amountMinor > 0) {
    const id = newId('rf')
    await stx.tx.insert(paymentRefunds).values({
      id,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      paymentId: payment.id,
      origin: 'line',
      linePosition: row.linePosition,
      holdId: row.holdId,
      amountMinor,
      seenAt: await stx.dbNow(),
      serviceDate: row.serviceDate,
      ...stx.provenance,
    })
    await stx.log({
      kind: 'payment.refund_requested',
      paymentId: payment.id,
      ...refundPlaceOf(payment),
      toState: 'requested',
      reason: 'retry',
      details: {
        refundId: id,
        retryOf: row.id,
        amountMinor,
        line: row.linePosition,
        ...cardOf(row),
        providerKind: payment.providerKind,
      },
    })
    return
  }
  // The part's tries ran out, or nothing is left to give back: the Log and the end of the night show
  // it did not go through (148).
  await closeRefundAlert(stx, payment, row)
}

/**
 * The refund rows of the line a refund is a part of, itself included: every card's of a group payment,
 * both payments' of a bill that used a party's prepayment. Null for a refund that is on its own.
 */
async function sharedLineRows(
  stx: ServiceTx,
  payment: RefundPayment,
  row: RefundRow,
): Promise<readonly RefundRow[] | null> {
  if (row.origin !== 'line' || row.linePosition === null) return null
  const shared = row.holdId !== null ? [payment.id] : await advanceLinePayments(stx, payment)
  if (shared === null) return null
  return stx.tx
    .select()
    .from(paymentRefunds)
    .where(
      and(
        inArray(paymentRefunds.paymentId, [...shared]),
        eq(paymentRefunds.origin, 'line'),
        eq(paymentRefunds.linePosition, row.linePosition),
      ),
    )
}

/**
 * The alert about a refund that ended with no storno to ask for now closes: it did not go through, or
 * its result isn't known (#1290). One that shares its line with other parts closes only once none of
 * them stands. The caller locked the alerts of every payment of the line.
 */
export async function closeRefundAlert(
  stx: ServiceTx,
  payment: RefundPayment,
  row: RefundRow,
): Promise<void> {
  const lineRows = await sharedLineRows(stx, payment, row)
  if (lineRows === null) {
    await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_REFUNDED_KIND, row.id))
    return
  }
  if (
    lineRows.some(
      (other) => other.id !== row.id && other.failedAt === null && !refundNotKnown(other),
    )
  ) {
    return
  }
  for (const other of lineRows) {
    await closeAlertRows(
      stx,
      await openAlertsOf(stx, other.paymentId, PAYMENT_REFUNDED_KIND, other.id),
    )
  }
}

/**
 * A new refund, one with no row of ours: made in the provider's dashboard or anywhere outside Restro
 * (Restro's software knows only its own refunds, by its mark; the three limits of #503). Its row, its
 * Log entry and one alert, which tells the venue's group and pushes its amount to the owners. One the
 * provider holds (#1398) is told to the owners alone: the group's words ask for the storno, and that
 * waits until the refund is made (`releaseOutside`).
 */
async function addRefundRow(
  stx: ServiceTx,
  locked: RefundLocked,
  refund: ObservedRefund,
  holdId: string | null,
  found: 'nightly' | undefined,
): Promise<string> {
  const { payment } = locked
  const id = newId('rf')
  const seenAt = await stx.dbNow()
  await stx.tx.insert(paymentRefunds).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    paymentId: payment.id,
    holdId,
    providerRefundRef: refund.ref,
    amountMinor: refund.amountMinor,
    seenAt,
    serviceDate: stx.serviceDate,
    pendingAt: refund.pending ? seenAt : null,
    ...stx.provenance,
  })
  await logSeen(
    stx,
    locked,
    { id, amountMinor: refund.amountMinor, holdId },
    refund.pending ? 'held' : 'seen',
  )
  await insertRefundAlert(stx, payment, id, {
    amountMinor: refund.amountMinor,
    seenAt,
    noReceipt: await noReceiptOf(stx, payment, holdId),
    held: refund.pending,
    ...(found === undefined ? {} : { found }),
  })
  return id
}

/**
 * `noReceiptFor` the card of a refund; false for a refund of no card. True for every refund of a
 * payment answered "Paid twice": the receipt is for the other payment.
 */
export async function noReceiptOf(
  stx: ServiceTx,
  payment: RefundPayment,
  holdId: string | null,
): Promise<boolean> {
  if (paidTwice(payment)) return true
  if (holdId === null) return false
  const [hold] = await stx.tx
    .select({ state: paymentHolds.state, reason: paymentHolds.reason })
    .from(paymentHolds)
    .where(and(eq(paymentHolds.id, holdId), eq(paymentHolds.paymentId, payment.id)))
  return hold !== undefined && noReceiptFor(payment, hold)
}

/** What the alert about a refund outside Restro says beyond Restro's own (#503). */
export interface OutsideRefund {
  readonly amountMinor: number
  /** When Restro saw it, or saw that it was made after it was held: the time the push names. */
  readonly seenAt: Date
  /** Found by the nightly backup read rather than by a notice. */
  readonly found?: 'nightly'
  /** No receipt covers the card's money (#1290): the venue's group is asked for no storno. */
  readonly noReceipt: boolean
  /** The provider holds it (#1398): the push says it was started, and the group is not told yet. */
  readonly held: boolean
  /** The alert that told the owners of this refund already: this one is kept from their push. */
  readonly ownersToldBy?: string
}

/**
 * The venue's group is told once, with the table and the payment's day and no amount (decision log
 * 5.8): the storno itself is the to-do read from the refund row. A refund outside Restro (`outside`)
 * also carries its amount, currency and time for the owners' push (#503), which only a push reads;
 * Restro's own refunds (`refundLine`'s rows, written first) carry none and push nothing. The
 * payment's table may be none (a prepayment): the details then hold null, and no word assumes one. The
 * group is not told of a refund that owes no storno (`noReceipt`): its words ask for one. Where nobody
 * knows whether a receipt was printed (`receiptNotKnown`, #1290), the details say so, as it stood when
 * the refund was seen: the words then ask for the storno only if there was one, on a resend too.
 */
export async function insertRefundAlert(
  stx: ServiceTx,
  payment: RefundPayment,
  refundId: string,
  outside?: OutsideRefund,
  /**
   * The bill a line's refund is of, where its first part went to the booking's prepayment (D181):
   * the alert is about the prepayment's row, and names the bill's table and night.
   */
  bill?: { readonly tableId: string | null; readonly paymentDate: string },
): Promise<void> {
  await stx.tx.insert(alerts).values({
    id: newId('al'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_REFUNDED_KIND,
    audience: 'venue',
    subjectId: payment.id,
    permission: alertPermission(PAYMENT_REFUNDED_KIND, 'venue'),
    details: {
      paymentId: payment.id,
      refundId,
      tableId: bill?.tableId ?? payment.tableId,
      ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
      // A song request's payment (#796) names its request: its words name no table and no storno.
      ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
      paymentDate: bill?.paymentDate ?? payment.serviceDate,
      providerKind: payment.providerKind,
      ...(receiptNotKnown(payment) ? { receiptNotKnown: true } : {}),
      ...(outside === undefined
        ? {}
        : {
            outsideRestro: true,
            amountMinor: outside.amountMinor,
            currency: payment.currency,
            seenAt: outside.seenAt.toISOString(),
            ...(outside.found === undefined ? {} : { found: outside.found }),
            ...(outside.noReceipt ? { noReceipt: true } : {}),
            ...(outside.held ? { held: true } : {}),
            ...(outside.ownersToldBy === undefined ? {} : { ownersToldBy: outside.ownersToldBy }),
          }),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
}

const StornoSchema = (type: 'payment.storno_done' | 'payment.storno_undo') =>
  z.strictObject({ type: z.literal(type), refundId })

/**
 * Records or takes back the storno of one refund, or of one line of a group payment: its cards'
 * rows are one storno at the till (#1068), so the answer given with the first row's id is every
 * card's of that line. A card whose refund did not go through is not answered: no money moved.
 */
async function markStorno(
  stx: ServiceTx,
  command: { readonly refundId: string },
  done: boolean,
): Promise<ServiceResult> {
  const [found] = await stx.tx
    .select({ paymentId: paymentRefunds.paymentId })
    .from(paymentRefunds)
    .where(and(eq(paymentRefunds.id, command.refundId), eq(paymentRefunds.venueId, stx.venueId)))
  if (found === undefined) return refused(null, 'refund_missing')
  const locked = await lockRefundRoute(stx, found.paymentId, [PAYMENT_REFUNDED_KIND])
  if (refusedLock(locked)) return locked
  const [refund] = await stx.tx
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.id, command.refundId))
    .for('update')
  if (refund === undefined) return refused(null, 'refund_missing')
  const { payment } = locked
  // A song request's payment has no POS bill and no receipt (#869): there is no storno to record.
  if (payment.songRequestId !== null) return refused(null, 'invalid_command')
  if (refund.failedAt !== null) return refused(null, 'refund_failed')
  if (done) {
    // Held by the provider (#1398): no money moved yet, so its storno is asked for once it is made.
    // Restro's own refund of a line takes its storno when it is sent, as ever.
    if (!ownRefund(refund) && refundHeld(refund)) return refused(null, 'refund_held')
    // Made outside Restro, and nobody knows whether it went through (#1412): the answer comes first.
    if (!ownRefund(refund) && refundNotKnown(refund)) return refused(null, 'invalid_command')
    // No receipt covers the card's money (#1290): there is no storno to record.
    if (await noReceiptOf(stx, payment, refund.holdId)) return refused(null, 'invalid_command')
    // A second answer is refused: the first person's is kept (decision log 5.4).
    if (refund.stornoAt !== null) return refused(null, 'storno_answered')
    // Someone recorded that no receipt was printed, and nobody knows of one since (#1290).
    if (refund.noReceiptAt !== null && receiptNotKnown(payment)) {
      return refused(null, 'no_receipt_answered')
    }
  } else if (refund.stornoAt === null) {
    return accepted(null, { details: { refundId: refund.id, done, changed: false } })
  }
  // A group payment's line: every card's row of it answered by now in the same way (#1068). Not a card
  // whose refund nobody knows the end of (#1290): this storno may not cover it, and once a person
  // records that it was refunded, its own is asked for.
  const ids =
    refund.origin === 'line' && refund.holdId !== null && refund.linePosition !== null
      ? (
          await stx.tx
            .select({ id: paymentRefunds.id })
            .from(paymentRefunds)
            .where(
              and(
                eq(paymentRefunds.paymentId, payment.id),
                eq(paymentRefunds.origin, 'line'),
                eq(paymentRefunds.linePosition, refund.linePosition),
                isNotNull(paymentRefunds.holdId),
                isNull(paymentRefunds.failedAt),
                or(eq(paymentRefunds.id, refund.id), not(refundNotKnownSql)),
                done
                  ? isNull(paymentRefunds.stornoAt)
                  : // Taken back: the rows this very answer marked, at its one moment.
                    eq(paymentRefunds.stornoAt, refund.stornoAt ?? new Date(0)),
              ),
            )
            .for('update')
        ).map((row) => row.id)
      : [refund.id]
  await stx.tx
    .update(paymentRefunds)
    .set({
      stornoAt: done ? await stx.dbNow() : null,
      stornoBy: done ? stx.provenance.actor : null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(inArray(paymentRefunds.id, ids))
  if (done) {
    for (const id of ids) {
      await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_REFUNDED_KIND, id))
    }
  }
  await stx.log({
    kind: 'payment.storno',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState: done ? 'done' : 'open',
    details: { refundId: refund.id, ...(ids.length > 1 ? { cards: ids.length } : {}) },
  })
  return accepted(null, {
    details: {
      refundId: refund.id,
      done,
      changed: true,
      ...(ids.length > 1 ? { cards: ids.length } : {}),
    },
  })
}

/**
 * `payment.storno_done`: a person whose role includes it says the storno of a refund was made at the till. It
 * saves at once; Tonight offers an Undo for 8 seconds. A second answer is refused `storno_answered`,
 * and a refund that did not go through `refund_failed`. Restro never checks the POS (rule 7).
 */
export function paymentStornoDone() {
  return defineCommand({
    schema: StornoSchema('payment.storno_done'),
    origins: ['staff'],
    asks: 'payments.storno',
    idempotency: 'by_nature',
    undoable: { kinds: ['payment.storno'] },
    handle: (stx, command) => markStorno(stx, command, true),
  })
}

/**
 * `payment.storno_undo`: takes the answer back. It needs the `undo` token "Storno done" answered
 * with (like `tables.undo_open_all`), so nobody can quietly wipe someone else's answer: it is
 * refused `undo_expired` after 30 seconds and `undo_stale` when the storno was answered or taken
 * back again since (#219).
 */
export function paymentStornoUndo() {
  return defineCommand({
    schema: StornoSchema('payment.storno_undo').extend({ undo: UndoTokenSchema }),
    origins: ['staff'],
    asks: 'payments.storno',
    idempotency: 'by_nature',
    undoStale: (stx, command, entry) =>
      changedSince(
        stx,
        entry,
        sql`${logEntries.kind} = 'payment.storno'
          and ${logEntries.details} ->> 'refundId' = ${command.refundId}`,
      ),
    async handle(stx, command) {
      // The token must be the Log entry "Storno done" wrote for this very refund: any other
      // recent entry's number would otherwise let one answer wipe another's.
      const given = await tokenEntry(stx, command.undo)
      if (
        given === null ||
        given.kind !== 'payment.storno' ||
        given.toState !== 'done' ||
        given.details.refundId !== command.refundId
      ) {
        return refused(null, 'invalid_command')
      }
      return markStorno(stx, command, false)
    },
  })
}

const FailedSeenSchema = (type: 'payment.refund_failed_seen' | 'payment.refund_failed_seen_undo') =>
  z.strictObject({ type: z.literal(type), refundId })

/** Records or takes back that a refund that did not go through was seen. */
async function markFailedSeen(
  stx: ServiceTx,
  command: { readonly refundId: string },
  seen: boolean,
): Promise<ServiceResult> {
  const [found] = await stx.tx
    .select({ paymentId: paymentRefunds.paymentId })
    .from(paymentRefunds)
    .where(and(eq(paymentRefunds.id, command.refundId), eq(paymentRefunds.venueId, stx.venueId)))
  if (found === undefined) return refused(null, 'refund_missing')
  const locked = await lockRefundRoute(stx, found.paymentId)
  if (refusedLock(locked)) return locked
  const [refund] = await stx.tx
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.id, command.refundId))
    .for('update')
  if (refund === undefined) return refused(null, 'refund_missing')
  // Only a refund that did not go through can be seen as such.
  if (refund.failedAt === null) return refused(null, 'refund_not_failed')
  const is = async (rule: SQL<boolean>): Promise<boolean> => {
    const rows = await stx.tx
      .select({ id: paymentRefunds.id })
      .from(paymentRefunds)
      .where(and(eq(paymentRefunds.id, refund.id), rule))
    return rows.length > 0
  }
  const { payment } = locked
  // And only one that has its row on Tonight (`refundsFailed`), which a song request's payment never
  // has (#869).
  if (payment.songRequestId !== null) return refused(null, 'invalid_command')
  // The row was there and is gone: the same money was asked for again, or went back (#1412).
  if (!(await is(failedRefundStanding))) return refused(null, 'refund_settled')
  // A second answer changes nothing: the first person's is kept, and no Undo is offered for it.
  if ((await is(failedRefundSeen)) === seen) {
    return accepted(null, { details: { refundId: refund.id, seen, changed: false } })
  }
  await stx.log({
    kind: 'payment.refund_failed_seen',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState: seen ? 'seen' : 'open',
    details: { refundId: refund.id },
  })
  return accepted(null, { details: { refundId: refund.id, seen, changed: true } })
}

/**
 * `payment.refund_failed_seen` ("Got it"): a manager or owner says they saw a refund that did not
 * go through. Tonight stops showing it; the Log keeps who and when. It saves at once, with an Undo
 * for 8 seconds. A second answer changes nothing; the three-day fallback still ends the row.
 */
export function paymentRefundFailedSeen() {
  return defineCommand({
    schema: FailedSeenSchema('payment.refund_failed_seen'),
    origins: ['staff'],
    asks: 'payments.storno',
    idempotency: 'by_nature',
    undoable: { kinds: ['payment.refund_failed_seen'] },
    handle: (stx, command) => markFailedSeen(stx, command, true),
  })
}

/**
 * `payment.refund_failed_seen_undo`: brings the row back. It needs the `undo` token "Got it"
 * answered with: refused `undo_expired` after 30 seconds and `undo_stale` when the refund was
 * answered or taken back again since (#219).
 */
export function paymentRefundFailedSeenUndo() {
  return defineCommand({
    schema: FailedSeenSchema('payment.refund_failed_seen_undo').extend({ undo: UndoTokenSchema }),
    origins: ['staff'],
    asks: 'payments.storno',
    idempotency: 'by_nature',
    undoStale: (stx, command, entry) =>
      changedSince(
        stx,
        entry,
        sql`${logEntries.kind} = 'payment.refund_failed_seen'
          and ${logEntries.details} ->> 'refundId' = ${command.refundId}`,
      ),
    async handle(stx, command) {
      // The token must be the Log entry "Got it" wrote for this very refund.
      const given = await tokenEntry(stx, command.undo)
      if (
        given === null ||
        given.kind !== 'payment.refund_failed_seen' ||
        given.toState !== 'seen' ||
        given.details.refundId !== command.refundId
      ) {
        return refused(null, 'invalid_command')
      }
      return markFailedSeen(stx, command, false)
    },
  })
}
