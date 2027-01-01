// What the Tonight screen draws (#85, plan `docs/deliverables/2026-10-21-tonight-screen-1-plan.md`),
// made from core's `readTonight` by one pure function so the ordering of "Needs you", the tile of
// each table and the pause banners can be tested without a database. Plain data, safe to send to
// the browser: our ids and public fields only (rule 3), times as text in the venue's zone.
import {
  type CallWaiterKind,
  guestNight,
  outsideHours,
  type PauseCause,
  type PayFirstLevel,
  type PayingMissing,
  pauseCauseOf,
  phonesMaySend,
  type ServiceClock,
  tableNight,
} from '@restro/core'
import {
  holdsStaffRightsOnly,
  type PayingProblem,
  type PaymentSong,
  PREPAYMENT_WARN_BEFORE_MS,
  type Tonight,
} from '@restro/core/service'

import { providerDisplayName } from '@/connectors/notices'

import { type LookView, looksView } from '../paying-flag'
import { type WhoView, whoView } from './who'

/**
 * The rows of "Needs you", most costly to leave first (plan §4; paying plan 2026-10-29): a payment
 * question, a card not charged after the bill closed, a card payment's items that may not be back,
 * then part 1's sent order to check, approval, paused table and waiter call, and last a payment
 * stopped before closing (shown under "Later"). The to-dos come last of the rows that need a person now: a
 * receipt to bring (#200), the storno of a refund and an open card dispute (#222), a refund nobody
 * knows the end of (#1290), the bills the
 * night's end found still open (#332), a booking whose card hold ends in 48 hours (#583), the
 * money of a cancelled or deleted booking nobody answered for (#584), and a prepayment's receipt
 * the till owes (#585).
 */
export const ROW_RANK = {
  pay: 0,
  failed: 0.3,
  stuck: 0.6,
  check: 1,
  approval: 2,
  paused: 3,
  call: 4,
  receipt: 5,
  storno: 5,
  dispute: 5,
  refund_failed: 5,
  refund_unknown: 5,
  night_end: 5,
  prepay_receipt: 5,
  money_answer: 5,
  prepay_warn: 5,
  stopped: 6,
} as const

/** What a row of "Needs you" is. */
export type RowKind = keyof typeof ROW_RANK

/** One row of "Needs you". */
export interface ActionRow {
  readonly id: string
  readonly kind: RowKind
  readonly tableId: string
  readonly table: string
  /** The table is named by its number only: the screen words it "Table 7". */
  readonly numbered: boolean
  /** When it was raised (ISO), for "N min ago" and the order within a rank. */
  readonly at: string
  /** A sent order the POS never confirmed (D116): what a waiter needs at the till. */
  readonly check?: {
    readonly alertId: string
    readonly sentOrderId: string
    readonly reference: string
    readonly items: readonly {
      readonly name: string
      readonly options: readonly string[]
      readonly qty: number
    }[]
    readonly sentAt: string | null
    readonly billBeforeMinor: number | null
    /** When Restro found it on the bill by itself (#135), `HH:mm` in the venue's zone; staff still answer. */
    readonly landedAt: string | null
  }
  /** A payment's question or money alert (#115). */
  readonly money?: MoneyRow
  readonly waiterCallId?: string
  /** A captured payment's paper receipt to bring (#200). */
  readonly receipt?: {
    readonly paymentId: string
    /** The number the guest shows the waiter. */
    readonly paymentNumber: string
    /** The POS's receipt number, when the close gave one. */
    readonly receiptNumber: string | null
    /** What was charged, tip included. */
    readonly amountMinor: number
    /**
     * The table whose waiter brings the receipt: where the paying phone is (D151). When it is not
     * this row's table, the payment covered this table too (#545): the row tells this table's
     * waiter it is paid and where the receipt goes, and has no button.
     */
    readonly payer: { readonly tableId: string; readonly table: string; readonly numbered: boolean }
    /** On the paying table's row: the other tables the one payment covered, by name. */
    readonly alsoPaid: readonly { readonly table: string; readonly numbered: boolean }[]
  }
  /** A refund the venue made in its provider's dashboard that waits for a storno (#222). */
  readonly storno?: {
    readonly refundId: string
    readonly paymentId: string
    readonly paymentNumber: string
    /** The party whose booking's prepayment was refunded (#584); null for a table's payment. */
    readonly booking: string | null
    /** The refund's amount, without the tip for a reader who sees none. */
    readonly amountMinor: number
    /** The refund's true amount: the manager's PIN sheet alone shows it. */
    readonly chargeMinor: number
    /** The payment's service day, `YYYY-MM-DD`. */
    readonly serviceDate: string
    /**
     * Nobody knows whether a receipt was printed for the payment (#1290, D214): a storno only if one
     * was, and staff may answer that none was.
     */
    readonly receiptUnknown: boolean
    /** What the storno at the till asks for; null where the POS gave none. */
    readonly receiptNumber: string | null
    /** The receipt's day and time in the venue's zone, `YYYY-MM-DD HH:mm`. */
    readonly receiptTime: string | null
    readonly fiscalMemoryNumber: string | null
    /**
     * A group payment's line (#1068): each card by its place, what it gets back, and whether its
     * refund did not go through or nobody knows if it did (#1290). Absent or empty for a payment
     * with one card.
     */
    readonly cards?: readonly {
      readonly card: number
      readonly amountMinor: number
      readonly failed: boolean
      readonly unknown: boolean
    }[]
  }
  /**
   * A refund nobody knows the end of (#1290, D214): Restro lost access to the payment account before
   * it could look. A person looks there and records what they saw; nothing sends it again.
   */
  readonly refundUnknown?: {
    readonly refundId: string
    readonly paymentId: string
    readonly paymentNumber: string
    /** As `storno.booking`: the party of a booking's prepayment, else null. */
    readonly booking: string | null
    readonly amountMinor: number
    /** The refund's true amount: the manager's PIN sheet alone shows it. */
    readonly chargeMinor: number
    readonly serviceDate: string
    /** The provider the card was charged at, for `{provider}`; null where it has no name. */
    readonly provider: string | null
  }
  /** A card dispute still open (#222). */
  readonly dispute?: {
    readonly paymentId: string
    readonly paymentNumber: string
    /** As `storno.booking`: the party of a booking's prepayment, else null (#656). */
    readonly booking: string | null
    /** The song request whose payment is disputed (#796); null or absent for any other payment. */
    readonly song?: PaymentSong | null
    readonly amountMinor: number | null
    readonly serviceDate: string
    /** The provider's answer-by date, in the venue's zone; null where it gave none. */
    readonly due: { readonly date: string; readonly time: string } | null
  }
  /**
   * A refund that did not go through and still asks for a person: after its storno was made, the
   * accountant (#222); one a person recorded as not made (#1290), the guest's money.
   */
  readonly refundFailed?: {
    readonly refundId: string
    readonly paymentId: string
    readonly paymentNumber: string
    readonly amountMinor: number
    /**
     * A card's whole refund after a group payment ended before its close, its tries run out (D202,
     * #1068): no storno was made, so the row does not say one was.
     */
    readonly wholeCard: boolean
    /** Whether its storno was made: only then does the row send to the accountant (#1290). */
    readonly stornoMade: boolean
    /** As `storno.booking`: the party of a booking's prepayment, else null (#584). */
    readonly booking: string | null
    readonly serviceDate: string
    /** As `refundUnknown.provider`. */
    readonly provider: string | null
    /** The person who recorded that it wasn't refunded (#1290), `HH:mm`; null for the provider's word. */
    readonly recorded: { readonly by: WhoView; readonly time: string } | null
  }
  /** A waiter call's requests (#180), in the venue's list order. */
  readonly callKinds?: readonly CallWaiterKind[]
  /** The bills still open when the night ended, and when (`HH:mm`, #332): staff close them at the POS. */
  readonly nightEnd?: { readonly openBills: number; readonly at: string }
  /**
   * A booking's prepayment whose receipt the POS did not issue (#585, D175): the till issues it and
   * staff type its number back. `name` is the guest's, null for a role that does not work tonight's
   * reservations or a guest nobody named; `due` is when the money was taken, `HH:mm`, with its day
   * (`YYYY-MM-DD HH:mm`) where that was not today.
   */
  readonly prepayReceipt?: {
    readonly paymentId: string
    readonly name: string | null
    readonly amountMinor: number
    readonly currency: string
    readonly due: string
    /**
     * The POS may already hold the sale (it was asked, and its answer was lost or carried no
     * number): staff find it there and type its number, and never ring it up again.
     */
    readonly saleMaybeMade: boolean
  }
  /**
   * A cancelled or deleted booking with money nobody answered for (#584): the row opens "Record
   * money…", answer only. It has no table: it names the booking.
   */
  readonly moneyAnswer?: {
    readonly reservationId: string
    /** The party as the night lists it; null where it has no name. */
    readonly party: string | null
    /** What is still with the club, minor units. */
    readonly amountMinor: number
    readonly currency: string
    readonly method: 'cash' | 'card' | 'bank_transfer' | 'online'
    readonly deleted: boolean
    /** The booking's service day, `YYYY-MM-DD`. */
    readonly serviceDate: string
  }
  /**
   * A booking whose card hold ends within 48 hours with no answer yet (#583): who, the night it is
   * for (YYYY-MM-DD), so the row opens that night's reservations, and when the hold ends, as a day
   * and a time in the venue's zone (the provider's own deadline). It names no table.
   */
  readonly prepayWarn?: {
    readonly reservationId: string
    readonly name: string | null
    readonly serviceDate: string
    readonly endsAt: { readonly date: string; readonly time: string } | null
  }
  /** A table paused by the cap: the refused sent order's total and the cap, minor units (S10). */
  readonly cap?: { readonly totalMinor: number; readonly capMinor: number }
}

