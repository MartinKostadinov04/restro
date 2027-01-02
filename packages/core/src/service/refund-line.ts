// Restro refunds a paid line staff mark "Not served" (the 11-18 refund decision, 148; design B of
// `docs/deliverables/2026-11-18-sold-out-paid-line-refund.md`, step one). Rule 1: every service write
// goes through `applyService`, so the staff's tap, the worker's answer and the owner's switch are
// commands here, and nothing else writes a refund row.
//
// The route, in order, each step recorded before the next:
//   1. `payment.refund_line` (staff): the refund row is written FIRST, with the staff's actor and job,
//      a Log entry "refund requested" and the storno to-do the manager already knows (D122 §8). The
//      row is the job: the worker finds it (`pendingRefunds`).
//   2. The worker calls the provider's one refund step, `refundLine`, with the row's id as the
//      idempotency key, and records its answer with `payment.refund_sent` (the provider's id of the
//      refund, or "did not go through"). A timeout is retried with the same key, never a second refund.
//   3. The guest's bill says "refund being sent" until Restro reads the refund back from the provider
//      (`payment.observe`, `confirmRefund`): "refunded" is never a local success (D72).
//
// A group payment (#546, D160 §3, 2.15) has one card per guest (`payment_holds`). Its line is refunded
// to every card that paid, in proportion to what each paid (`splitRefundMinor`, rule 8): one refund
// row per card, each its own idempotency key, through the same worker job and provider step. It is
// once per line per card (the second unique index), the night's alarm counts the line once, and the
// line reads "refunded" only once every card's refund is read back. A card whose refund did not go
// through is tried again (`afterRefundFailed`); once its tries ran out and every other card's is
// read back, the line reads "did not go through" for that part, and staff's next "Not served" sends
// only that part again (`resendFailedParts`, #987 item 2).
//
// A bill that took a party's prepayment off (D181, #683; `refund-advance.ts`) refunds a line at its
// full price, never cut down by the discount: first to the card(s) that paid the bill, each up to
// what it captured less what it got back, then the rest to the booking's prepayment
// (`splitAdvanceRefundMinor`, rule 8). The prepayment's part is a `line` row of the prepayment, with
// the bill's line position, its own idempotency key and stamp, through the same worker step; its
// provider reading names it by that stamp, so it is neither a stray refund nor one "refunded while
// deducted". The line reads "refunded" only once every part is read back.
//
// The bounds, all here and checked in one function (`refundBoundsProblem`), at the tap and again by
// the worker before the call: only a payment Restro captured, only a line the POS closed and only at
// most the amount it closed that line for (per unit for part of a line), once per line (the unique
// index of the row, and a refused second tap), and only inside the night the payment was captured
// in. Nothing here limits what a person may refund beyond that: no manager's PIN, no ceiling, no
// cut-off (Martin: "I am not interested into imposing limits"). The nightly alarm
// (`refund-tripwire.ts`) only tells owners to look and blocks nothing. The one thing that stops the
// route is a refund made with Restro's key that has no row of ours (`tripStrayRefund`): a leaked key
// or a bug, not a person. Only Restro's team switches it back on, after checking (#503, Martin
// 11-28): the key's IP lock is set but never relied on, so an owner's tap is no proof it is safe.
//
// Locks: the payment's route locks (`lockRoute`: the table's order, the refund alert, the payment), then
// the payment's refund rows. Where a stray refund may stop the route, the venue's account row is locked
// before the payment (`mayBeStray`, #1290), as a stop of paying does. Switching the route back on
// locks the account's row and no payment.

import {
  alerts,
  authOrganization,
  type DbPool,
  paymentAccounts,
  paymentHolds,
  paymentLines,
  paymentRefunds,
  payments,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { isAccountRefusal } from '../account-refusals'
import { idSchema, newId } from '../ids'
import {
  addMinor,
  decimalToMinor,
  ratioOfMinor,
  splitAdvanceRefundMinor,
  splitRefundMinor,
  subtractMinor,
} from '../money'
import { RefusalRequestIdSchema } from '../provider-request-id'
import {
  type RefundWait,
  refundAccountRemoved,
  refundAttempted,
  refundResultOpen,
  refundWaits,
} from './access-wait'
import { closeAlertRows } from './alert-rows'
import {
  alertPermission,
  PAYMENT_ACCESS_WAITING_KIND,
  PAYMENT_REFUND_ALARM_KIND,
  PAYMENT_REFUND_FAILED_KIND,
  PAYMENT_REFUND_HELD_KIND,
  PAYMENT_REFUND_ROUTE_OFF_KIND,
  PAYMENT_REFUNDED_KIND,
  PAYMENT_STUCK_KIND,
  PAYMENT_UNCONFIRMED_KIND,
} from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { standingRefundRows } from './line-refund-state'
import { chargedAfterLetGo, moneyTaken, moneyTakenSql } from './pay'
import { type Locked, lockRoute, refusedLock } from './pay-route'
import { isTablePaymentKind } from './payment-kind'
import {
  advanceLinePayments,
  afterRefundFailed,
  cardOf,
  closeRefundAlert,
  insertRefundAlert,
  lockRefundRoute,
  logNotKnown,
  type RefundPayment,
  type RefundRow,
  recordNotKnown,
  refundPlaceOf,
  reviveNotRefunded,
} from './payment-refunds'
import { advanceBill, advanceBillOn, advancePrepaymentOf, refundBillIdSql } from './refund-advance'
import { settleFailedAlerts } from './refund-alerts'
import { OWN_REFUND_ORIGINS, ownRefund } from './refund-origins'
import { stornoCoveredSql } from './refund-receipt'
import { refundGivenUpSql, refundHeld, refundNotKnown, standingAnswer } from './refund-result'
import {
  earlierUnknownSql,
  refundAccessRefusalsSql,
  refundAttemptedSql,
  refundKey,
  refundRestsSql,
  refundUnreadUntoldSql,
  refundWaitsForAccessSql,
} from './refund-steps'
import { refundAlarm } from './refund-tripwire'
import { accepted, refused } from './results'

const refundId = idSchema('rf')

/** A quantity as a decimal text: whole or with up to six decimals, like `payment_lines.quantity`. */
const QUANTITY = /^\d{1,12}(?:\.\d{1,6})?$/

// ---------------------------------------------------------------------------------------------
// The bounds

/** What the bounds look at: the payment, the line the POS closed, and what is refunded already. */
export interface RefundBoundsInput {
  readonly payment: {
    readonly state: string
    readonly providerPaymentRef: string | null
    readonly capturedMinor: number | null
    readonly refundedMinor: number
    readonly serviceDate: string
  }
  readonly line: {
    readonly closedMinor: number | null
    readonly closedQuantity: string | null
  }
  /** The amount to refund, in minor units. */
  readonly amountMinor: number
  /** Refunds Restro sent that the provider's total does not hold yet (no provider id on the row). */
  readonly unsentMinor: number
  /** The venue's service day now. */
  readonly serviceDate: string
}

/**
 * Why a refund is outside Restro's own bounds, or null when it is inside them: a code for the
 * answer. The one place the bounds live.
 */
export function refundBoundsProblem(input: RefundBoundsInput): string | null {
  const { payment, line } = input
  // Captured, or taken before a close that is not proven (D202): a manager may refund either.
  if (!moneyTaken(payment) || payment.providerPaymentRef === null) {
    return 'payment_not_captured'
  }
  if (payment.serviceDate !== input.serviceDate) return 'refund_not_tonight'
  if (line.closedMinor === null || line.closedQuantity === null) return 'line_not_paid'
  if (input.amountMinor < 1 || input.amountMinor > line.closedMinor) return 'refund_above_line'
  // A refund the provider listed since may leave less than what waits to be sent (#1412).
  const left = lessMinor(
    payment.capturedMinor ?? 0,
    addMinor(payment.refundedMinor, input.unsentMinor),
  )
  if (input.amountMinor > left) return 'refund_above_payment'
  return null
}

/**
 * The amount of a refund: what the POS closed the line for (all of it, or for part of the line the
 * POS's amount per unit times the quantity, rounded half-up, rule 8), or null for a quantity that
 * is none or more than was closed.
 */
export function refundAmountMinor(
  closedMinor: number,
  closedQuantity: string,
  quantity: string | undefined,
): number | null {
  if (quantity === undefined) return closedMinor
  const asked = decimalToMinor(quantity, 6)
  const closed = decimalToMinor(closedQuantity, 6)
  if (asked < 1 || asked > closed) return null
  return ratioOfMinor(closedMinor, asked, closed)
}

/** What the bounds of a card's whole refund look at (`share_ended`, D202, #1068). */
export interface WholeCardRefundInput {
  readonly card: {
    readonly state: string
    readonly providerPaymentRef: string | null
    readonly capturedMinor: number | null
    readonly refundedMinor: number
    readonly serviceDate: string
  }
  readonly amountMinor: number
  /** The card's other refunds of ours the provider's total does not hold yet. */
  readonly unsentMinor: number
  readonly serviceDate: string
}

/**
 * Why a card's whole refund (`share_ended`) is outside Restro's own bounds, or null: only a card
 * Restro captured, only tonight, and never above what it was charged less what it got back and
 * what is on its way to it (rule 8). It names no line: no receipt printed, so none was closed.
 */
export function wholeCardRefundProblem(input: WholeCardRefundInput): string | null {
  const { card } = input
  if (
    card.state !== 'captured' ||
    card.providerPaymentRef === null ||
    card.capturedMinor === null
  ) {
    return 'payment_not_captured'
  }
  if (card.serviceDate !== input.serviceDate) return 'refund_not_tonight'
  if (input.amountMinor < 1) return 'refund_above_payment'
  const given = addMinor(card.refundedMinor, input.unsentMinor)
  if (given >= card.capturedMinor) return 'refund_above_payment'
  if (input.amountMinor > subtractMinor(card.capturedMinor, given)) return 'refund_above_payment'
  return null
}

// ---------------------------------------------------------------------------------------------
// The route's state at the venue

/** Whether Restro's own refunds are switched off at the venue, and why. */
async function routeOff(stx: ServiceTx): Promise<boolean> {
  const [account] = await stx.tx
    .select({ off: paymentAccounts.refundRouteOffAt })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
  return account?.off != null
}

/** One alert for owners and managers; no amount, no guest data. */
async function raiseAlert(
  stx: ServiceTx,
  kind: string,
  subjectId: string,
  details: Readonly<Record<string, string | number | boolean | null>>,
): Promise<void> {
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'venue',
    subjectId,
    permission: alertPermission(kind, 'venue'),
    details,
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({ kind: 'alert.raised', reason: kind, details: { alertId: id } })
}

/**
 * Stops the route for a stray refund; the first stop stands. Never touches a refund already confirmed.
 * The account's row is locked already, before the payment (`lockAccountRow`).
 */
async function switchOff(stx: ServiceTx, reason: 'stray'): Promise<boolean> {
  const switched = await stx.tx
    .update(paymentAccounts)
    .set({
      refundRouteOffAt: sql`now()`,
      refundRouteOffReason: reason,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(and(eq(paymentAccounts.venueId, stx.venueId), isNull(paymentAccounts.refundRouteOffAt)))
    .returning({ venueId: paymentAccounts.venueId })
  return switched.length > 0
}

/** What Restro refunded tonight and what the night captured (the alarm's two numbers). */
async function nightTotals(stx: ServiceTx) {
  const [captured] = await stx.tx
    // What the night's bills took: the cards' captures and a party's prepayment taken off a bill
    // (D181), whose line refunds count below.
    .select({
      total: sql<string>`coalesce(sum(${payments.capturedMinor} + ${payments.advanceMinor}), 0)`,
    })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        eq(payments.serviceDate, stx.serviceDate),
        moneyTakenSql(),
        // The night's table payments: a prepayment taken (#582) is the booking's, not the night's.
        isTablePaymentKind(),
      ),
    )
  const [refunded] = await stx.tx
    .select({
      total: sql<string>`coalesce(sum(${paymentRefunds.amountMinor}), 0)`,
      // A refund of a line, however many cards of a group payment it went to (#546), the booking's
      // prepayment included (D181): counted by its bill.
      count: sql<string>`count(distinct (${refundBillIdSql}, ${paymentRefunds.linePosition}))`,
    })
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.venueId, stx.venueId),
        eq(paymentRefunds.serviceDate, stx.serviceDate),
        eq(paymentRefunds.origin, 'line'),
        isNull(paymentRefunds.failedAt),
      ),
    )
  return {
    capturedMinor: Number(captured?.total ?? 0),
    refundedMinor: Number(refunded?.total ?? 0),
    refundCount: Number(refunded?.count ?? 0),
  }
}

