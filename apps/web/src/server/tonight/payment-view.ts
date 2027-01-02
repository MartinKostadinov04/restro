// What the payment parts of the end of the night and the payment sheet draw (#115; paying plan
// `docs/deliverables/2026-10-29-tonight-paying-plan.md`), made from core's `readNightPayments` and
// `readPaymentDetail` by pure functions so the rows, the words and the roles can be tested without a
// database. Plain data, safe to send to the browser: our ids and public fields only (rule 3), times
// as text in the venue's zone, money as minor units.
import {
  type DisputeEvidenceInput,
  disputeEvidenceText,
  type NightBooking,
  type NightPayFix,
  type NightPaymentRow,
  type NightPayments,
  type NightUnknownPayment,
  type PaymentDetail,
  type PaymentSong,
  paymentNumberOf,
  type RefundAnswer,
  type RefundRecord,
} from '@restro/core/service'

import { providerDisplayName } from '@/connectors/notices'

import type { PayingFlagView } from '../paying-flag'
import { clockIn, type PaymentPartView, paymentPartsOf } from './night-view'
import { type ActionRow, holdOf, MONEY_VARIANT, type MoneyVariant } from './view'
import { type WhoView, whoView } from './who'

/** One payment of the night as section 3 draws it. */
export interface PaymentRowView {
  readonly id: string
  readonly table: string
  readonly numbered: boolean
  readonly bar: string | null
  readonly payTable: string | null
  readonly state: string
  /** The reason code (the screen words it; a code with no word is never drawn raw). */
  readonly reason: string | null
  /** Who cancelled it, where that is known (#1290): the guest, or the venue's staff. */
  readonly cancelledBy?: 'guest' | 'staff'
  readonly amountMinor: number | null
  /** Null for a role that never sees tips. */
  readonly tipMinor: number | null
  readonly receiptNumber: string | null
  readonly currency: string
  readonly time: string
  /** The cards of a group payment that stopped (#1290). */
  readonly parts?: readonly PaymentPartView[]
}

export function paymentRowView(
  row: NightPaymentRow,
  clock: ReturnType<typeof clockIn>,
): PaymentRowView {
  return {
    id: row.id,
    table: row.table,
    numbered: row.numbered,
    bar: row.bar,
    payTable: row.payTable,
    state: row.state,
    reason: row.reason,
    ...(row.cancelledBy === undefined ? {} : { cancelledBy: row.cancelledBy }),
    amountMinor: row.amountMinor,
    tipMinor: row.tipMinor,
    receiptNumber: row.receiptNumber,
    currency: row.currency,
    time: clock(row.at) ?? '',
    ...(row.cards === undefined || row.cards.length === 0
      ? {}
      : { parts: paymentPartsOf(row.cards, true) }),
  }
}

/**
 * The booking a prepayment, its refund or its dispute is of (#690): the party's name and the hour
 * the booking starts on the venue's clock, as Tonight's booking sheet names it. No phone, no email.
 */
export interface BookingView {
  readonly party: string
  readonly time: string
}

export function bookingView(
  booking: NightBooking | null,
  clock: ReturnType<typeof clockIn>,
): BookingView | null {
  return booking === null
    ? null
    : { party: booking.partyLabel, time: clock(booking.startsAt) ?? '' }
}

/** One booking's prepayment taken online, on the night of its booking (#690). */
export interface PrepaymentRowView {
  readonly paymentId: string
  readonly paymentNumber: string
  readonly booking: BookingView
  readonly amountMinor: number | null
  readonly refundedMinor: number
  readonly currency: string
  /** The dispute's state (`open`, `won`, `lost`); null for none. */
  readonly dispute: string | null
}

/** The song request a song payment is of (#796), as its money rows name it. */
export type SongView = PaymentSong

/** One song request's card payment taken, on its request's night (#796): named by its song. */
export interface SongPaymentRowView {
  readonly paymentId: string
  readonly paymentNumber: string
  readonly song: PaymentSong
  readonly amountMinor: number | null
  readonly refundedMinor: number
  readonly currency: string
  /** The dispute's state (`open`, `won`, `lost`); null for none. */
  readonly dispute: string | null
  /** When it was paid, on the venue's clock. */
  readonly time: string
}