/** What a money row asks: a payment question, or one of the alerts that only need acknowledging. */
export type MoneyVariant =
  | 'question'
  | 'stuck'
  | 'stopped'
  | 'empty_bill'
  | 'capture_failed'
  | 'hold_expired'
  | 'release_refused'

/** The facts of a money row (`ActionRow.money`), from its alert; plain data, our ids only. */
export interface MoneyRow {
  readonly variant: MoneyVariant
  readonly alertId: string
  readonly paymentId: string
  /** Which question a `question` variant asks (a pay-first sent order asks about the till). */
  readonly question: 'close' | 'till' | 'lines_not_back' | 'paid' | null
  /** The amount the row shows: without the tip for staff (decision log 3.4). */
  readonly amountMinor: number | null
  /**
   * What the guest's card will really bear, tip included: only for who may confirm the answer (a
   * manager's PIN on the shared tablet), for the confirmation alone (Martin 10-29). Null: use
   * `amountMinor`.
   */
  readonly chargeMinor: number | null
  /** A pay-first sent order's order reference. */
  readonly reference: string | null
  /** Until when the card's hold lasts, in the venue's zone; null when not known. */
  readonly holdUntil: { readonly date: string; readonly time: string } | null
  /** The hold's end as a timestamp, to put the soonest first. */
  readonly holdAt: number | null
  /** The service day it was raised on, when that is not tonight. */
  readonly earlier: string | null
  /** A refused release of a card that was charged after all. */
  readonly charged: boolean
  /**
   * A payment nobody knows the end of (D213): its items left on a payment table, or its bill closed
   * (#1290). Its own words, which never say "not charged".
   */
  readonly outcomeUnknown?: true
  /** An empty bill staff close (#1465): the one a stopped payment left on its payment table. */
  readonly stoppedPayment?: true
  /** The payment's own provider, where its row names one: the venue may have moved on since. */
  readonly provider?: string
  /** A capture that failed before the close (D202): its bill is still open on the POS (#1290). */
  readonly billOpen?: true
  /** The bill in question is on the guests' own table, not on a payment table (D221). */
  readonly ownTable?: true
  /** Answered "Paid twice" (D221): nothing is asked, only the card's full refund is left. */
  readonly paidTwice?: true
  /** What the table still owes of a group payment only some of whose cards were charged (#1290). */
  readonly toCollectMinor?: number
  /**
   * The booking a prepayment's alert is about (#657): it has no table, so the row names the party
   * (null where it has no name or the reader may not see it) and opens the booking's night.
   */
  readonly booking?: {
    readonly reservationId: string
    readonly name: string | null
    readonly serviceDate: string
  }
}