/** Whether the night's alarm was raised already (one a night). */
async function alarmRaised(stx: ServiceTx): Promise<boolean> {
  const [found] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_REFUND_ALARM_KIND),
        eq(alerts.serviceDate, stx.serviceDate),
      ),
    )
    .limit(1)
  return found !== undefined
}

/**
 * The alarm after a refund was written (it counts the new row): past 1 % of the night's captured
 * amount with three refunds or more, once a night, an alert (so a `alert.raised` Log entry) for
 * owners and the team. It blocks nothing: the refund just written stands and so does every later one.
 */
async function checkNight(stx: ServiceTx, subjectId: string): Promise<void> {
  if (!refundAlarm(await nightTotals(stx))) return
  if (!(await alarmRaised(stx))) {
    await raiseAlert(stx, PAYMENT_REFUND_ALARM_KIND, subjectId, {})
  }
}

/**
 * A refund that carries Restro's stamp and has no row of ours (`reconcileRefunds`): somebody used
 * Restro's refund key without Restro's code. The route goes off and the owners are told, at once,
 * by one alert (#503): the stop names the first such refund's amount and time, and that refund's
 * own alert (`payment_refunded`) keeps only its storno message for the venue's group. The night's
 * alarm is not raised for it: it counts Restro's own refunds. A stray refund found while the route
 * is already off pushes as any refund outside Restro does. The payment's table may be none.
 */
export async function tripStrayRefund(
  stx: ServiceTx,
  payment: Pick<RefundPayment, 'id' | 'providerKind' | 'currency'>,
  strays: readonly { readonly refundId: string; readonly amountMinor: number }[],
): Promise<void> {
  if (!(await switchOff(stx, 'stray'))) return
  const [first] = strays
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_REFUND_ROUTE_OFF_KIND,
    audience: 'venue',
    subjectId: payment.id,
    permission: alertPermission(PAYMENT_REFUND_ROUTE_OFF_KIND, 'venue'),
    details: {
      reason: 'stray',
      providerKind: payment.providerKind,
      ...(first === undefined
        ? {}
        : {
            refundId: first.refundId,
            amountMinor: first.amountMinor,
            currency: payment.currency,
            seenAt: (await stx.dbNow()).toISOString(),
          }),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: PAYMENT_REFUND_ROUTE_OFF_KIND,
    details: { alertId: id },
  })
  if (first === undefined) return
  // The refund's own alert was raised a moment ago, under the payment's route lock.
  await stx.tx
    .update(alerts)
    .set({
      details: sql`${alerts.details} || ${JSON.stringify({ ownersToldBy: id })}::jsonb`,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_REFUNDED_KIND),
        eq(alerts.subjectId, payment.id),
        sql`${alerts.details} ->> 'refundId' = ${first.refundId}`,
      ),
    )
}

// ---------------------------------------------------------------------------------------------
// The commands

/**
 * `payment.refund_line` ("Not served"): a person who may answer alerts says a line the guest paid
 * for was never served. The refund row is written first; the worker sends it. Refused when the
 * route is off (`refund_route_off`), the line is not paid or not this payment's, or its refund is on
 * its way or went back already (`refund_already`). On a line whose refund ended with one card's not
 * going through while the others' went back, it sends only that card's part again (#987 item 2).
 */