/** One money alert and its answer (section 4). */
export interface MoneyAlertView {
  readonly alertId: string
  readonly variant: MoneyVariant
  /** The second question (items not back) has its own title. */
  readonly linesNotBack: boolean
  /** A payment nobody knows the end of (D213): items left on a payment table have their own answer. */
  readonly outcomeUnknown?: true
  /** A capture that failed with the bill still open on the POS (#1290). */
  readonly billOpen?: true
  /** Only some of the cards were charged, and something was still to be collected (#1290). */
  readonly partPaid?: true
  readonly table: string
  readonly numbered: boolean
  readonly answer: {
    readonly code: string
    readonly by: WhoView
    readonly time: string
  } | null
}

/** The money sections of the night (4–6), for managers and owners. */
export interface MoneySectionsView {
  readonly alerts: readonly MoneyAlertView[]
  /** The day's refunds, then the earlier ones still waiting for a storno (#222). */
  readonly refunds: readonly RefundRowView[]
  /** The night's refunds Restro sent passed the alarm (148); it blocks nothing. */
  readonly refundAlarm?: boolean
  /** The disputes opened on the day (#222). */
  readonly disputes: readonly {
    readonly paymentId: string
    readonly paymentNumber: string
    readonly table: string
    readonly numbered: boolean
    /** The booking whose prepayment is disputed (no table then), #690. */
    readonly booking?: BookingView | null
    /** The song request whose payment is disputed (no table then), #796. */
    readonly song?: PaymentSong | null
    readonly amountMinor: number | null
    readonly currency: string
    readonly state: string
    /** The payment's service day. */
    readonly serviceDate: string
    /** The provider's answer-by date in the venue's zone; null where it gave none. */
    readonly due: { readonly date: string; readonly time: string } | null
  }[]
  readonly openDisputes: number
}

/** What a person recorded of a refund nobody knew the end of, and of its receipt (#1290, D214). */
export interface RefundRecordView {
  /** Nobody knows whether it went through: never "failed", never "being sent". */
  readonly unknown?: boolean
  /** A person's answer, kept apart from the provider's own word. */
  readonly answer?: RefundAnswerView | null
  /** Nobody knows whether a receipt was printed: the storno is asked for only if one was. */
  readonly receiptUnknown?: boolean
  /** Who recorded that none was printed; null once a receipt is known. */
  readonly noReceiptSaid?: { readonly by: WhoView; readonly time: string } | null
}

/** What a person recorded about a refund, and when. */
export interface RefundAnswerView {
  readonly value: RefundAnswer
  readonly by: WhoView
  readonly time: string
}

const answerView = (
  answer: RefundRecord['answer'],
  clock: ReturnType<typeof clockIn>,
): RefundAnswerView | null =>
  answer === null
    ? null
    : { value: answer.value, by: whoView(answer.who, null), time: clock(answer.at) ?? '' }

const recordView = (
  refund: RefundRecord,
  clock: ReturnType<typeof clockIn>,
): Required<RefundRecordView> => ({
  unknown: refund.unknown,
  answer: answerView(refund.answer, clock),
  receiptUnknown: refund.receiptUnknown,
  noReceiptSaid:
    refund.noReceiptSaid === null
      ? null
      : {
          by: whoView(refund.noReceiptSaid.who, null),
          time: clock(refund.noReceiptSaid.at) ?? '',
        },
})