/**
 * The words a table's tile can show, in the order they win (plan §5; `payment` is red, #115).
 * `sharing` is a group payment gathering at the table: a calm money state that every other word
 * wins over, so it never hides a call, an approval or a pause (#987 item 4).
 */
export type TileState =
  | 'closed'
  | 'open'
  | 'sharing'
  | 'paused'
  | 'check'
  | 'approval'
  | 'call'
  | 'payment'

/** A share gathering at a table: what its sheet reads, and what "Cancel sharing" names. */
export interface TileShare {
  /** The share's payment: `share.cancel` names it. */
  readonly paymentId: string
  /** The amount shared, and what the guests' cards hold of it (tips aside), in minor units. */
  readonly sharedMinor: number
  readonly heldMinor: number
  /**
   * Whole minutes left of the guests' time, rounded up, at the moment of the read: 1 or more while any
   * time is left, 0 once the deadline has passed and the worker has not let the holds go yet (the
   * sheet reads "time's up", never "1 min"; #987 item 7); null while no card is held, since the
   * time starts with the first hold (D160 2.7).
   */
  readonly minutesLeft: number | null
}

/** One table's tile. */
export interface TableTile {
  readonly id: string
  readonly label: string
  readonly numbered: boolean
  readonly state: TileState
  /**
   * A share of the bill still gathering its holds (D160 §3, 2.16; #545): what is held of how much
   * and the time left, never who. Set on every table the share covers. Absent for none.
   */
  readonly share?: TileShare
  /**
   * What a person has to look at in this table's card payments (#1290): what is true of each, never
   * an amount, a name or a reason. Absent for none.
   */
  readonly looks?: readonly LookView[]
  /** The table, or its hall, is hidden: it is in neither count and "Open all" leaves it closed. */
  readonly hidden: boolean
  /** When its sitting opened, as `HH:mm` in the venue's zone; null while closed. */
  readonly since: string | null
  /** Sent orders of its open sitting. */
  readonly sentOrders: number
  readonly sittingId: string | null
  /**
   * Open, and the hour lets its phones order: the venue's hours do, or staff opened it outside them
   * (`tableNight`, the answer Send gives too, #1338). A pause is not counted in.
   */
  readonly canOrder: boolean
  /**
   * The pay rule of the open sitting, where it is worth a line (#334): pay first, whichever level
   * set it, or a rule the party itself carries. The ordinary case — everything on the bill, on the
   * club's own rule — says nothing, because a line that is true of nearly every table is noise on
   * a busy floor (D123 rule 2). Null is no line.
   */
  readonly payRule: { readonly payFirst: boolean; readonly level: PayFirstLevel } | null
  /**
   * The parties seated at the table now (walk P20, #419): the name and the number of guests, as the
   * booking book has them and nothing more. Empty where nobody is seated, and empty for a role that
   * does not work tonight's reservations, which sees the table and no name. A walk-in nobody named
   * has `name: null`.
   */
  readonly parties: readonly {
    /** Our `rv_` id: a key for the list, never a name or a number. */
    readonly id: string
    readonly name: string | null
    readonly size: number | null
    /**
     * The party's prepaid credit (D180, #585): money taken online or recorded by hand that the club
     * still holds; the waiter deducts it in the POS. Null for none.
     */
    readonly prepaid?: { readonly amountMinor: number; readonly currency: string } | null
  }[]
  /**
   * Prepaid bookings holding this open table that nobody marked Arrived (D180): the sheet asks for
   * Arrived, because the app reserves a party's prepayment only once it is seated. Empty for none,
   * and for a role that does not work tonight's reservations.
   */
  readonly prepaidNotArrived?: readonly {
    readonly id: string
    readonly name: string | null
    readonly amountMinor: number
    readonly currency: string
  }[]
}

/**
 * The pay rule of an open sitting as its tile carries it: the line is kept only where it says
 * something a waiter has to act on — pay first (whichever level set it), or a rule the party at the
 * table carries. Everything else is the house's ordinary "everything on the bill" and draws nothing.
 */
function payRuleLine(
  rule: { readonly payFirst: boolean; readonly level: PayFirstLevel } | null,
): { readonly payFirst: boolean; readonly level: PayFirstLevel } | null {
  if (rule === null) return null
  return rule.payFirst || rule.level === 'reservation' ? rule : null
}

/** The tables of one bar (or of no bar). */
export interface BarGroup {
  readonly barId: string | null
  readonly name: string | null
  readonly paused: boolean
  readonly tables: readonly TableTile[]
}

/** One banner of the page's state (plan §3, §12 B). */
export interface PauseBanner {
  readonly id: string
  /** Restro's own pause has no button; a staff pause can be resumed. */
  readonly kind: 'restro' | 'staff'
  /** The bar a staff pause covers; null for every bar. */
  readonly barId: string | null
  readonly barName: string | null
  readonly who: string | null
  /** Restro's team paused it (D211): the banner names the team, never Restro itself. */
  readonly restroTeam: boolean
  readonly at: string
  /**
   * Why Restro paused (#921): the cause with words of its own, or null for a cause with none
   * (the banner says "a problem", never the code). Always null on a staff pause.
   */
  readonly cause: PauseCause | null
}

/** What the signed-in actor may do here: the screen draws no control the server would refuse. */
export interface Can {
  readonly openClose: boolean
  readonly resume: boolean
  readonly pause: boolean
  readonly lift: boolean
  readonly answer: boolean
  /** `sold_out`: marks an item sold out for the night, or puts it back on sale (D147, #437). */
  readonly soldOut: boolean
  /** `money.follow_up`: answers the payment questions and the owners' money alerts (#115). */
  readonly followUp: boolean
  /** `reservations.end_night`: ends the night before its closing hour (#332). */
  readonly endNight: boolean
}