export function paymentRefundLine() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.refund_line'),
      paymentId: idSchema('py'),
      /** The line's place in the payment (`payment_lines.position`). */
      position: z.int().min(1).max(10_000),
      /** For part of a line (1 of 2): the quantity not served, a decimal text. Left out: all of it. */
      quantity: z.string().regex(QUANTITY).optional(),
    }),
    origins: ['staff'],
    asks: 'payments.refund_line',
    // A second tap on the same line is refused by the line's own once-only rule, whoever taps.
    idempotency: 'by_state',
    // No `quickOnSharedDevice`: on a shared tablet a person's own PIN names who tapped, and the Log
    // and the end of the night show that name beside every refund.
    async handle(stx, command) {
      // A line of a bill that used a party's prepayment may be refunded from that payment too (D181).
      const [own] = await stx.tx
        .select()
        .from(payments)
        .where(and(eq(payments.id, command.paymentId), eq(payments.venueId, stx.venueId)))
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_REFUNDED_KIND, PAYMENT_REFUND_FAILED_KIND],
        alertsAlsoOf: own === undefined ? [] : ((await advanceLinePayments(stx, own)) ?? []),
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (await routeOff(stx)) return refused(null, 'refund_route_off')
      const [line] = await stx.tx
        .select()
        .from(paymentLines)
        .where(
          and(eq(paymentLines.paymentId, payment.id), eq(paymentLines.position, command.position)),
        )
      if (line === undefined) return refused(null, 'line_missing')
      const rows = await stx.tx
        .select()
        .from(paymentRefunds)
        .where(eq(paymentRefunds.paymentId, payment.id))
        .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
        .for('update')
      // A bill that took a party's prepayment off (D181): part of a line's refund may be a row of
      // the booking's prepayment, so its rows count too.
      const advance = payment.advanceMinor > 0 ? await advanceRowsOf(stx, payment) : null
      const lineRows = [...rows, ...(advance?.rows ?? [])].filter(
        (row) => row.origin === 'line' && row.linePosition === line.position,
      )
      // Once per line per card: a line with a refund that stands sends nothing again, unless every
      // card's has ended and one card's ran out of tries (#987 item 2): then only that part goes.
      const resend = lineRows.some((row) => row.failedAt === null) ? failedParts(lineRows) : null
      if (resend !== null && resend.length === 0) return refused(null, 'refund_already')
      if (line.closedMinor === null || line.closedQuantity === null) {
        return refused(null, 'line_not_paid')
      }
      if (resend !== null) {
        return resendFailedParts(
          stx,
          payment,
          {
            position: line.position,
            closedMinor: line.closedMinor,
            closedQuantity: line.closedQuantity,
          },
          rows,
          advance,
          resend,
        )
      }
      const amountMinor = refundAmountMinor(line.closedMinor, line.closedQuantity, command.quantity)
      if (amountMinor === null) return refused(null, 'refund_above_line')
      const paidLine = {
        position: line.position,
        closedMinor: line.closedMinor,
        closedQuantity: line.closedQuantity,
      }
      if (advance !== null) {
        return refundAdvanceLine(stx, payment, paidLine, rows, advance, { amountMinor })
      }
      if (payment.sharedMinor !== null) {
        return refundGroupLine(stx, payment, paidLine, rows, { amountMinor })
      }
      const unsentMinor = rows
        .filter(
          (row) => row.origin === 'line' && row.failedAt === null && row.providerRefundRef === null,
        )
        .reduce((total, row) => addMinor(total, row.amountMinor), 0)
      const problem = refundBoundsProblem({
        payment,
        line,
        amountMinor,
        unsentMinor,
        serviceDate: stx.serviceDate,
      })
      if (problem !== null) return refused(null, problem)

      const id = newId('rf')
      await stx.tx.insert(paymentRefunds).values({
        id,
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: payment.id,
        origin: 'line',
        linePosition: line.position,
        amountMinor,
        seenAt: await stx.dbNow(),
        serviceDate: stx.serviceDate,
        ...stx.provenance,
      })
      await stx.log({
        kind: 'payment.refund_requested',
        paymentId: payment.id,
        tableId: payment.tableId,
        sittingId: payment.sittingId,
        toState: 'requested',
        details: {
          refundId: id,
          amountMinor,
          line: line.position,
          providerKind: payment.providerKind,
        },
      })
      // The manager's storno to-do, with the receipt's number, date and fiscal memory number, is
      // read from this row like any refund's (`refundsToDo`): the alert tells the group once.
      if ((await firstOwingStorno(stx, [id])) !== undefined) {
        await insertRefundAlert(stx, payment, id)
      }
      await settleFailedAlerts(stx, payment)
      await checkNight(stx, payment.id)
      return accepted(null, { details: { refundId: id, amountMinor, paymentId: payment.id } })
    },
  })
}

/**
 * The first of these new refunds of a line whose storno isn't made already (`stornoCoveredSql`, #1412):
 * the one the storno is asked for. None where an earlier storno stands for every one of them.
 */
async function firstOwingStorno(
  stx: ServiceTx,
  refundIds: readonly string[],
): Promise<string | undefined> {
  const rows = await stx.tx
    .select({ id: paymentRefunds.id })
    .from(paymentRefunds)
    .where(and(inArray(paymentRefunds.id, [...refundIds]), sql`not ${stornoCoveredSql}`))
  return refundIds.find((id) => rows.some((row) => row.id === id))
}

/** What the bounds see of one card of a group payment: the card's charge and refunds (#546). */
function cardBounds(
  payment: {
    readonly state: string
    readonly capturedMinor: number | null
    readonly serviceDate: string
  },
  hold: typeof paymentHolds.$inferSelect,
): RefundBoundsInput['payment'] {
  return {
    state: moneyTaken(payment) && hold.state === 'captured' ? 'captured' : hold.state,
    providerPaymentRef: hold.providerPaymentRef,
    capturedMinor: hold.capturedMinor,
    refundedMinor: hold.refundedMinor,
    serviceDate: payment.serviceDate,
  }
}

/**
 * What a card's own rows still owe it, not yet in what the provider lists as refunded: Restro's
 * refunds of it that did not fail and are not read back yet. One that the provider holds was read
 * back: it is in that total already.
 */
function pendingOnCard(rows: readonly RefundRow[], holdId: string): number {
  return rows
    .filter(
      (row) =>
        row.holdId === holdId &&
        row.origin === 'line' &&
        row.failedAt === null &&
        row.confirmedAt === null &&
        row.pendingAt === null,
    )
    .reduce((total, row) => addMinor(total, row.amountMinor), 0)
}

/**
 * "Not served" on a line of a group payment (#546, D160 §3, 2.15): the line's amount is split across
 * the cards that paid, in proportion to what each paid of the bill (its part, without its tip),
 * none above what it was charged less what it already got back (`splitRefundMinor`). One row per
 * card with a share, each with its own id as its idempotency key and the staff's actor and job, one
 * Log entry each; one alert for the venue's group and one count in the night's alarm, for the line.
 */
async function refundGroupLine(
  stx: ServiceTx,
  payment: Locked['payment'],
  line: {
    readonly position: number
    readonly closedMinor: number
    readonly closedQuantity: string
  },
  rows: readonly RefundRow[],
  refund: { readonly amountMinor: number },
) {
  // The holds are written only under the payment's lock, which `lockRoute` holds (group-payment.ts).
  const holds = await stx.tx
    .select()
    .from(paymentHolds)
    .where(eq(paymentHolds.paymentId, payment.id))
    .orderBy(asc(paymentHolds.createdAt), asc(paymentHolds.id))
  const cards = holds.filter(
    (hold) =>
      hold.state === 'captured' &&
      !chargedAfterLetGo(hold) &&
      hold.providerPaymentRef !== null &&
      hold.capturedMinor !== null &&
      hold.capturedMinor > 0,
  )
  if (!moneyTaken(payment) || cards.length === 0) {
    return refused(null, 'payment_not_captured')
  }
  if (payment.serviceDate !== stx.serviceDate) return refused(null, 'refund_not_tonight')
  const split = splitRefundMinor(
    refund.amountMinor,
    cards.map((hold) => {
      const captured = hold.capturedMinor ?? 0
      const already = addMinor(hold.refundedMinor, pendingOnCard(rows, hold.id))
      return {
        // What the card paid of the bill: its part, never above what was taken.
        paidMinor: Math.min(subtractMinor(hold.amountMinor, hold.tipMinor), captured),
        roomMinor: already >= captured ? 0 : subtractMinor(captured, already),
      }
    }),
  )
  if (split === null) return refused(null, 'refund_above_payment')
  const shares = cards.flatMap((hold, index) => {
    const share = split[index] ?? 0
    return share > 0 ? [{ hold, amountMinor: share }] : []
  })
  for (const { hold, amountMinor } of shares) {
    const problem = refundBoundsProblem({
      payment: cardBounds(payment, hold),
      line,
      amountMinor,
      unsentMinor: pendingOnCard(rows, hold.id),
      serviceDate: stx.serviceDate,
    })
    if (problem !== null) return refused(null, problem)
  }

  const seenAt = await stx.dbNow()
  const ids: string[] = []
  for (const { hold, amountMinor } of shares) {
    const id = newId('rf')
    ids.push(id)
    await stx.tx.insert(paymentRefunds).values({
      id,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      paymentId: payment.id,
      origin: 'line',
      linePosition: line.position,
      holdId: hold.id,
      amountMinor,
      seenAt,
      serviceDate: stx.serviceDate,
      ...stx.provenance,
    })
    await stx.log({
      kind: 'payment.refund_requested',
      paymentId: payment.id,
      tableId: payment.tableId,
      sittingId: payment.sittingId,
      toState: 'requested',
      details: {
        refundId: id,
        amountMinor,
        line: line.position,
        holdId: hold.id,
        providerKind: payment.providerKind,
      },
    })
  }
  const [first] = ids
  if (first === undefined) return refused(null, 'refund_above_line')
  // The venue's group is told once for the line; each card's row is its own storno to-do.
  const owing = await firstOwingStorno(stx, ids)
  if (owing !== undefined) await insertRefundAlert(stx, payment, owing)
  await settleFailedAlerts(stx, payment)
  await checkNight(stx, payment.id)
  return accepted(null, {
    details: {
      refundId: first,
      amountMinor: refund.amountMinor,
      paymentId: payment.id,
      cards: ids.length,
    },
  })
}