/** One refund of section 5. */
export interface RefundRowView extends RefundRecordView {
  readonly refundId: string
  readonly paymentId: string
  readonly paymentNumber: string
  readonly table: string
  readonly numbered: boolean
  /** The booking whose prepayment this refund is of (no table then), #690. */
  readonly booking?: BookingView | null
  /** The song request whose payment this refund is of (no table then), #796. */
  readonly song?: PaymentSong | null
  readonly amountMinor: number
  readonly currency: string
  readonly receiptNumber: string | null
  readonly serviceDate: string
  readonly earlier: boolean
  readonly failed: boolean
  readonly storno: { readonly by: WhoView; readonly time: string } | null
  /** Who saw a refund that did not go through ("Got it", #234), and when. */
  readonly seen: { readonly by: WhoView; readonly time: string } | null
  /** The provider has it and hasn't made it yet (#1398). */
  readonly held?: boolean
  /** The name of the provider that took the payment; the venue's own may be another by now. */
  readonly provider?: string | null
  /** For a refund Restro sent for a line marked "Not served" (148): who asked. */
  readonly requestedBy?: WhoView | null
  /** Restro sent it and the provider's list does not show it yet. */
  readonly sending?: boolean
  /** Not sent: the provider refuses Restro's access, and it goes once access is back (#1290). */
  readonly waitsForAccess?: boolean
  /** No receipt covers the card's money (D202, #1068, #1290): no storno owed. */
  readonly noReceipt?: boolean
}

/** The payments of one night as the page draws them. */
export interface PaymentsView {
  readonly day: string
  readonly full: boolean
  /** The single payments aren't this reader's: none are listed (#1281). */
  readonly unlisted?: true
  readonly counts: NightPayments['counts']
  /** Section 1's rows for payments: the same row and answer as Tonight's. */
  readonly fix: readonly ActionRow[]
  /** A payment charged with no receipt number: a line, no answer. */
  readonly noReceipt: readonly {
    readonly paymentId: string
    readonly paymentNumber: string
    readonly table: string
    readonly numbered: boolean
  }[]
  /** Paper receipts never marked Brought (#200): a line with the payment number, no answer. */
  readonly notBrought: readonly {
    readonly paymentId: string
    readonly paymentNumber: string
    readonly table: string
    readonly numbered: boolean
  }[]
  /**
   * The payments nobody knows the end of (D213): a line each, no answer here, on their own night
   * and on today's page until closing by hand exists (#1290, part 3).
   */
  readonly unknown?: readonly NightUnknownPayment[]
  /**
   * A card of a group payment that was charged and whose refund did not go through (#1290): a line
   * each, no answer here. Left out for a role that sees no refunds.
   */
  readonly cardRefunds?: readonly {
    readonly refundId: string
    readonly paymentNumber: string
    readonly table: string
    readonly numbered: boolean
    readonly amountMinor: number
    readonly currency: string
    readonly provider: string | null
  }[]
  /** Refunds still waiting for a storno, from any day: a line each, no answer here (#222). */
  readonly stornoFix: readonly {
    readonly refundId: string
    readonly paymentId: string
    readonly paymentNumber: string
    readonly table: string
    readonly numbered: boolean
    /** The party of a booking whose prepayment was refunded (#584); null for a table's payment. */
    readonly booking: string | null
    /** Nobody knows whether a receipt was printed: a storno only if one was (#1290). */
    readonly receiptUnknown?: boolean
  }[]
  readonly rows: readonly PaymentRowView[]
  /** The night's bookings' prepayments, named by their booking (#690). */
  readonly prepayments?: readonly PrepaymentRowView[]
  /** The night's song requests' card payments, named by their song (#796). */
  readonly songPayments?: readonly SongPaymentRowView[]
  readonly hasMore: boolean
  readonly paying: NightPayments['paying']
  /**
   * Card payments are stopped now, whichever night is read (#1290): the flag above the page, with
   * the name of the connected account's provider. Null while they work or Restro's own pause shows.
   */
  readonly stopped?: Pick<PayingFlagView, 'state' | 'provider'> | null
  /** The payment provider's name for `{provider}`, or null where it is not known. */
  readonly provider: string | null
  readonly money: MoneySectionsView | null
}

const FIX_VARIANT = {
  unconfirmed: 'question',
  capture_failed: 'capture_failed',
  stranded: 'stuck',
  expired: 'hold_expired',
} as const

const FIX_KIND = {
  question: 'pay',
  capture_failed: 'failed',
  stuck: 'stuck',
  hold_expired: 'failed',
} as const