/** Phone ordering tonight where it is not running: when it starts, or that it does not (S4). */
export type PhoneOrders =
  | { readonly state: 'later'; readonly at: string }
  | { readonly state: 'none' }
  | null

/** Everything the Tonight screen draws. */
export interface TonightView {
  readonly venueId: string
  /** The POS' name for `{source}`. */
  readonly source: string
  /** The venue's currency, for the amounts a row shows. */
  readonly currency: string
  /** The payment provider's name for `{provider}`, or null when it is not known. */
  readonly provider: string | null
  readonly device: boolean
  /**
   * Whether a write must name a person before it runs: true on a shared device nobody is on, false
   * on a person's own session and on a shared device whose person is still on it (their PIN started
   * their own short session, D141 12.11, #324). `device` stays true there: the controls a shared
   * device shows and the tips it hides do not change because somebody typed a PIN.
   */
  readonly asks: boolean
  /** Restro's admin team, on their own session: a Restro pause has their button (D120). */
  readonly operator: boolean
  /**
   * A staff-only account on a browser that is not shared yet, holding the `night.view` the command
   * asks for: "Make this the bar tablet" is offered (RR-O35). The command checks it all again.
   */
  readonly barTablet: boolean
  readonly can: Can
  /**
   * Tonight's end, once it has run (#332): when (`HH:mm` in the venue's zone) and whether an admin
   * ended it early. Null while the night is going on.
   */
  readonly nightEnd: { readonly at: string; readonly early: boolean } | null
  /**
   * Phone ordering tonight by the venue's service hours (S4): `later` with the hour it starts
   * (`HH:mm`) while that is still to come, `none` when phones cannot order (a closed night, after
   * last orders, no opening hours set, or an opening with no hour); null while it runs.
   */
  readonly phoneOrders: PhoneOrders
  /**
   * While `phoneOrders` is set: how many open tables can order all the same, because staff opened
   * them outside opening hours (#1338). A paused table, or one whose bar is paused, is not counted.
   */
  readonly canOrderCount: number
  /**
   * The venue is outside its opening hours now: a table opened now is asked about first, and may be
   * opened even once the night has ended (#1338).
   */
  readonly outsideHours: boolean
  readonly banners: readonly PauseBanner[]
  /**
   * Why card payments in the app are stopped, for every role; null while they flow and while
   * Restro's own connection pause shows (a venue pause already stops paying, D120).
   */
  readonly paying: {
    readonly state: PayingProblem | 'setup'
    /** The person holds `settings.connect_payments`: "Reconnect" is offered. */
    readonly canReconnect: boolean
    /** For `setup`: the first Paying setup check still open (RR-O1); absent otherwise. */
    readonly missing?: PayingMissing
  } | null
  readonly rows: readonly ActionRow[]
  /** Items the POS says ran out, in the order they ran out; empty for none (plan §12 A). */
  readonly outOfStock: readonly string[]
  readonly groups: readonly BarGroup[]
  /** The payment tables (D122 §8), in neither count below and drawn in a group of their own. */
  readonly paymentTables: readonly TableTile[]
  readonly openCount: number
  readonly tableCount: number
  /** The bars a new pause can name (those not already paused), by name. */
  readonly pausableBars: readonly { readonly id: string; readonly name: string }[]
  /** Whether a pause of every bar can be started (none is active). */
  readonly canPauseAll: boolean
  /** The server's clock when this was made (ISO). */
  readonly now: string
  /** The venue's time zone, for the times the screen words itself (the offline line). */
  readonly timezone: string
}

const ORDER_UNCONFIRMED = 'order_unconfirmed'
const OUT_OF_STOCK = 'item_out_of_stock'
const STAFF_CAUSE = 'staff'
const GUARD_CAUSE = 'guard_tripped'
const UNCONFIRMED_CAUSE = 'order_unconfirmed'

const MONEY_ROW_KIND = {
  question: 'pay',
  capture_failed: 'failed',
  hold_expired: 'failed',
  release_refused: 'failed',
  stuck: 'stuck',
  stopped: 'stopped',
  empty_bill: 'stuck',
} as const satisfies Record<MoneyVariant, keyof typeof ROW_RANK>

/** The money row each payment alert kind is; undefined for any other alert. */
export const MONEY_VARIANT: Readonly<Record<string, MoneyVariant>> = {
  payment_unconfirmed: 'question',
  payment_lines_not_back: 'question',
  payment_stranded: 'stuck',
  payment_check_failed: 'stopped',
  bill_to_close: 'empty_bill',
  payment_capture_failed: 'capture_failed',
  payment_hold_expired: 'hold_expired',
  payment_release_refused: 'release_refused',
}

/** Until when a card's hold lasts, as a day and a time in the venue's zone; null when unknown. */
export function holdOf(
  before: Date | null,
  timezone: string,
): { readonly date: string; readonly time: string } | null {
  if (before === null || Number.isNaN(before.getTime())) return null
  return {
    date: new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(before),
    time: new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: timezone,
    }).format(before),
  }
}

/** `YYYY-MM-DD HH:mm` of an instant in the venue's zone: the receipt's day and time. */
function receiptStamp(at: Date, timezone: string): string | null {
  const stamp = holdOf(at, timezone)
  return stamp === null ? null : `${stamp.date} ${stamp.time}`
}