/**
 * The parts of a line's refund to send again, from the line's rows (the bill's and the booking's
 * prepayment's): the standing row of each card whose refund ended without going through, once
 * every other card's was confirmed (#987 item 2). Empty while a part is still on its way, while
 * nobody knows how one ended (#1290), or where every part went back: then nothing is sent again
 * (`refund_already`). A part a person recorded as refunded has ended.
 */
function failedParts(lineRows: readonly RefundRow[]): RefundRow[] {
  const standing = standingRefundRows(
    lineRows.map((row) => ({
      refundId: row.id,
      paymentId: row.paymentId,
      holdId: row.holdId,
      amountMinor: row.amountMinor,
      failedAt: row.failedAt,
      pendingAt: row.pendingAt,
      confirmedAt: row.confirmedAt,
      unknownAt: row.unknownAt,
      answer: row.answer,
      actor: row.actor,
      row,
    })),
  )
  if (
    standing.some(
      ({ row }) =>
        refundHeld(row) ||
        (row.failedAt === null && row.confirmedAt === null && standingAnswer(row) !== 'refunded'),
    )
  ) {
    return []
  }
  return standing.filter((part) => part.failedAt !== null).map((part) => part.row)
}

/**
 * "Not served" again on a line whose refund ended with one card's (or the booking's part, D181)
 * not going through while the others went back (#987 item 2): only those parts are sent again,
 * each for the amount it was asked for before, as a new row with its own id (its own idempotency
 * key) and the staff's actor and job, never to a card whose refund went back (the unique index of
 * a card's live row stands behind that). Every part is held to the same bounds as a first tap:
 * captured, tonight, within the line, and never above what the card was charged less what it got
 * back. The line's storno to-do and the group's alert are the first tap's; the night's alarm counts
 * the line once, as before. A part sent again that does not go through is not retried by itself:
 * its card's tries ran out, so it is final again and staff decide. A quantity on the tap changes
 * nothing here: what is sent again is what did not go through.
 */
async function resendFailedParts(
  stx: ServiceTx,
  payment: Locked['payment'],
  line: {
    readonly position: number
    readonly closedMinor: number
    readonly closedQuantity: string
  },
  rows: readonly RefundRow[],
  advance: AdvanceRows | null,
  failed: readonly RefundRow[],
) {
  const holds =
    payment.sharedMinor === null
      ? []
      : await stx.tx.select().from(paymentHolds).where(eq(paymentHolds.paymentId, payment.id))
  const parts: AdvancePart[] = []
  for (const row of failed) {
    let part: AdvancePart
    if (row.paymentId === payment.id && row.holdId !== null) {
      const hold = holds.find((candidate) => candidate.id === row.holdId)
      if (hold === undefined) return refused(null, 'payment_not_captured')
      part = {
        payment,
        holdId: hold.id,
        bounds: cardBounds(payment, hold),
        unsentMinor: pendingOnCard(rows, hold.id),
        amountMinor: row.amountMinor,
      }
    } else if (row.paymentId === payment.id) {
      part = {
        payment,
        holdId: null,
        bounds: payment,
        unsentMinor: unsentOn(rows),
        amountMinor: row.amountMinor,
      }
    } else {
      // The booking's prepayment's part (D181): never above what of it this bill took off less what
      // earlier lines already gave back to it.
      const prepayment = advance?.prepayment ?? null
      if (advance === null || prepayment === null || prepayment.id !== row.paymentId) {
        return refused(null, 'payment_not_captured')
      }
      const givenBackMinor = advance.rows
        .filter((other) => other.origin === 'line' && other.failedAt === null)
        .reduce((total, other) => addMinor(total, other.amountMinor), 0)
      if (row.amountMinor > lessMinor(payment.advanceMinor, givenBackMinor)) {
        return refused(null, 'refund_above_payment')
      }
      part = {
        payment: prepayment,
        holdId: null,
        bounds: { ...prepayment, serviceDate: payment.serviceDate },
        unsentMinor: unsentOn(advance.rows),
        amountMinor: row.amountMinor,
      }
    }
    const problem = refundBoundsProblem({
      payment: part.bounds,
      line,
      amountMinor: part.amountMinor,
      unsentMinor: part.unsentMinor,
      serviceDate: stx.serviceDate,
    })
    if (problem !== null) return refused(null, problem)
    parts.push(part)
  }

  const seenAt = await stx.dbNow()
  const ids: string[] = []
  for (const [index, part] of parts.entries()) {
    const id = newId('rf')
    ids.push(id)
    await stx.tx.insert(paymentRefunds).values({
      id,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      paymentId: part.payment.id,
      origin: 'line',
      linePosition: line.position,
      holdId: part.holdId,
      amountMinor: part.amountMinor,
      seenAt,
      serviceDate: stx.serviceDate,
      ...stx.provenance,
    })
    await stx.log({
      kind: 'payment.refund_requested',
      paymentId: part.payment.id,
      tableId: payment.tableId,
      sittingId: payment.sittingId,
      toState: 'requested',
      reason: 'resend',
      details: {
        refundId: id,
        resendOf: failed[index]?.id ?? null,
        amountMinor: part.amountMinor,
        line: line.position,
        ...(part.holdId === null ? {} : { holdId: part.holdId }),
        ...(part.payment.id === payment.id ? {} : { billPaymentId: payment.id }),
        providerKind: part.payment.providerKind,
      },
    })
  }
  const [first] = ids
  if (first === undefined) return refused(null, 'refund_already')
  for (const id of new Set(parts.map((part) => part.payment.id))) {
    await settleFailedAlerts(stx, { id })
  }
  await checkNight(stx, payment.id)
  return accepted(null, {
    details: {
      refundId: first,
      amountMinor: parts.reduce((total, part) => addMinor(total, part.amountMinor), 0),
      paymentId: payment.id,
      cards: ids.length,
      resent: true,
    },
  })
}

/** `a - b`, stopping at nothing. */
function lessMinor(a: number, b: number): number {
  return b > a ? 0 : subtractMinor(a, b)
}

/**
 * What Restro's own refunds of a payment's lines owe it, not yet read back, so not in its refunded
 * total (one card, `holdId`).
 */
function pendingOn(rows: readonly RefundRow[], holdId: string | null): number {
  return rows
    .filter(
      (row) =>
        row.holdId === holdId &&
        row.origin === 'line' &&
        row.failedAt === null &&
        row.confirmedAt === null &&
        row.pendingAt === null,
    )
    .reduce((total, row) => addMinor(total, row.amountMinor), 0)
}

/** Restro's refunds of a payment's lines the provider has no id of yet (the bounds' `unsentMinor`). */
function unsentOn(rows: readonly RefundRow[]): number {
  return rows
    .filter(
      (row) =>
        row.holdId === null &&
        row.origin === 'line' &&
        row.failedAt === null &&
        row.providerRefundRef === null,
    )
    .reduce((total, row) => addMinor(total, row.amountMinor), 0)
}