function payFixRow(fix: NightPayFix, timezone: string): ActionRow | null {
  if (fix.problem === 'no_receipt') return null
  const variant = FIX_VARIANT[fix.problem]
  const { payment } = fix
  return {
    id: fix.alert?.id ?? payment.id,
    kind: FIX_KIND[variant],
    tableId: payment.tableId,
    table: payment.table,
    numbered: payment.numbered,
    at: (fix.alert?.raisedAt ?? payment.at).toISOString(),
    money: {
      variant,
      alertId: fix.alert?.id ?? '',
      paymentId: payment.id,
      question: fix.question,
      amountMinor: payment.amountMinor,
      chargeMinor: fix.chargeMinor,
      reference: payment.reference,
      holdUntil: variant === 'question' ? holdOf(payment.captureBefore, timezone) : null,
      holdAt: variant === 'question' ? (payment.captureBefore?.getTime() ?? null) : null,
      earlier: fix.earlier,
      charged: false,
      ...(fix.billOpen ? { billOpen: true } : {}),
      ...(fix.ownTable ? { ownTable: true } : {}),
      ...(fix.paidTwice ? { paidTwice: true } : {}),
      ...(fix.toCollectMinor === undefined ? {} : { toCollectMinor: fix.toCollectMinor }),
    },
  }
}

export function paymentsView(read: NightPayments, timezone: string): PaymentsView {
  const clock = clockIn(timezone)
  return {
    day: read.day,
    full: read.full,
    counts: read.counts,
    fix: read.fix.flatMap((fix) => {
      const row = payFixRow(fix, timezone)
      return row === null ? [] : [row]
    }),
    noReceipt: read.fix
      .filter((fix) => fix.problem === 'no_receipt')
      .map((fix) => ({
        paymentId: fix.payment.id,
        paymentNumber: paymentNumberOf(fix.payment.id),
        table: fix.payment.table,
        numbered: fix.payment.numbered,
      })),
    notBrought: read.notBrought.map((entry) => ({
      paymentId: entry.paymentId,
      paymentNumber: entry.paymentNumber,
      table: entry.name ?? entry.number ?? '',
      numbered: entry.name === null && entry.number !== null,
    })),
    unknown: read.unknown,
    stornoFix: read.stornoFix.map((fix) => ({
      refundId: fix.refundId,
      paymentId: fix.paymentId,
      paymentNumber: fix.paymentNumber,
      table: fix.table,
      numbered: fix.numbered,
      booking: fix.booking,
      receiptUnknown: fix.receiptUnknown,
    })),
    cardRefunds: read.cardRefunds.map((refund) => ({
      refundId: refund.refundId,
      paymentNumber: refund.paymentNumber,
      table: refund.table,
      numbered: refund.numbered,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
      provider: providerDisplayName(refund.providerKind),
    })),
    rows: read.rows.map((row) => paymentRowView(row, clock)),
    prepayments: read.prepayments.map((prepayment) => ({
      paymentId: prepayment.id,
      paymentNumber: prepayment.paymentNumber,
      booking: bookingView(prepayment.booking, clock) as BookingView,
      amountMinor: prepayment.amountMinor,
      refundedMinor: prepayment.refundedMinor,
      currency: prepayment.currency,
      dispute: prepayment.dispute,
    })),
    songPayments: read.songPayments.map((payment) => ({
      paymentId: payment.id,
      paymentNumber: payment.paymentNumber,
      song: payment.song,
      amountMinor: payment.amountMinor,
      refundedMinor: payment.refundedMinor,
      currency: payment.currency,
      dispute: payment.dispute,
      time: clock(payment.at) ?? '',
    })),
    ...(read.unlisted === true ? { unlisted: true as const } : {}),
    hasMore: read.hasMore,
    paying: read.paying,
    stopped:
      read.cardsStopped === null
        ? null
        : {
            state: read.cardsStopped.problem,
            provider: providerDisplayName(read.cardsStopped.providerKind),
          },
    provider: providerDisplayName(read.providerKind),
    money:
      read.money === null
        ? null
        : {
            alerts: read.money.alerts.flatMap((alert): MoneyAlertView[] => {
              const variant = MONEY_VARIANT[alert.kind]
              if (variant === undefined) return []
              return [
                {
                  alertId: alert.alertId,
                  variant,
                  linesNotBack: alert.kind === 'payment_lines_not_back',
                  ...(alert.outcomeUnknown ? { outcomeUnknown: true } : {}),
                  ...(alert.billOpen ? { billOpen: true } : {}),
                  ...(alert.partPaid ? { partPaid: true } : {}),
                  table: alert.table,
                  numbered: alert.numbered,
                  answer:
                    alert.answer === null
                      ? null
                      : {
                          code: alert.answer.code,
                          by: whoView(alert.answer.who, alert.answer.via),
                          time: clock(alert.answer.at) ?? '',
                        },
                },
              ]
            }),
            refundAlarm: read.money.refundAlarm,
            refunds: read.money.refunds.map(
              (refund): RefundRowView => ({
                refundId: refund.refundId,
                paymentId: refund.paymentId,
                paymentNumber: refund.paymentNumber,
                table: refund.table,
                numbered: refund.numbered,
                booking: bookingView(refund.booking, clock),
                song: refund.song,
                amountMinor: refund.amountMinor,
                currency: refund.currency,
                receiptNumber: refund.receiptNumber,
                serviceDate: refund.serviceDate,
                earlier: refund.earlier,
                failed: refund.failed,
                held: refund.held,
                provider: providerDisplayName(refund.providerKind),
                requestedBy: refund.requestedBy === null ? null : whoView(refund.requestedBy, null),
                sending: refund.sending,
                waitsForAccess: refund.waitsForAccess,
                noReceipt: refund.noReceipt,
                ...recordView(refund, clock),
                storno:
                  refund.storno === null
                    ? null
                    : {
                        by: whoView(refund.storno.who, refund.storno.via),
                        time: clock(refund.storno.at) ?? '',
                      },
                seen:
                  refund.seen === null
                    ? null
                    : {
                        by: whoView(refund.seen.who, refund.seen.via),
                        time: clock(refund.seen.at) ?? '',
                      },
              }),
            ),
            disputes: read.money.disputes.rows.map((dispute) => ({
              paymentId: dispute.paymentId,
              paymentNumber: dispute.paymentNumber,
              table: dispute.table,
              numbered: dispute.numbered,
              booking: bookingView(dispute.booking, clock),
              song: dispute.song,
              amountMinor: dispute.amountMinor,
              currency: dispute.currency,
              state: dispute.state,
              serviceDate: dispute.serviceDate,
              due: holdOf(dispute.dueAt, timezone),
            })),
            openDisputes: read.money.disputes.openCount,
          },
  }
}