/** The row of a payment alert, or null for any other alert. */
function moneyRowOf(
  alert: Tonight['alerts'][number],
  timezone: string,
  tonight: string,
): MoneyRow | null {
  const variant = MONEY_VARIANT[alert.kind]
  if (variant === undefined) return null
  const { details } = alert
  const before = typeof details.captureBefore === 'string' ? new Date(details.captureBefore) : null
  const hold = holdOf(before, timezone)
  const amount = details.amountMinor
  // Only its own words name a provider; an alert from before the kind was kept names none.
  const provider =
    variant === 'capture_failed' && details.outcome === 'unknown'
      ? providerDisplayName(text(details.providerKind) || null)
      : null
  return {
    variant,
    alertId: alert.id,
    paymentId: alert.subjectId,
    question:
      variant !== 'question' || details.paidTwice === true
        ? null
        : alert.kind === 'payment_lines_not_back'
          ? 'lines_not_back'
          : details.question === 'till'
            ? 'till'
            : // Paid by card before the close, the close not confirmed (D202).
              details.question === 'paid'
              ? 'paid'
              : 'close',
    amountMinor: typeof amount === 'number' ? amount : null,
    chargeMinor: typeof details.chargeMinor === 'number' ? details.chargeMinor : null,
    reference: text(details.reference) || null,
    holdUntil: variant === 'question' ? hold : null,
    holdAt: variant === 'question' && before !== null ? before.getTime() : null,
    earlier: alert.serviceDate === tonight ? null : alert.serviceDate,
    charged: details.code === 'already_captured',
    ...((variant === 'stuck' || variant === 'capture_failed') && details.outcome === 'unknown'
      ? { outcomeUnknown: true }
      : {}),
    ...(variant === 'empty_bill' && details.stopped === true ? { stoppedPayment: true } : {}),
    ...(provider === null ? {} : { provider }),
    ...(variant === 'capture_failed' && details.billClosed === false ? { billOpen: true } : {}),
    ...(variant === 'question' && details.ownTable === true ? { ownTable: true } : {}),
    ...(variant === 'question' && details.paidTwice === true ? { paidTwice: true } : {}),
    ...(details.question === 'paid' && typeof details.toCollectMinor === 'number'
      ? { toCollectMinor: details.toCollectMinor }
      : {}),
    ...(alert.booking === undefined
      ? {}
      : {
          booking: {
            reservationId: alert.booking.reservationId,
            name: alert.booking.name,
            serviceDate: alert.booking.serviceDate,
          },
        }),
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function items(value: unknown): NonNullable<ActionRow['check']>['items'] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return []
    const item = entry as Record<string, unknown>
    return [
      {
        name: text(item.name),
        options: Array.isArray(item.options) ? item.options.map(text).filter((o) => o !== '') : [],
        qty: typeof item.qty === 'number' ? item.qty : 1,
      },
    ]
  })
}

/** Phone ordering tonight as a guest's phone is told it, where it is not running (S4). */
function phoneOrdersOf(clock: ServiceClock, now: Date): PhoneOrders {
  const night = guestNight({ serviceHours: clock.hours }, clock.timeZone, clock.dayEndsAt, now)
  if (phonesMaySend(night)) return null
  return night.state === 'opens_later' && night.at !== null
    ? { state: 'later', at: night.at }
    : { state: 'none' }
}