/** The booking's prepayment a bill took off (D181), and its refund rows. */
interface AdvanceRows {
  /** Null where the prepayment is gone: the card(s) then take the line back alone, or nobody. */
  readonly prepayment: RefundPayment | null
  readonly rows: readonly RefundRow[]
}

/**
 * The booking's prepayment a bill took off and its refund rows, read plainly: the bill's route
 * holds its own locks, and a second payment row may not be locked after it out of key order
 * (`LOCK_RANKS`). Only this bill writes a line's refund of it (one bill holds its advance), under
 * the bill's lock; the unique index of a line's row and the worker's check before the call stand
 * behind a reading of it that moved since.
 */
async function advanceRowsOf(stx: ServiceTx, bill: Locked['payment']): Promise<AdvanceRows> {
  const prepayment = await advancePrepaymentOf(stx.tx, bill)
  if (prepayment === null) return { prepayment: null, rows: [] }
  const rows = await stx.tx
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.paymentId, prepayment.id))
    .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
  return { prepayment, rows }
}

/** One part of a line's refund on a bill that used the prepayment: a card of the bill, or the prepayment. */
interface AdvancePart {
  readonly payment: RefundPayment
  readonly holdId: string | null
  readonly bounds: RefundBoundsInput['payment']
  readonly unsentMinor: number
  readonly amountMinor: number
}

/**
 * "Not served" on a line of a bill that took a party's prepayment off (D181, "Refunds on a bill that
 * used the credit"; #683). The line goes back at its full price, never cut down by the discount:
 * first to the card(s) that paid the bill, each up to what it captured less what it already got back
 * (on a group payment in proportion to what each paid, D160 2.15), then the rest to the booking's
 * prepayment, up to what it captured less what it got back and never above what of it this bill
 * took off less what earlier lines gave back to it (`splitAdvanceRefundMinor`, rule 8). Ivan's €30
 * bottle on a €210 bill with €200 off it: €10 to his card, €20 to the booking's.
 *
 * Each part is a refund row of the payment it refunds, written first with the staff's actor and
 * job, the bill's line position and its own id as its idempotency key and stamp: the worker sends
 * each through the same one step (D148), and the prepayment's provider reading names its row by
 * that stamp, so it is neither a stray refund nor one "refunded while deducted". One Log entry per
 * part; one alert for the venue's group and one count in the night's alarm, for the line. A part
 * that does not go through is tried again (`afterRefundFailed`), as a group payment's card is.
 */
async function refundAdvanceLine(
  stx: ServiceTx,
  payment: Locked['payment'],
  line: {
    readonly position: number
    readonly closedMinor: number
    readonly closedQuantity: string
  },
  rows: readonly RefundRow[],
  advance: AdvanceRows,
  refund: { readonly amountMinor: number },
) {
  if (!moneyTaken(payment)) return refused(null, 'payment_not_captured')
  if (payment.serviceDate !== stx.serviceDate) return refused(null, 'refund_not_tonight')
  // The card(s) that paid the bill: its own, or each guest's of a group payment (#546).
  const cards: (Omit<AdvancePart, 'amountMinor'> & {
    readonly paidMinor: number
    readonly roomMinor: number
  })[] = []
  if (payment.sharedMinor !== null) {
    // The holds are written only under the payment's lock, which `lockRoute` holds.
    const holds = await stx.tx
      .select()
      .from(paymentHolds)
      .where(eq(paymentHolds.paymentId, payment.id))
      .orderBy(asc(paymentHolds.createdAt), asc(paymentHolds.id))
    for (const hold of holds) {
      const captured = hold.capturedMinor ?? 0
      if (hold.state !== 'captured' || hold.providerPaymentRef === null || captured === 0) continue
      if (chargedAfterLetGo(hold)) continue
      const pending = pendingOnCard(rows, hold.id)
      cards.push({
        payment,
        holdId: hold.id,
        bounds: cardBounds(payment, hold),
        unsentMinor: pending,
        // What the card paid of the bill (its part, without its tip): the share it is weighed by.
        paidMinor: Math.min(subtractMinor(hold.amountMinor, hold.tipMinor), captured),
        roomMinor: lessMinor(captured, addMinor(hold.refundedMinor, pending)),
      })
    }
  } else if (payment.providerPaymentRef !== null && (payment.capturedMinor ?? 0) > 0) {
    const captured = payment.capturedMinor ?? 0
    cards.push({
      payment,
      holdId: null,
      bounds: payment,
      unsentMinor: unsentOn(rows),
      paidMinor: Math.min(lessMinor(payment.amountMinor ?? 0, payment.tipMinor), captured),
      roomMinor: lessMinor(captured, addMinor(payment.refundedMinor, pendingOn(rows, null))),
    })
  }
  // The booking's prepayment: what it captured less what it got back, never above what of it this
  // bill took off less what earlier lines already gave back to it.
  const { prepayment } = advance
  const givenBackMinor = advance.rows
    .filter((row) => row.origin === 'line' && row.failedAt === null)
    .reduce((total, row) => addMinor(total, row.amountMinor), 0)
  const prepaymentRoomMinor =
    prepayment === null ||
    prepayment.state !== 'captured' ||
    prepayment.providerPaymentRef === null ||
    prepayment.capturedMinor === null
      ? 0
      : Math.min(
          lessMinor(
            prepayment.capturedMinor,
            addMinor(prepayment.refundedMinor, pendingOn(advance.rows, null)),
          ),
          lessMinor(payment.advanceMinor, givenBackMinor),
        )
  const split = splitAdvanceRefundMinor(refund.amountMinor, cards, prepaymentRoomMinor)
  if (split === null) return refused(null, 'refund_above_payment')
  const parts: AdvancePart[] = cards.flatMap((card, index) => {
    const share = split.cards[index] ?? 0
    return share > 0
      ? [
          {
            payment: card.payment,
            holdId: card.holdId,
            bounds: card.bounds,
            unsentMinor: card.unsentMinor,
            amountMinor: share,
          },
        ]
      : []
  })
  if (prepayment !== null && split.prepaymentMinor > 0) {
    parts.push({
      payment: prepayment,
      holdId: null,
      // Its own charge and refunds, held against the bill's night: the line is the bill's.
      bounds: { ...prepayment, serviceDate: payment.serviceDate },
      unsentMinor: unsentOn(advance.rows),
      amountMinor: split.prepaymentMinor,
    })
  }
  for (const part of parts) {
    const problem = refundBoundsProblem({
      payment: part.bounds,
      line,
      amountMinor: part.amountMinor,
      unsentMinor: part.unsentMinor,
      serviceDate: stx.serviceDate,
    })
    if (problem !== null) return refused(null, problem)
  }

  const seenAt = await stx.dbNow()
  const written: { readonly id: string; readonly part: AdvancePart }[] = []
  for (const part of parts) {
    const id = newId('rf')
    written.push({ id, part })
    await stx.tx.insert(paymentRefunds).values({
      id,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      paymentId: part.payment.id,
      origin: 'line',
      linePosition: line.position,
      holdId: part.holdId,
      amountMinor: part.amountMinor,
      seenAt,
      serviceDate: stx.serviceDate,
      ...stx.provenance,
    })
    // Each entry names the bill's table: the booking's part is this line's refund too.
    await stx.log({
      kind: 'payment.refund_requested',
      paymentId: part.payment.id,
      tableId: payment.tableId,
      sittingId: payment.sittingId,
      toState: 'requested',
      details: {
        refundId: id,
        amountMinor: part.amountMinor,
        line: line.position,
        ...(part.holdId === null ? {} : { holdId: part.holdId }),
        ...(part.payment.id === payment.id ? {} : { billPaymentId: payment.id }),
        providerKind: part.payment.providerKind,
      },
    })
  }
  const [first] = written
  if (first === undefined) return refused(null, 'refund_above_line')
  // The venue's group is told once for the line, about the payment of its first part that owes a
  // storno (the card's where it has one), so the alert closes with that part's storno; each part's
  // row is its own storno to-do. It names the bill's table either way.
  const owing = await firstOwingStorno(
    stx,
    written.map(({ id }) => id),
  )
  const told = written.find(({ id }) => id === owing)
  if (told !== undefined) {
    await insertRefundAlert(stx, told.part.payment, told.id, undefined, {
      tableId: payment.tableId,
      paymentDate: payment.serviceDate,
    })
  }
  for (const id of new Set(parts.map((part) => part.payment.id))) {
    await settleFailedAlerts(stx, { id })
  }
  await checkNight(stx, payment.id)
  return accepted(null, {
    details: {
      refundId: first.id,
      amountMinor: refund.amountMinor,
      paymentId: payment.id,
      cards: written.filter(({ part }) => part.payment.id === payment.id).length,
      prepaymentMinor: split.prepaymentMinor,
    },
  })
}