/** The release reasons on a page that have no word: reported by the loader, never shown raw. */
export function reasonsWithoutWord(
  rows: readonly { readonly state: string; readonly reason: string | null }[],
  words: Readonly<Record<string, string>>,
): string[] {
  return [
    ...new Set(
      rows.flatMap((row) =>
        row.state === 'released' && row.reason !== null && words[row.reason] === undefined
          ? [row.reason]
          : [],
      ),
    ),
  ]
}

/** One payment for its sheet (the Log's and the end of the night's). */
export interface PaymentDetailView {
  readonly row: PaymentRowView
  /** The number the guest shows the waiter on the Paid screen. */
  readonly number: string
  readonly lines: readonly {
    readonly name: string
    readonly quantity: string
    readonly amountMinor: number
    /** The line's place in the payment: what "Not served" names (148). */
    readonly position?: number
    /** What the POS closed the line for; null when it was not paid (never refundable). */
    readonly closedMinor?: number | null
    /**
     * Restro's own refund of the line: `sending` until the provider's list shows it (D72). When
     * `failed`, `amountMinor` is what did not go through and `refundedMinor` what the other cards
     * got back (#987 item 2): "Not served" sends that part again.
     */
    readonly refund?: {
      /** `unknown`: nobody knows whether it went through, so it is never sent again (#1290). */
      readonly state: 'sending' | 'refunded' | 'failed' | 'unknown'
      readonly amountMinor: number
      readonly refundedMinor?: number
      /** Not sent: the provider refuses Restro's access, and it goes once access is back (#1290). */
      readonly waitsForAccess?: boolean
      readonly by: WhoView
      /** A person's answer about it (#1290); null where none stands. */
      readonly answer?: RefundAnswerView | null
    } | null
  }[]
  /** Restro's own refunds are switched off at the venue (the tripwire, 148). */
  readonly refundRouteOff?: boolean
  readonly steps: readonly {
    readonly time: string
    readonly kind: 'payment.state' | 'payment.answered'
    readonly state: string | null
    readonly reason: string | null
    /** As the row above has it. */
    readonly cancelledBy?: 'guest' | 'staff'
    readonly by: WhoView
  }[]
  /** The payment provider's name for `{provider}`, or null where it is not known. */
  readonly provider: string | null
  /** The refunds the venue made at the provider, oldest first (#222). */
  readonly refunds: readonly (RefundRecordView & {
    readonly amountMinor: number
    readonly time: string
    readonly failed: boolean
    /** The provider has it and hasn't made it yet (#1398). */
    readonly held?: boolean
    /** Restro sent it for a line marked "Not served" (148), and who asked. */
    readonly requestedBy?: WhoView | null
    /** Restro sent it and the provider's list does not show it yet. */
    readonly sending?: boolean
    /** Not sent: the provider refuses Restro's access, and it goes once access is back (#1290). */
    readonly waitsForAccess?: boolean
    /** No receipt covers the card's money (D202, #1068, #1290): no storno owed. */
    readonly noReceipt?: boolean
    readonly storno: { readonly by: WhoView; readonly time: string } | null
  })[]
  /** Where a dispute stands (#222); null for none. */
  readonly dispute: {
    readonly state: string
    readonly due: { readonly date: string; readonly time: string } | null
  } | null
  /**
   * The "Dispute evidence" text in both languages (#222), for `payments.dispute` only; the sheet
   * copies and prints the one for the screen's language, or the English one on request.
   */
  readonly evidence: { readonly bg: string; readonly en: string } | null
}