/** Builds what the screen draws from core's reading of Tonight. */
export function buildTonightView(input: {
  readonly tonight: Tonight
  readonly venueId: string
  readonly timezone: string
  readonly source: string
  readonly currency: string
  readonly provider?: string | null
  readonly operator?: boolean
  /** A person's own short session is on this shared device: no write asks for a PIN (#324). */
  readonly remembered?: boolean
  /** The venue's hours, its zone and when its service day ends. */
  readonly clock: ServiceClock
  readonly now: Date
}): TonightView {
  const { tonight, timezone } = input
  // The venue's own time, `HH:mm`, whatever the server's zone is (the CLAUDE.md time rule).
  const hours = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  })
  const clock = (value: Date | string | null) =>
    value === null ? null : hours.format(new Date(value))
  const held = new Set<string>(tonight.permissions)
  const can: Can = {
    openClose: held.has('tables.open_close'),
    resume: held.has('tables.resume'),
    pause: held.has('ordering.pause'),
    lift: held.has('ordering.lift'),
    answer: held.has('alerts.answer'),
    soldOut: held.has('sold_out'),
    followUp: held.has('money.follow_up'),
    endNight: held.has('reservations.end_night'),
  }
  const labelOf = new Map(tonight.tables.map((table) => [table.id, table.label]))
  const numberedOf = new Set(
    tonight.tables.filter((table) => table.numbered).map((table) => table.id),
  )
  const barName = new Map(tonight.bars.map((bar) => [bar.id, bar.name]))

  // Pauses: Restro's connection pause decides alone; else every staff pause, a bar's hidden by an
  // all-bars one (plan §12 B).
  const restro = tonight.pauses.filter(
    (pause) => pause.restroStarted && (pause.scope === 'connection' || pause.scope === 'venue'),
  )
  const staff = tonight.pauses.filter(
    (pause) =>
      !pause.restroStarted &&
      pause.cause === STAFF_CAUSE &&
      (pause.scope === 'venue' || pause.scope === 'bar'),
  )
  const allBars = staff.some((pause) => pause.scope === 'venue')
  const banners: PauseBanner[] =
    restro.length > 0
      ? [
          {
            id: restro[0]?.id ?? 'restro',
            kind: 'restro',
            barId: null,
            barName: null,
            who: null,
            restroTeam: false,
            at: clock(restro[0]?.startedAt ?? null) ?? '',
            cause: pauseCauseOf(restro[0]?.cause),
          },
        ]
      : staff
          .filter((pause) => !allBars || pause.scope === 'venue')
          .map((pause) => ({
            id: pause.id,
            kind: 'staff' as const,
            barId: pause.scope === 'bar' ? pause.targetId : null,
            barName: pause.scope === 'bar' ? (barName.get(pause.targetId) ?? '') : null,
            who: pause.startedBy,
            restroTeam: pause.startedByRestroTeam,
            at: clock(pause.startedAt) ?? '',
            cause: null,
          }))
  const pausedBars = new Set(
    staff.filter((pause) => pause.scope === 'bar').map((pause) => pause.targetId),
  )

  // Table pauses: an Unconfirmed one is a sent order to check; a tripped guard is a paused table.
  const tablePause = new Map<string, (typeof tonight.pauses)[number]>()
  for (const pause of tonight.pauses) {
    if (pause.scope === 'table' && !tablePause.has(pause.targetId)) {
      tablePause.set(pause.targetId, pause)
    }
  }

  const rows: ActionRow[] = []
  const stateOf = new Map<string, TileState>()
  const raise = (tableId: string, state: TileState) => {
    const rank = (s: TileState) =>
      ['open', 'sharing', 'call', 'paused', 'approval', 'check', 'payment'].indexOf(s)
    const current = stateOf.get(tableId)
    if (current === undefined || rank(state) > rank(current)) stateOf.set(tableId, state)
  }

  const landedOf = new Map(tonight.landedLate.map((entry) => [entry.sentOrderId, entry.at]))
  const out: { readonly at: Date; readonly name: string }[] = []
  for (const alert of tonight.alerts) {
    if (alert.kind === OUT_OF_STOCK) {
      const name = text(alert.details.name)
      if (name !== '') out.push({ at: alert.raisedAt, name })
      continue
    }
    const money = moneyRowOf(alert, input.timezone, tonight.serviceDate)
    if (money !== null) {
      const moneyTable = text(alert.details.tableId)
      rows.push({
        id: alert.id,
        kind: MONEY_ROW_KIND[money.variant],
        tableId: moneyTable,
        table: labelOf.get(moneyTable) ?? '',
        numbered: numberedOf.has(moneyTable),
        at: alert.raisedAt.toISOString(),
        money,
      })
      // Only a question that waits for an answer turns the table's tile red.
      if (money.variant === 'question') raise(moneyTable, 'payment')
      continue
    }
    if (alert.kind !== ORDER_UNCONFIRMED) continue
    const tableId = text(alert.details.tableId)
    const billBefore = alert.details.billBeforeMinor
    rows.push({
      id: alert.id,
      kind: 'check',
      tableId,
      table: labelOf.get(tableId) ?? '',
      numbered: numberedOf.has(tableId),
      at: alert.raisedAt.toISOString(),
      check: {
        alertId: alert.id,
        sentOrderId: text(alert.details.sentOrderId),
        reference: text(alert.details.reference),
        items: items(alert.details.items),
        sentAt: clock(text(alert.details.sentAt) || null),
        billBeforeMinor: typeof billBefore === 'number' ? billBefore : null,
        landedAt: clock(landedOf.get(text(alert.details.sentOrderId)) ?? null),
      },
    })
    raise(tableId, 'check')
  }
  for (const [tableId, pause] of tablePause) {
    if (pause.cause === UNCONFIRMED_CAUSE) raise(tableId, 'check')
    else if (pause.cause === GUARD_CAUSE) {
      raise(tableId, 'paused')
      rows.push({
        id: pause.id,
        kind: 'paused',
        tableId,
        table: labelOf.get(tableId) ?? '',
        numbered: numberedOf.has(tableId),
        at: pause.startedAt.toISOString(),
        ...(pause.cap === undefined ? {} : { cap: pause.cap }),
      })
    } else raise(tableId, 'paused')
  }
  for (const order of tonight.sentOrders) {
    if (order.state !== 'awaiting_approval') continue
    rows.push({
      id: order.id,
      kind: 'approval',
      tableId: order.tableId,
      table: labelOf.get(order.tableId) ?? '',
      numbered: numberedOf.has(order.tableId),
      at: order.createdAt.toISOString(),
    })
    raise(order.tableId, 'approval')
  }
  for (const call of tonight.waiterCalls ?? []) {
    rows.push({
      // A later request changes the id, so the row is announced again with its new kind.
      id: `${call.id}@${call.kinds.join(',')}`,
      kind: 'call',
      tableId: call.tableId,
      table: labelOf.get(call.tableId) ?? '',
      numbered: numberedOf.has(call.tableId),
      at: call.calledAt.toISOString(),
      waiterCallId: call.id,
      callKinds: call.kinds,
    })
    raise(call.tableId, 'call')
  }
  // A payment covering several tables leaves one row for each of them (#545, Martin 11-25).
  const receiptTables = new Map<string, { tableId: string; label: string }[]>()
  for (const receipt of tonight.receipts ?? []) {
    const own = { tableId: receipt.tableId, label: labelOf.get(receipt.tableId) ?? '' }
    receiptTables.set(receipt.paymentId, [...(receiptTables.get(receipt.paymentId) ?? []), own])
  }
  for (const receipt of tonight.receipts ?? []) {
    const payerTable = receipt.payer.tableId
    rows.push({
      id: `receipt:${receipt.paymentId}${receipt.tableId === payerTable ? '' : `:${receipt.tableId}`}`,
      kind: 'receipt',
      tableId: receipt.tableId,
      table: labelOf.get(receipt.tableId) ?? '',
      numbered: numberedOf.has(receipt.tableId),
      at: receipt.raisedAt.toISOString(),
      receipt: {
        paymentId: receipt.paymentId,
        paymentNumber: receipt.paymentNumber,
        receiptNumber: receipt.receiptNumber,
        amountMinor: receipt.amountMinor,
        payer: {
          tableId: payerTable,
          table: labelOf.get(payerTable) ?? '',
          numbered: numberedOf.has(payerTable),
        },
        alsoPaid:
          receipt.tableId !== payerTable
            ? []
            : (receiptTables.get(receipt.paymentId) ?? [])
                .filter((other) => other.tableId !== payerTable)
                .map((other) => ({
                  table: other.label,
                  numbered: numberedOf.has(other.tableId),
                })),
      },
    })
  }
  // A share gathering its holds: the table's tile shows the calm money state, its sheet the line
  // (#545). Sharing is routine, not a question for staff: it is never the red "Payment", and any
  // other word on the tile wins over it (#987 item 4). The time left counts from the first hold;
  // with none held yet there is none to say.
  const shareOf = new Map<string, TileShare>()
  for (const share of tonight.shares ?? []) {
    const minutesLeft =
      share.endsAt === null
        ? null
        : Math.max(0, Math.ceil((share.endsAt.getTime() - input.now.getTime()) / 60_000))
    const tileShare: TileShare = {
      paymentId: share.paymentId,
      sharedMinor: share.sharedMinor,
      heldMinor: share.heldMinor,
      minutesLeft,
    }
    for (const tableId of share.tableIds) {
      shareOf.set(tableId, tileShare)
      raise(tableId, 'sharing')
    }
  }
  // The storno and dispute to-dos (#222): present only for those who may see them.
  for (const refund of tonight.refunds?.storno ?? []) {
    const stamp = refund.receiptAt === null ? null : receiptStamp(refund.receiptAt, timezone)
    rows.push({
      id: `storno:${refund.refundId}`,
      kind: 'storno',
      // A booking's prepayment has no table (#584): the row names the booking instead.
      tableId: refund.tableId ?? '',
      table: refund.name ?? refund.number ?? '',
      numbered: refund.name === null && refund.number !== null,
      at: refund.seenAt.toISOString(),
      storno: {
        refundId: refund.refundId,
        paymentId: refund.paymentId,
        paymentNumber: refund.paymentNumber,
        booking: refund.booking?.partyLabel ?? null,
        amountMinor: refund.amountMinor,
        chargeMinor: refund.chargeMinor,
        serviceDate: refund.serviceDate,
        receiptUnknown: refund.receiptUnknown,
        receiptNumber: refund.receiptNumber,
        receiptTime: stamp,
        fiscalMemoryNumber: refund.fiscalMemoryNumber,
        ...(refund.cards.length > 0 ? { cards: refund.cards } : {}),
      },
    })
  }
  for (const refund of tonight.refunds?.unknown ?? []) {
    rows.push({
      id: `refund_unknown:${refund.refundId}`,
      kind: 'refund_unknown',
      tableId: refund.tableId ?? '',
      table: refund.name ?? refund.number ?? '',
      numbered: refund.name === null && refund.number !== null,
      at: refund.seenAt.toISOString(),
      refundUnknown: {
        refundId: refund.refundId,
        paymentId: refund.paymentId,
        paymentNumber: refund.paymentNumber,
        booking: refund.booking?.partyLabel ?? null,
        amountMinor: refund.amountMinor,
        chargeMinor: refund.chargeMinor,
        serviceDate: refund.serviceDate,
        provider: providerDisplayName(refund.providerKind),
      },
    })
  }
  for (const refund of tonight.refunds?.failed ?? []) {
    rows.push({
      id: `refund_failed:${refund.refundId}`,
      kind: 'refund_failed',
      tableId: refund.tableId ?? '',
      table: refund.name ?? refund.number ?? '',
      numbered: refund.name === null && refund.number !== null,
      at: refund.failedAt.toISOString(),
      refundFailed: {
        refundId: refund.refundId,
        paymentId: refund.paymentId,
        paymentNumber: refund.paymentNumber,
        amountMinor: refund.amountMinor,
        wholeCard: refund.wholeCard,
        stornoMade: refund.stornoMade,
        booking: refund.booking?.partyLabel ?? null,
        serviceDate: refund.serviceDate,
        provider: providerDisplayName(refund.providerKind),
        recorded:
          refund.recorded === null
            ? null
            : {
                by: whoView(refund.recorded.who, null),
                time: clock(refund.recorded.at) ?? '',
              },
      },
    })
  }
  for (const dispute of tonight.refunds?.disputes ?? []) {
    rows.push({
      id: `dispute:${dispute.paymentId}`,
      kind: 'dispute',
      // A booking's prepayment has no table (#656): the row names the booking instead.
      tableId: dispute.tableId ?? '',
      table: dispute.name ?? dispute.number ?? '',
      numbered: dispute.name === null && dispute.number !== null,
      at: (dispute.openedAt ?? input.now).toISOString(),
      dispute: {
        paymentId: dispute.paymentId,
        paymentNumber: dispute.paymentNumber,
        booking: dispute.booking?.partyLabel ?? null,
        song: dispute.song,
        amountMinor: dispute.amountMinor,
        serviceDate: dispute.serviceDate,
        due: holdOf(dispute.dueAt, timezone),
      },
    })
  }
  // Money on a cancelled or deleted booking nobody answered for (#584): one row each, read from the
  // booking itself, present only for those who may record a booking's money.
  for (const one of tonight.moneyToAnswer ?? []) {
    rows.push({
      id: `money_answer:${one.reservationId}`,
      kind: 'money_answer',
      tableId: '',
      table: '',
      numbered: false,
      at: one.at.toISOString(),
      moneyAnswer: {
        reservationId: one.reservationId,
        party: one.partyLabel,
        amountMinor: one.amountMinor,
        currency: one.currency,
        method: one.method,
        deleted: one.deleted,
        serviceDate: one.serviceDate,
      },
    })
  }
  // The closing hour's warning (#332): the bills the night's end found still open, one row, the
  // to-do pattern. It names no table: the codes are closed, the bills are the POS's to close.
  const ended = tonight.nightEnd ?? null
  if (ended !== null && (ended.openBills ?? 0) > 0) {
    rows.push({
      id: `night_end:${tonight.serviceDate}`,
      kind: 'night_end',
      tableId: '',
      table: '',
      numbered: false,
      at: ended.at.toISOString(),
      nightEnd: { openBills: ended.openBills ?? 0, at: clock(ended.at) ?? '' },
    })
  }
  // A prepayment's receipt the POS did not issue (#585): one to-do each, raised at capture, the
  // same on every venue. It names no table: the guest may not be seated yet.
  const today = holdOf(input.now, timezone)?.date
  for (const todo of tonight.prepaymentReceipts ?? []) {
    const due = holdOf(todo.dueAt, timezone)
    rows.push({
      id: `prepay_receipt:${todo.paymentId}`,
      kind: 'prepay_receipt',
      tableId: '',
      table: '',
      numbered: false,
      at: todo.raisedAt.toISOString(),
      prepayReceipt: {
        paymentId: todo.paymentId,
        name: todo.guestName ?? todo.partyLabel,
        amountMinor: todo.amountMinor,
        currency: todo.currency,
        due: due === null ? '' : due.date === today ? due.time : `${due.date} ${due.time}`,
        saleMaybeMade: todo.saleMaybeMade,
      },
    })
  }
  // The card holds that end within 48 hours (#583): one row per booking, the to-do pattern, until the
  // club answers it (the warning is raised once; the row goes with the answer or the hold).
  for (const warning of tonight.prepaymentWarnings ?? []) {
    rows.push({
      id: 'prepay_warn:' + warning.reservationId,
      kind: 'prepay_warn',
      tableId: '',
      table: '',
      numbered: false,
      // Raised when the hold's last 48 hours began: "N min ago" counts from there.
      at: new Date(warning.captureBefore.getTime() - PREPAYMENT_WARN_BEFORE_MS).toISOString(),
      prepayWarn: {
        reservationId: warning.reservationId,
        name: warning.name,
        serviceDate: warning.serviceDate,
        endsAt: holdOf(warning.captureBefore, timezone),
      },
    })
  }
  rows.sort(
    (a, b) =>
      ROW_RANK[a.kind] - ROW_RANK[b.kind] ||
      // A payment question whose hold ends soonest comes first.
      (a.money?.holdAt ?? Number.POSITIVE_INFINITY) -
        (b.money?.holdAt ?? Number.POSITIVE_INFINITY) ||
      a.at.localeCompare(b.at) ||
      a.id.localeCompare(b.id),
  )

  const sentCount = new Map<string, number>()
  for (const order of tonight.sentOrders) {
    sentCount.set(order.tableId, (sentCount.get(order.tableId) ?? 0) + 1)
  }
  const tiles = tonight.tables.map((table): TableTile & { readonly barId: string | null } => {
    const open = table.sitting !== null
    const barPaused = allBars || (table.barId !== null && pausedBars.has(table.barId))
    const sharing = shareOf.get(table.id)
    const raised = stateOf.get(table.id)
    return {
      id: table.id,
      label: table.label,
      numbered: table.numbered,
      barId: table.barId,
      // A paused bar's "Paused" wins over the calm sharing state too (#987 item 4).
      state: !open
        ? 'closed'
        : raised !== undefined && raised !== 'sharing'
          ? raised
          : barPaused
            ? 'paused'
            : (raised ?? 'open'),
      since: clock(table.sitting?.openedAt ?? null),
      sentOrders: open ? (sentCount.get(table.id) ?? 0) : 0,
      sittingId: table.sitting?.id ?? null,
      canOrder:
        table.sitting !== null && phonesMaySend(tableNight(input.clock, input.now, table.sitting)),
      payRule: payRuleLine(table.payRule),
      parties: open
        ? table.parties.map((party) => ({
            id: party.reservationId,
            name: party.name,
            size: party.partySize,
            prepaid: party.prepaid ?? null,
          }))
        : [],
      prepaidNotArrived: open
        ? (table.prepaidNotArrived ?? []).map((party) => ({
            id: party.reservationId,
            name: party.name,
            amountMinor: party.amountMinor,
            currency: party.currency,
          }))
        : [],
      ...(sharing === undefined ? {} : { share: sharing }),
      ...(table.paymentLooks === undefined || table.paymentLooks.length === 0
        ? {}
        : { looks: looksView(table.paymentLooks) }),
      hidden: table.hidden,
    }
  })
  // Payment tables are the venue's own tools for paying, not places guests sit (D122 §8): they are
  // left out of the counts and the grid and drawn in a small group of their own (walk P1).
  const paymentIds = new Set(tonight.tables.filter((t) => t.isPaymentTable).map((t) => t.id))
  const guestTiles = tiles.filter((tile) => !paymentIds.has(tile.id))
  const paymentTables = tiles.filter((tile) => paymentIds.has(tile.id))
  // A hidden table stays on the screen (it may hold a sitting) but is no part of the count: "Open all"
  // cannot open it, so a count that included it could never read "N of N".
  const countedTiles = guestTiles.filter((tile) => !tile.hidden)
  const group = (barId: string | null, name: string | null): BarGroup => ({
    barId,
    name,
    paused: allBars || (barId !== null && pausedBars.has(barId)),
    tables: guestTiles.filter((tile) =>
      barId === null ? !barName.has(tile.barId ?? '') : tile.barId === barId,
    ),
  })
  const groups = [...tonight.bars.map((bar) => group(bar.id, bar.name)), group(null, null)].filter(
    (entry) => entry.tables.length > 0,
  )

  return {
    venueId: input.venueId,
    source: input.source,
    currency: input.currency,
    provider: input.provider ?? null,
    device: tonight.device,
    asks: tonight.device && input.remembered !== true,
    operator: input.operator === true && !tonight.device,
    barTablet:
      !tonight.device &&
      input.operator !== true &&
      held.has('night.view') &&
      holdsStaffRightsOnly(held),
    can,
    nightEnd: ended === null ? null : { at: clock(ended.at) ?? '', early: ended.early },
    phoneOrders: phoneOrdersOf(input.clock, input.now),
    canOrderCount:
      restro.length > 0
        ? 0
        : tiles.filter(
            (tile) =>
              tile.canOrder &&
              !allBars &&
              !tablePause.has(tile.id) &&
              (tile.barId === null || !pausedBars.has(tile.barId)),
          ).length,
    outsideHours: outsideHours(input.now, input.clock) !== null,
    banners,
    paying:
      restro.length > 0
        ? null
        : tonight.paying !== null
          ? { state: tonight.paying, canReconnect: held.has('settings.connect_payments') }
          : // Paying is not on yet because a setup check is open: only the person who finishes the
            // setup is told, in one line (RR-O1).
            tonight.payingSetup !== null && held.has('settings.connect_payments')
            ? { state: 'setup', canReconnect: true, missing: tonight.payingSetup }
            : null,
    rows,
    outOfStock: out.sort((a, b) => a.at.getTime() - b.at.getTime()).map((entry) => entry.name),
    groups,
    paymentTables,
    openCount: countedTiles.filter((tile) => tile.state !== 'closed').length,
    tableCount: countedTiles.length,
    // Restro's own pause hides the button: a second pause adds nothing (plan §5).
    pausableBars:
      allBars || restro.length > 0 ? [] : tonight.bars.filter((bar) => !pausedBars.has(bar.id)),
    canPauseAll: !allBars && restro.length === 0,
    now: input.now.toISOString(),
    timezone,
  }
}