/**
 * `payment.refund_sent` (the worker): what the provider answered to `refundLine`: `sent` with the
 * provider's id of the refund, or `failed` with the provider's refusal (the refund did not go
 * through, so no storno is due for it). Repeating an answer changes nothing.
 *
 * Before each of the refund's calls the worker says `attempting`, and calls only where that was
 * accepted and the answer's `nextKey` is the key it is about to use. The first is recorded (`changed`):
 * from then on a call may have made the refund, even one that never got to say how it ended, so every
 * later call comes after a read of the provider's refunds (`PendingRefund.readFirst`). A worker that
 * took its call for the first, and is told that it is not, makes none: its next run reads first.
 *
 * A refund stays to be sent, and its tries are not counted, while (#1290):
 * - the provider refuses Restro's access (`failed` with such a code): that call made nothing, and
 *   the refund goes out once access is back. It ends as a failure once the venue's removal of Restro
 *   is recorded, as any other refusal does at once;
 * - nothing is settled (`unanswered`): the call got no answer (a timeout is not one), or too little is
 *   left at the provider and its refunds can't be read. The key stays the same;
 * - the provider's refunds hold this one, and that could not be recorded (`listed`): it is not sent
 *   again, and the next run reads and records once more;
 * - after an earlier attempt the provider's refunds can't be read (`unread`): whether it made this one
 *   is not known, so no call is made.
 * `unread` is also said of a refund the provider has and no reading showed yet. It changes nothing
 * (`refund_sent`) unless the venue removed Restro from the account: then it ends as not known.
 * The worker may say each of them on every run; the result then carries `waiting`.
 */
export function paymentRefundSent() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.refund_sent'),
      refundId,
      outcome: z.enum(['attempting', 'sent', 'failed', 'unanswered', 'listed', 'unread']),
      /** *Backend*: the provider's id of the refund, when `sent`. */
      providerRefundRef: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/)
        .optional(),
      /** The refusal's code when `failed`: a word, never the provider's message. */
      code: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,63}$/)
        .optional(),
      /** The key the call is made with (`refundKey`); the refund's id where left out. */
      idempotencyKey: z
        .string()
        .regex(/^rf_[A-Za-z0-9_-]+(:[0-9]{1,6})?$/)
        .optional(),
      /** The provider's own id of the call, for its support; null where it gave none. */
      requestId: RefusalRequestIdSchema.nullable().optional(),
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const [found] = await stx.tx
        .select({
          paymentId: paymentRefunds.paymentId,
          origin: paymentRefunds.origin,
          linePosition: paymentRefunds.linePosition,
          holdId: paymentRefunds.holdId,
        })
        .from(paymentRefunds)
        .where(
          and(eq(paymentRefunds.id, command.refundId), eq(paymentRefunds.venueId, stx.venueId)),
        )
      if (found === undefined) return refused(null, 'refund_missing')
      // A part of a line on a bill that used a party's prepayment may close the line's alert on
      // the other payment when its tries run out (`afterRefundFailed`): both payments' alerts are
      // locked together, sorted, before either payment row, so the two parts' steps never wait on
      // each other (#704). Plain reads; the alerts are locked below.
      // Neither a begun call nor a sent refund touches those alerts.
      const raises = command.outcome !== 'sent' && command.outcome !== 'attempting'
      let alertsAlsoOf: readonly string[] = []
      if (raises && found.origin === 'line' && found.holdId === null) {
        const [own] = await stx.tx
          .select()
          .from(payments)
          .where(and(eq(payments.id, found.paymentId), eq(payments.venueId, stx.venueId)))
        const line = own === undefined ? null : await advanceLinePayments(stx, own)
        alertsAlsoOf = line ?? []
      }
      // A table's payment takes its route; a booking's prepayment, whose row a line's refund on a
      // bill that used it may be (D181), its own locks.
      const locked = await lockRefundRoute(
        stx,
        found.paymentId,
        raises
          ? [
              PAYMENT_REFUNDED_KIND,
              PAYMENT_REFUND_FAILED_KIND,
              PAYMENT_ACCESS_WAITING_KIND,
              PAYMENT_STUCK_KIND,
              PAYMENT_REFUND_HELD_KIND,
              PAYMENT_UNCONFIRMED_KIND,
            ]
          : [PAYMENT_REFUNDED_KIND],
        alertsAlsoOf,
      )
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const [row] = await stx.tx
        .select()
        .from(paymentRefunds)
        .where(eq(paymentRefunds.id, command.refundId))
        .for('update')
      if (row === undefined || !ownRefund(row)) return refused(null, 'refund_missing')
      if (command.outcome === 'attempting') {
        if (row.failedAt !== null) return refused(null, 'refund_failed')
        if (row.providerRefundRef !== null) return refused(null, 'refund_sent')
        // Nobody knows how an earlier call ended: it is never sent again by itself (#1290).
        if (row.unknownAt !== null) return refused(null, 'refund_not_known')
        const { changed, nextKey } = await refundAttempted(
          stx,
          payment.id,
          row.id,
          command.idempotencyKey,
        )
        return accepted(null, { details: { refundId: row.id, changed, nextKey } })
      }
      if (command.outcome === 'sent') {
        if (command.providerRefundRef === undefined) return refused(null, 'invalid_command')
        // A person recorded that it was not refunded, and the provider's answer came after all: the
        // provider's word wins (#1290). It failed any other way: nothing to record.
        if (
          row.failedAt !== null &&
          !(await reviveNotRefunded(stx, payment, row, command.providerRefundRef))
        ) {
          return refused(null, 'refund_failed')
        }
        if (row.providerRefundRef !== null) {
          // The read-back named it first, or this is a repeat.
          return accepted(null, { details: { refundId: row.id, changed: false } })
        }
        await stx.tx
          .update(paymentRefunds)
          .set({
            providerRefundRef: command.providerRefundRef,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(paymentRefunds.id, row.id))
        await stx.log({
          kind: 'payment.refund_sent',
          paymentId: payment.id,
          ...refundPlaceOf(payment),
          toState: 'sent',
          details: {
            refundId: row.id,
            amountMinor: row.amountMinor,
            providerKind: payment.providerKind,
            ...cardOf(row),
          },
        })
        return accepted(null, { details: { refundId: row.id, changed: true } })
      }
      if (row.failedAt !== null) {
        return accepted(null, { details: { refundId: row.id, changed: false } })
      }
      if (row.providerRefundRef !== null) {
        // A refund the provider has did not fail. One that no reading showed yet can't be read any
        // more where Restro was removed from the account: nobody knows how it ends (#1412).
        if (command.outcome !== 'unread') return refused(null, 'refund_sent')
        if (refundNotKnown(row) || standingAnswer(row) !== null) {
          return accepted(null, { details: { refundId: row.id, changed: false, unknown: true } })
        }
        if (
          row.confirmedAt !== null ||
          refundHeld(row) ||
          !(await refundAccountRemoved(stx, payment, row.holdId))
        ) {
          return refused(null, 'refund_sent')
        }
        await recordNotKnown(stx, payment, row, 'access_lost')
        return accepted(null, { details: { refundId: row.id, changed: true, unknown: true } })
      }
      const wait = refundWaitOf(command)
      // Restro said already that nobody knows: only a definite answer of the provider adds to that.
      if (row.unknownAt !== null && wait !== null) {
        return accepted(null, { details: { refundId: row.id, changed: false, unknown: true } })
      }
      if (
        wait !== null &&
        (wait.kind === 'unanswered' ||
          wait.kind === 'listed' ||
          !(await refundAccountRemoved(stx, payment, row.holdId)))
      ) {
        await refundWaits(stx, locked, row.id, command.idempotencyKey ?? row.id, wait)
        return accepted(null, { details: { refundId: row.id, changed: false, waiting: true } })
      }
      if (wait?.kind === 'unread' && (await refundResultOpen(stx, payment.id, row.id))) {
        // Restro was removed from the account after a call that nothing answered: "not known", never
        // "failed" (#1290, D214). `failed_at` stays empty, so nothing gives the money back again.
        await stx.tx
          .update(paymentRefunds)
          .set({ unknownAt: sql`now()`, ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(paymentRefunds.id, row.id))
        await logNotKnown(stx, payment, row, 'access_lost')
        await closeRefundAlert(stx, payment, row)
        return accepted(null, { details: { refundId: row.id, changed: true, unknown: true } })
      }
      await stx.tx
        .update(paymentRefunds)
        .set({ failedAt: sql`now()`, ...stx.provenance, updatedAt: sql`now()` })
        .where(eq(paymentRefunds.id, row.id))
      await stx.log({
        kind: 'payment.refund_sent',
        paymentId: payment.id,
        ...refundPlaceOf(payment),
        toState: 'failed',
        reason: command.code ?? (wait?.kind === 'unread' ? 'access_lost' : 'refused'),
        details: {
          refundId: row.id,
          amountMinor: row.amountMinor,
          providerKind: payment.providerKind,
          ...cardOf(row),
        },
      })
      // One card of a group payment, or one part of a line on a bill that used the prepayment, is
      // tried again; else the refund's alert closes, as before.
      await afterRefundFailed(stx, locked, { ...row, failedAt: await stx.dbNow() })
      return accepted(null, { details: { refundId: row.id, changed: true } })
    },
  })
}