/** The evidence text of a payment in both languages. */
export function evidenceTexts(evidence: DisputeEvidenceInput): { bg: string; en: string } {
  return { bg: disputeEvidenceText(evidence, 'bg'), en: disputeEvidenceText(evidence, 'en') }
}

export function paymentDetailView(detail: PaymentDetail, timezone: string): PaymentDetailView {
  const clock = clockIn(timezone)
  return {
    row: paymentRowView(detail.payment, clock),
    number: detail.number,
    lines: detail.lines.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      amountMinor: line.amountMinor,
      position: line.position,
      closedMinor: line.closedMinor,
      refund:
        line.refund === null
          ? null
          : {
              state: line.refund.state,
              amountMinor: line.refund.amountMinor,
              refundedMinor: line.refund.refundedMinor,
              waitsForAccess: line.refund.waitsForAccess,
              by: whoView(line.refund.by, null),
              answer: answerView(line.refund.answer, clock),
            },
    })),
    refundRouteOff: detail.refundRouteOff,
    steps: detail.steps.map((step) => ({
      time: clock(step.at) ?? '',
      kind: step.kind,
      state: step.toState,
      reason: step.reason,
      ...(step.cancelledBy === undefined ? {} : { cancelledBy: step.cancelledBy }),
      by: whoView(step.who, step.via),
    })),
    provider: providerDisplayName(detail.providerKind),
    refunds: detail.refunds.map((refund) => ({
      amountMinor: refund.amountMinor,
      time: clock(refund.seenAt) ?? '',
      failed: refund.failed,
      held: refund.held,
      requestedBy: refund.requestedBy === null ? null : whoView(refund.requestedBy, null),
      sending:
        refund.origin !== 'provider' &&
        !refund.failed &&
        !refund.confirmed &&
        !refund.unknown &&
        refund.answer === null,
      waitsForAccess: refund.waitsForAccess,
      noReceipt: refund.noReceipt,
      ...recordView(refund, clock),
      storno:
        refund.storno === null
          ? null
          : {
              by: whoView(refund.storno.who, refund.storno.via),
              time: clock(refund.storno.at) ?? '',
            },
    })),
    dispute:
      detail.dispute === null
        ? null
        : { state: detail.dispute.state, due: holdOf(detail.dispute.dueAt, timezone) },
    evidence: detail.evidence === null ? null : evidenceTexts(detail.evidence),
  }
}