/** What a call that leaves the refund to be sent says; null where the refund did not go through. */
function refundWaitOf(command: {
  readonly outcome: string
  readonly code?: string | undefined
  readonly requestId?: string | null | undefined
}): RefundWait | null {
  if (command.outcome === 'unanswered') {
    return { kind: 'unanswered', requestId: command.requestId ?? null }
  }
  if (command.outcome === 'listed') return { kind: 'listed' }
  if (command.outcome === 'unread') return { kind: 'unread' }
  return command.code !== undefined && isAccountRefusal(command.code)
    ? { kind: 'refused', code: command.code, requestId: command.requestId ?? null }
    : null
}

/**
 * `payment_account.refund_route_on` (Restro's admin team only, #503): switches Restro's own refunds
 * back on after a stray refund (one made with Restro's key that has no row of ours) stopped them,
 * once the team has checked, and closes the alert about it. It asks `restro.refunds_on`, which no
 * role of a club can hold: everybody else is refused, an owner included. Nothing else ever
 * stops the route: the nightly alarm blocks nothing. The venue's own provider dashboard never
 * stopped working.
 */
export function paymentRefundRouteOn() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment_account.refund_route_on') }),
    origins: ['staff'],
    asks: 'restro.refunds_on',
    idempotency: 'by_nature',
    async handle(stx) {
      const switched = await stx.tx
        .update(paymentAccounts)
        .set({
          refundRouteOffAt: null,
          refundRouteOffReason: null,
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(paymentAccounts.venueId, stx.venueId),
            sql`${paymentAccounts.refundRouteOffAt} is not null`,
          ),
        )
        .returning({ venueId: paymentAccounts.venueId })
      if (switched.length === 0) return accepted(null, { details: { changed: false } })
      const open = await stx.tx
        .select({ id: alerts.id })
        .from(alerts)
        .where(
          and(
            eq(alerts.venueId, stx.venueId),
            eq(alerts.kind, PAYMENT_REFUND_ROUTE_OFF_KIND),
            isNull(alerts.doneAt),
          ),
        )
      await closeAlertRows(stx, open)
      await stx.log({ kind: 'settings.changed', reason: 'refund_route', details: { on: true } })
      return accepted(null, { details: { changed: true } })
    },
  })
}

// ---------------------------------------------------------------------------------------------
// What the worker reads

/** One refund of ours the worker has something to do for. */
export interface PendingRefund {
  readonly tenantId: string
  readonly venueId: string
  readonly refundId: string
  readonly paymentId: string
  /** `line`, or `share_ended` for a card's whole capture given back (D202, #1068). */
  readonly origin: string
  /**
   * The card of a group payment the refund goes to (#546); null on a payment with one card. For a
   * card, the provider's payment, the state and the amounts below are that card's.
   */
  readonly holdId: string | null
  readonly providerKind: string
  /** *Backend*: the provider's ids; only the worker reads them. */
  readonly accountRef: string
  readonly providerPaymentRef: string
  readonly providerRefundRef: string | null
  readonly amountMinor: number
  readonly state: string
  readonly capturedMinor: number | null
  readonly refundedMinor: number
  /**
   * The payment's service day; for a prepayment's part of a bill's line (D181), the bill's: the line
   * is the bill's, and so is the night it may be refunded in.
   */
  readonly serviceDate: string
  /** The day the refund was asked on: the day the worker holds the bounds against. */
  readonly refundServiceDate: string
  readonly closedMinor: number | null
  readonly closedQuantity: string | null
  readonly unsentMinor: number
  /** The key its next call takes (`refundKey`): a new one after each refusal of access (#1290). */
  readonly idempotencyKey: string
  /**
   * True after any earlier attempt (`refundAttemptedSql`): that call may have made the refund, and
   * Restro's own record of it can be missing (no answer came, the worker died, or could not write it
   * down). So the provider's refunds are read before the next call, and it is made only where they do
   * not hold this one. True too for a refund with no attempt on record that was asked longer ago than
   * `REFUND_READ_FIRST_AFTER_MS`, and for one with an `earlierUnknown`. Any other first call needs no
   * read.
   */
  readonly readFirst: boolean
  /**
   * The refunds asked for before this one for the same line and card, which ended with nobody knowing
   * whether they went through: this one is sent only where the provider holds none of them.
   */
  readonly earlierUnknown: readonly string[]
  /**
   * Sent a day ago or more and never read back, and Restro's team not told of it yet
   * (`payment.refund_unread`).
   */
  readonly unreadForADay: boolean
}

/**
 * How long after it was asked a refund with no attempt on record is read at the provider before its
 * first call too (#1290). The code before attempts were recorded left no step for a call that got no
 * answer, and the provider may have forgotten that call's key since. A refund's first call comes
 * within a run or two (a minute each), so an hour is never a refund's ordinary start; and where it is
 * one after all, because the worker was down, the read is harmless.
 */
export const REFUND_READ_FIRST_AFTER_MS = 60 * 60_000

/** Where a run over the pending refunds stood: after this refund, in the order they are read. */
export interface RefundPlace {
  readonly tenantId: string
  /** When the refund was asked for, as the database writes it (its microseconds decide the order). */
  readonly seenAt: string
  readonly refundId: string
}

/** Why a refund of ours can be neither sent nor read back, whatever the provider says. */
export type RefundBlocked = 'no_account_or_payment' | 'venue_deleted'

/** One refund that is not final, or one that nothing can be asked about. */
export type PendingRefundEntry = { readonly place: RefundPlace } & (
  | { readonly refund: PendingRefund }
  | { readonly blocked: RefundBlocked }
)

/** How many refunds one read takes: what a run holds in memory. */
const REFUND_PAGE = 100

/**
 * The refunds Restro sent that are not final: not yet asked of the provider (`providerRefundRef`
 * null) or asked and not yet read back. A failed row, and one read back, are done (one the provider
 * holds is read again by `heldRefundReads`); one that rests
 * between two refusals of access (`refundRestsSql`) is left out until its next try. One that can't be
 * asked about at all is named as such, never left out in silence.
 *
 * Every one of them comes up, once, whoever waits before it (#1290): each organisation's refunds
 * oldest first, a page at a time, starting after `from` and going on from the beginning until `from`
 * is reached again. A caller that stops early goes on from the last `place` next time. A refund asked
 * for after the start is for the next run, so a new try is never made in the run that failed.
 */
export async function* pendingRefunds(
  pool: DbPool,
  options: { readonly from?: RefundPlace | null; readonly pageSize?: number } = {},
): AsyncGenerator<PendingRefundEntry> {
  const { from = null, pageSize = REFUND_PAGE } = options
  const organisations = await withSystem(pool, (tx) =>
    tx
      .select({ id: authOrganization.id, startedAt: sql<string>`now()::text` })
      .from(authOrganization),
  )
  // One order in every process, not the database's collation: `from` was compared by it before.
  const ids = organisations.map(({ id }) => id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const until = organisations[0]?.startedAt
  if (until === undefined) return
  const tenants: { id: string; after?: RefundPlace; upTo?: RefundPlace }[] = []
  if (from === null) tenants.push(...ids.map((id) => ({ id })))
  else {
    const there = ids.includes(from.tenantId)
    if (there) tenants.push({ id: from.tenantId, after: from })
    tenants.push(...ids.filter((id) => id > from.tenantId).map((id) => ({ id })))
    tenants.push(...ids.filter((id) => id < from.tenantId).map((id) => ({ id })))
    if (there) tenants.push({ id: from.tenantId, upTo: from })
  }
  for (const { id, after, upTo } of tenants) {
    let last = after
    for (;;) {
      const page = await pendingRefundPage(pool, id, { after: last, upTo, until, pageSize })
      yield* page
      last = page.at(-1)?.place
      if (last === undefined || page.length < pageSize) break
    }
  }
}

/**
 * True while a refund of ours sent through this provider waits because access is refused
 * (`refundWaitsForAccessSql`), in any organisation: one that rests between two refusals too, which
 * `pendingRefunds` leaves out. Not at a deleted venue, where the worker sends nothing any more.
 */
export async function refundsWaitForAccess(pool: DbPool, providerKind: string): Promise<boolean> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  for (const { id } of organisations) {
    const waiting = await withTenant(pool, id, (tx) =>
      tx
        .select({ id: paymentRefunds.id })
        .from(paymentRefunds)
        .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
        .innerJoin(venues, eq(venues.id, paymentRefunds.venueId))
        .where(
          and(
            eq(payments.providerKind, providerKind),
            isNull(venues.archivedAt),
            inArray(paymentRefunds.origin, [...OWN_REFUND_ORIGINS]),
            isNull(paymentRefunds.confirmedAt),
            refundWaitsForAccessSql,
          ),
        )
        .limit(1),
    )
    if (waiting.length > 0) return true
  }
  return false
}

/** One page of an organisation's pending refunds, oldest first. */
async function pendingRefundPage(
  pool: DbPool,
  tenantId: string,
  bounds: {
    readonly after: RefundPlace | undefined
    readonly upTo: RefundPlace | undefined
    readonly until: string
    readonly pageSize: number
  },
): Promise<readonly PendingRefundEntry[]> {
  const { after, upTo } = bounds
  const order = sql`(${paymentRefunds.seenAt}, ${paymentRefunds.id})`
  const at = (place: RefundPlace) => sql`(${place.seenAt}::timestamptz, ${place.refundId}::text)`
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({
        seenAt: sql<string>`${paymentRefunds.seenAt}::text`,
        venueDeleted: sql<boolean>`${venues.archivedAt} is not null`,
        unreadForADay: refundUnreadUntoldSql,
        venueId: paymentRefunds.venueId,
        refundId: paymentRefunds.id,
        paymentId: paymentRefunds.paymentId,
        origin: paymentRefunds.origin,
        holdId: paymentRefunds.holdId,
        providerKind: payments.providerKind,
        // Where the card was charged: the venue's account may be another by now (D213 §1). Its
        // account now is only for a payment from before its own was recorded.
        accountRef: sql<
          string | null
        >`coalesce(${paymentHolds.providerAccountRef}, ${payments.providerAccountRef}, ${paymentAccounts.accountRef})`,
        // A card of a group payment (#546): its own provider payment, state and amounts.
        providerPaymentRef: sql<
          string | null
        >`case when ${paymentRefunds.holdId} is null then ${payments.providerPaymentRef} else ${paymentHolds.providerPaymentRef} end`,
        providerRefundRef: paymentRefunds.providerRefundRef,
        amountMinor: paymentRefunds.amountMinor,
        state: sql<string>`case when ${paymentRefunds.holdId} is null then ${payments.state}
            when ${moneyTakenSql()} and ${paymentHolds.state} = 'captured' then 'captured'
            else coalesce(${paymentHolds.state}, 'missing') end`,
        capturedMinor: sql<
          string | null
        >`case when ${paymentRefunds.holdId} is null then ${payments.capturedMinor} else ${paymentHolds.capturedMinor} end`,
        refundedMinor: sql<string>`case when ${paymentRefunds.holdId} is null then ${payments.refundedMinor} else ${paymentHolds.refundedMinor} end`,
        // A booking's prepayment's part of a bill's line (D181): the bill's night and line.
        serviceDate: sql<string>`coalesce(${advanceBill.serviceDate}, ${payments.serviceDate})`,
        refundServiceDate: paymentRefunds.serviceDate,
        closedMinor: paymentLines.closedMinor,
        closedQuantity: paymentLines.closedQuantity,
        // On one card, as before: Restro's refunds the provider has no id of yet. On a card of a
        // group payment: its refunds not read back yet, which its listed total does not hold.
        unsentMinor: sql<string>`case when ${paymentRefunds.holdId} is null then
            coalesce((select sum(r.amount_minor) from ${paymentRefunds} r
              where r.payment_id = ${paymentRefunds.paymentId} and r.origin = 'line'
                and r.failed_at is null and r.provider_refund_ref is null), 0)
            else coalesce((select sum(r.amount_minor) from ${paymentRefunds} r
              where r.payment_id = ${paymentRefunds.paymentId} and r.hold_id = ${paymentRefunds.holdId}
                and r.origin in ('line', 'share_ended') and r.failed_at is null
                and r.confirmed_at is null and r.pending_at is null), 0) end`,
        accessRefusals: refundAccessRefusalsSql,
        attempted: refundAttemptedSql,
        earlierUnknown: earlierUnknownSql,
        old: sql<boolean>`${paymentRefunds.seenAt} <= now() - ${REFUND_READ_FIRST_AFTER_MS} * interval '1 millisecond'`,
      })
      .from(paymentRefunds)
      .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
      .innerJoin(venues, eq(venues.id, paymentRefunds.venueId))
      .leftJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
      .leftJoin(advanceBill, advanceBillOn(payments))
      .leftJoin(
        paymentAccounts,
        and(
          eq(paymentAccounts.venueId, paymentRefunds.venueId),
          eq(paymentAccounts.providerKind, payments.providerKind),
        ),
      )
      // A card's whole refund (`share_ended`) names no line.
      .leftJoin(
        paymentLines,
        and(
          eq(paymentLines.paymentId, sql`coalesce(${advanceBill.id}, ${paymentRefunds.paymentId})`),
          eq(paymentLines.position, paymentRefunds.linePosition),
        ),
      )
      .where(
        and(
          inArray(paymentRefunds.origin, [...OWN_REFUND_ORIGINS]),
          isNull(paymentRefunds.failedAt),
          isNull(paymentRefunds.confirmedAt),
          isNull(paymentRefunds.pendingAt),
          sql`not ${refundGivenUpSql}`,
          sql`${paymentRefunds.seenAt} <= ${bounds.until}::timestamptz`,
          sql`not ${refundRestsSql}`,
          after === undefined ? undefined : sql`${order} > ${at(after)}`,
          upTo === undefined ? undefined : sql`${order} <= ${at(upTo)}`,
        ),
      )
      .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
      .limit(bounds.pageSize),
  )
  return rows.map((row): PendingRefundEntry => {
    const place = { tenantId, seenAt: row.seenAt, refundId: row.refundId }
    if (row.venueDeleted) return { place, blocked: 'venue_deleted' }
    if (row.accountRef === null || row.providerPaymentRef === null) {
      return { place, blocked: 'no_account_or_payment' }
    }
    return {
      place,
      refund: {
        tenantId,
        venueId: row.venueId,
        refundId: row.refundId,
        paymentId: row.paymentId,
        origin: row.origin,
        holdId: row.holdId,
        providerKind: row.providerKind,
        accountRef: row.accountRef,
        providerPaymentRef: row.providerPaymentRef,
        providerRefundRef: row.providerRefundRef,
        amountMinor: row.amountMinor,
        state: row.state,
        capturedMinor: row.capturedMinor === null ? null : Number(row.capturedMinor),
        refundedMinor: Number(row.refundedMinor),
        serviceDate: row.serviceDate,
        refundServiceDate: row.refundServiceDate,
        closedMinor: row.closedMinor ?? null,
        closedQuantity: row.closedQuantity ?? null,
        unsentMinor: Number(row.unsentMinor),
        idempotencyKey: refundKey(row.refundId, row.accessRefusals),
        readFirst: row.attempted || row.old || row.earlierUnknown.length > 0,
        earlierUnknown: row.earlierUnknown,
        unreadForADay: row.unreadForADay,
      },
    }
  })
}
