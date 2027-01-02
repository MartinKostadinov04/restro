// What Venue › Reservations draws (#326), made from core's reservation reads by pure functions, so
// the order, the words and the counts can be tested without a database. Plain data, safe to send to
// the browser: our prefixed ids and public fields only (rule 3), times as text in the venue's zone.
//
// The guest's phone is on the detail only, never on a row: the list of a busy night would otherwise
// carry every guest's number into the browser, and only the sheet's Call button needs one. The one
// exception is a waiting party (`RvWaitingView`, #330): ringing the next one is the whole of what a
// queue is for, and core keeps that read short whatever the night does.
import type { PayRule, PlanScenery, SpotPlace, SpotSymbol, VenueKey } from '@restro/core'
import type {
  ArrivalChecks,
  BookingChecks,
  FloorPlanRead,
  GuestCard,
  GuestListRead,
  PaymentLookKind,
  PayRuleBeaten,
  PlanExtent,
  PrepaymentLife,
  ReservationAccess,
  ReservationDetail,
  ReservationKind,
  ReservationMoneyRead,
  ReservationNightRead,
  ReservationPrepaymentRead,
  ReservationRefusal,
  ReservationRow,
  ReservationStatus,
  SpotHistoryLine,
  SpotHoldRead,
  SpotState,
  WaitingPartyRead,
} from '@restro/core/service'
import { providerDisplayName } from '@/connectors/notices'
import type { RV_SPOT_STATES } from '@/reservations/spot-states'
import type { RV_STATUSES } from '@/reservations/statuses'
import type { PayWhy } from '@/service/payment-why'

import { type PayingFlagView, payingFlagOf } from '../paying-flag'
import { clockIn, type WhoView, whoView } from '../tonight/night-view'
import { notEndedWord, paymentWhy } from '../tonight/payment-why'
import { holdOf } from '../tonight/view'

/**
 * The browser's list of states (`src/reservations/statuses.ts`) and core's are one list: a state
 * core adds and that file forgets makes this type `never`, and the views below stop compiling
 * rather than the screen quietly dropping a row's own filter.
 */
type EveryStatus<T extends readonly ReservationStatus[]> = [
  Exclude<ReservationStatus, T[number]>,
] extends [never]
  ? T
  : never

/** One state, named as the browser's list names it. */
export type RvStatus = EveryStatus<typeof RV_STATUSES>[number]

/**
 * The same hold for the plan's six spot states (`src/reservations/spot-states.ts`): a state core
 * derives and the browser has no word for would make this type `never`, and the plan's views below
 * stop compiling rather than a tile drawing a state nobody can read.
 */
type EverySpotState<T extends readonly SpotState[]> = [Exclude<SpotState, T[number]>] extends [
  never,
]
  ? T
  : never

/** One spot state, named as the browser's list names it. */
export type RvSpotState = EverySpotState<typeof RV_SPOT_STATES>[number]

/**
 * What the screens know about the actor: a control the server would refuse is not drawn. Each is
 * one permission (D212).
 */
export interface RvCan {
  /** `bookings.take`: a new booking, and a copy of one. */
  readonly take: boolean
  /** `bookings.edit`. */
  readonly edit: boolean
  /** `bookings.cancel`. */
  readonly cancel: boolean
  /** `bookings.online`: answer a request made online. */
  readonly online: boolean
  /** `bookings.arrive`: seat a party or a walk-in, and count who came. */
  readonly arrive: boolean
  /** `bookings.no_show`. */
  readonly noShow: boolean
  /** `bookings.tables`: hold, free and change a party's spots. */
  readonly tables: boolean
  /** `bookings.waiting`: write a party on the waiting list. */
  readonly waiting: boolean
  /** `bookings.delete_any`: delete somebody else's booking and bring one back. */
  readonly deleteAny: boolean
  /** `bookings.put_back`: a party the night's end closed. */
  readonly putBack: boolean
  /** `bookings.block`: keep a spot back from booking (#327). */
  readonly block: boolean
  /** `bookings.past_night`: change a night that has passed, where the owner allows it. */
  readonly pastNight: boolean
  /** `bookings.end_night`: close the night's book. */
  readonly endNight: boolean
  /** `bookings.see`: the night's list and the floor plan. */
  readonly bookingsSee: boolean
  /** `guests.see`: the guest list and a guest's card. */
  readonly guestsSee: boolean
  /** `guests.edit`: add, change and archive a guest. */
  readonly guestsEdit: boolean
  /** `guests.erase`: own sign-in only. */
  readonly erase: boolean
  /** `guests.notes_edit`: own sign-in only. */
  readonly notesEdit: boolean
  /** `booking_money.rule`: the pay rule a party carries, and the amount Confirm takes. */
  readonly payRule: boolean
  /** `booking_money.record`. */
  readonly record: boolean
  /** `booking_money.link`: send the guest the link to pay. */
  readonly link: boolean
  /** `booking_money.cash`: mark a prepayment paid in cash. */
  readonly cash: boolean
  /**
   * `booking_settings.plan`, on the person's own sign-in: draw the floor plan in Settings ›
   * Reservations (#397). A screen with no plan to offer leads there; a shared device never does,
   * because a PIN never reaches settings (D141).
   */
  readonly plan: boolean
}

/** What the screen needs beside the data: the venue, its clock, and what the actor holds. */
export interface RvFrame {
  readonly venueId: string
  readonly timezone: string
  /** The venue's current service day (`YYYY-MM-DD`). */
  readonly today: string
  /** The hour the service day ends (`HH:mm`). */
  readonly dayEndsAt: string
  /** A shared device, so an action asks for a PIN (D141). */
  readonly device: boolean
  /** The owner's switch: a night that has passed may be corrected. */
  readonly editPastNights: boolean
  /** A booking taken by hand needs a phone (the owner's switch, on until turned off). */
  readonly phoneRequired: boolean
  readonly can: RvCan
  /** Card payments are stopped (#1290): the flag above the list, the floor plan and the guests. */
  readonly flag?: PayingFlagView
}

/** `source` is the till's name, read only when the flag shows. */
export function rvFrameOf(
  access: ReservationAccess,
  venueId: string,
  source: string | null = null,
): RvFrame {
  const keys = new Set<string>(access.keys)
  // The night's work: a shared device draws the control and the PIN names who may (D141). The
  // other flags say what is held, and the screens that offer them behind a PIN ask `device` too.
  const pinned = (key: VenueKey) => access.device || keys.has(key)
  return {
    ...(access.cardsStopped == null
      ? {}
      : {
          flag: payingFlagOf(access.cardsStopped, {
            source,
            canReconnect: !access.device && keys.has('account.connect'),
          }),
        }),
    venueId,
    timezone: access.venue.timezone,
    today: access.today,
    dayEndsAt: access.venue.dayEndsAt,
    device: access.device,
    editPastNights: access.editPastNights,
    phoneRequired: access.phoneRequired,
    can: {
      take: pinned('bookings.take'),
      edit: pinned('bookings.edit'),
      cancel: pinned('bookings.cancel'),
      online: pinned('bookings.online'),
      arrive: pinned('bookings.arrive'),
      noShow: pinned('bookings.no_show'),
      tables: pinned('bookings.tables'),
      waiting: pinned('bookings.waiting'),
      deleteAny: keys.has('bookings.delete_any'),
      putBack: keys.has('bookings.put_back'),
      block: keys.has('bookings.block'),
      pastNight: keys.has('bookings.past_night'),
      endNight: keys.has('bookings.end_night'),
      bookingsSee: keys.has('bookings.see'),
      guestsSee: keys.has('guests.see'),
      guestsEdit: pinned('guests.edit'),
      erase: keys.has('guests.erase'),
      notesEdit: keys.has('guests.notes_edit'),
      payRule: keys.has('booking_money.rule'),
      record: keys.has('booking_money.record'),
      link: keys.has('booking_money.link'),
      cash: keys.has('booking_money.cash'),
      plan: keys.has('booking_settings.plan') && !access.device,
    },
  }
}

/** One reservation on a row: everything the row shows, read without opening anything. */
export interface RvRowView {
  readonly id: string
  readonly kind: ReservationKind
  readonly status: ReservationStatus
  /** `HH:mm` in the venue's zone: the hour the party is expected, or came. */
  readonly time: string
  /** When the spot is held until, where the turn time gives one. */
  readonly until: string | null
  /** The guest's name, or null for a walk-in nobody named. */
  readonly name: string | null
  readonly partySize: number | null
  /** The spots held, by name, in the plan's order. */
  readonly spots: readonly string[]
  /** The Area an online request asked for (#580), by name; null when it named none. */
  readonly askedFor: string | null
  readonly note: string | null
  readonly reason: string | null
  /** Past its hour with nobody there yet (nothing is freed by itself). */
  readonly late: boolean
  /** The venue called it off, not the guest. */
  readonly byVenue: boolean
  readonly seatedAt: string | null
  readonly endedAt: string | null
  /** Where its prepayment stands (#583): the row says "Prepayment pending" or "Card hold ended". */
  readonly prepayment: PrepaymentLife
  /** Its prepayment needs a look (#1290); absent for none. No amount and no reason with it. */
  readonly look?: PaymentLookKind
}

/** Counts for the filter chips: a status with no row gets no chip. */
export interface RvCountsView {
  readonly all: number
  readonly late: number
  /** The bookings whose prepayment still wants the money (#583): the Pending chip's number. */
  readonly prepayment: number
  readonly byStatus: Readonly<Record<ReservationStatus, number>>
}

/**
 * One party on the night's waiting list (#330): its place in the queue is the order of the array it
 * comes in, never a number on the row. Its telephone number is here, unlike a row of the night's
 * list, because calling the next party is what a queue is for.
 */
export interface RvWaitingView {
  readonly reservationId: string
  readonly name: string | null
  readonly phone: string | null
  readonly partySize: number | null
  readonly note: string | null
  /** `HH:mm` in the venue's zone: when the party was written down. */
  readonly since: string
  /** Whole minutes waited when the night was read; the row words it. */
  readonly waitedMinutes: number
}

/** One night's list. */
export interface RvNightView {
  readonly day: string
  /** The night shown is the venue's current service day. */
  readonly today: boolean
  /** It has passed: read-only unless the owner allows corrections and the actor may make them. */
  readonly passed: boolean
  /** The night's book was closed: a record now, whatever the owner's switch says. */
  readonly closed: boolean
  /** null when this night may be written; otherwise why it may not. */
  readonly refusal: ReservationRefusal | null
  /** The venue has no turn time yet, so nothing can be booked (D135). */
  readonly settingsMissing: boolean
  readonly rows: readonly RvRowView[]
  /** The parties with no spot, oldest first: the "Waiting" filter's own order (#330). */
  readonly waiting: readonly RvWaitingView[]
  /** The night's lines taken out of the book: the bin a manager brings one back from (D135). */
  readonly deleted: readonly RvRowView[]
  readonly counts: RvCountsView
  /** More rows than one screenful holds: the night is longer than the list shows. */
  readonly hasMore: boolean
  /** Nights that hold something, newest first, for the night picker. */
  readonly days: readonly string[]
}

/** One line of a reservation's history, from the one Log (D141, rule 1). */
export interface RvHistoryView {
  readonly seq: number
  readonly time: string
  readonly kind: string
  readonly fromState: string | null
  readonly toState: string | null
  readonly reason: string | null
  readonly by: WhoView
  /** The payment provider's name, where the line's words carry it (#1290). */
  readonly provider?: string | null
  /** Why the prepayment ended or is stuck, by its own entry (#1290). */
  readonly because?: PayWhy
  /** The message key of why Restro could not end it by itself (`payment.not_ended`). */
  readonly notEnded?: string
  /** The person reading wrote it: never "changed by" news to them (the sheet's stale notice). */
  readonly mine: boolean
}

/** Everything about one reservation, for its sheet. */
export interface RvDetailView {
  readonly row: RvRowView
  readonly day: string
  /** `Fri, 14 November` is the screen's job; the sheet gets the day and the hours. */
  readonly made: WhoView | null
  /** Only for calling and writing: the sheet's own two buttons, nowhere else. */
  readonly phone: string | null
  readonly email: string | null
  /** The guest record the booking is linked to, for the guest's card (#333); null without one. */
  readonly guestId: string | null
  /** The spots it holds, as ids in the order of `row.spots`: what the edit form starts from. */
  readonly spotIds: readonly string[]
  /** The version the edit form is opened on; a save over another one is refused (#328). */
  readonly version: string
  /** The person reading took this booking themselves: they may take it out (D135). */
  readonly mine: boolean
  /** The Pay rule section (#334): the party's own rule, and where a table's own beats it. */
  readonly payRule: RvPayRuleView
  readonly history: readonly RvHistoryView[]
  /** The night's end marked it and nobody moved it since (#332): "Put back" is an admin's. */
  readonly endedByNightEnd: boolean
  /** The booking's prepayment (#582): how it stands and its amounts; null where it asked none. */
  readonly prepayment: ReservationPrepaymentRead | null
  /** What the provider said of it after it had ended, where that isn't in `prepayment` (#1290). */
  readonly prepaymentLate: ReservationDetail['prepaymentLate']
  /** The money on it (#584), the sheet's Money line; null where there is none. */
  readonly money: RvMoneyView | null
  /** The prepayment's buttons (#583), as the booking and the venue's payment account allow. */
  readonly prepaymentOffers: RvPrepaymentOffersView
}

/** The Money line (#584), its card dispute's times as text in the venue's zone (#656). */
export interface RvMoneyView extends Omit<ReservationMoneyRead, 'dispute'> {
  readonly dispute: RvMoneyDisputeView | null
}

/** A card dispute on the booking's online money (#656), as the sheet words it. */
export interface RvMoneyDisputeView {
  readonly state: NonNullable<ReservationMoneyRead['dispute']>['state']
  /** The provider's name, null where it is not known (the sheet then says "the payment provider"). */
  readonly provider: string | null
  /** The provider's answer-by date in the venue's zone; null where it gave none. */
  readonly due: { readonly date: string; readonly time: string } | null
}

/** The Money line as the browser gets it: the dispute's answer-by date in the venue's zone. */
export function rvMoneyView(
  money: ReservationMoneyRead | null,
  timezone: string,
): RvMoneyView | null {
  if (money === null) return null
  const { dispute, ...rest } = money
  return {
    ...rest,
    dispute:
      dispute === null
        ? null
        : {
            state: dispute.state,
            provider: providerDisplayName(dispute.providerKind),
            due: holdOf(dispute.dueAt, timezone),
          },
  }
}

/** What the sheet may offer while the money is not in (#583). */
export interface RvPrepaymentOffersView {
  /** "Send payment link": the booking allows it and the venue can take a card. */
  readonly link: boolean
  /** "Paid in cash". */
  readonly cash: boolean
  /** Confirm says the hold lapsed and offers the link again. */
  readonly confirmLink: boolean
  /** "Record money…": never while the card holds it; with money still wanted, only once closed. */
  readonly record: boolean
  /** What the link asks, minor units of `currency`; null where the venue asks no prepayment. */
  readonly amountMinor: number | null
  readonly currency: string
  /** "Close as unresolved" (#661): an owner's, 7 days past a deadline the payment never settled by. */
  readonly closeUnresolved: boolean
}

/** Whether the venue can take a card for a booking now: the platform's gate and its account. */
export interface RvPaying {
  readonly on: boolean
  readonly currency: string
}

/**
 * What the sheet's Pay rule section draws (#334, D135, D122 §5). `rule` empty is the club's own
 * rule, read as "The club's rule" and never as a blank; `beaten` names the spots whose table has a
 * pay-first setting of its own, which wins over the party's — the one line that says why.
 */
export interface RvPayRuleView {
  readonly rule: PayRule | null
  readonly beaten: readonly PayRuleBeaten[]
}

export function rvRowView(row: ReservationRow, timezone: string): RvRowView {
  const clock = clockIn(timezone)
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    time: clock(row.startsAt) ?? '',
    until: clock(row.endsAt),
    name: row.name,
    partySize: row.partySize,
    spots: row.spots,
    askedFor: row.askedFor,
    note: row.note,
    reason: row.reason,
    late: row.late,
    byVenue: row.cancelledByVenue,
    seatedAt: clock(row.seatedAt),
    endedAt: clock(row.endedAt),
    prepayment: row.prepayment,
    ...(row.paymentLook === null ? {} : { look: row.paymentLook }),
  }
}

export function rvWaitingView(party: WaitingPartyRead, timezone: string): RvWaitingView {
  return {
    reservationId: party.reservationId,
    name: party.name,
    phone: party.phone,
    partySize: party.partySize,
    note: party.note,
    since: clockIn(timezone)(party.since) ?? '',
    waitedMinutes: party.waitedMinutes,
  }
}

export function rvNightView(night: ReservationNightRead, timezone: string): RvNightView {
  return {
    day: night.day,
    today: night.day === night.today,
    passed: night.passed,
    closed: night.closed,
    refusal: night.writable,
    settingsMissing: night.settingsMissing,
    rows: night.rows.map((row) => rvRowView(row, timezone)),
    waiting: night.waiting.map((party) => rvWaitingView(party, timezone)),
    deleted: night.deleted.map((row) => rvRowView(row, timezone)),
    counts: night.counts,
    hasMore: night.hasMore,
    days: night.days,
  }
}

export function rvDetailView(
  detail: ReservationDetail,
  timezone: string,
  /** The venue's card payments for a booking (#583); without them no link is offered. */
  paying: RvPaying,
): RvDetailView {
  const clock = clockIn(timezone)
  const offers = detail.prepaymentOffers
  return {
    row: rvRowView(detail.row, timezone),
    day: detail.serviceDate,
    made: detail.madeBy === null ? null : whoView(detail.madeBy, null),
    phone: detail.row.phone,
    email: detail.email,
    guestId: detail.row.guestId,
    spotIds: detail.spotIds,
    version: detail.version,
    mine: detail.mine,
    payRule: { rule: detail.payRule.rule, beaten: detail.payRule.beaten },
    endedByNightEnd: detail.endedByNightEnd,
    prepayment: detail.prepayment,
    prepaymentLate: detail.prepaymentLate,
    money: rvMoneyView(detail.money, timezone),
    prepaymentOffers: {
      link: paying.on && offers.link,
      cash: offers.cash,
      confirmLink: paying.on && offers.confirmLink,
      record: offers.record,
      amountMinor: offers.amountMinor,
      currency: detail.prepayment?.currency ?? paying.currency,
      closeUnresolved: offers.closeUnresolved,
    },
    history: detail.history.map((line) => ({
      seq: line.seq,
      time: clock(line.at) ?? '',
      kind: line.kind,
      fromState: line.fromState,
      toState: line.toState,
      reason: line.reason,
      by: whoView(line.who, line.via),
      mine: line.mine,
      ...prepaymentEnding(line),
    })),
  }
}

/** Why a booking's prepayment ended or got stuck, as the Log words it (#1290). */
function prepaymentEnding(
  line: ReservationDetail['history'][number],
): Pick<RvHistoryView, 'because' | 'notEnded' | 'provider'> {
  const stuck = line.kind === 'payment.not_ended' || line.kind === 'payment.team_told'
  if (!stuck && line.kind !== 'reservation.prepayment') return {}
  const provider = providerDisplayName(line.providerKind)
  const notEnded = line.kind === 'payment.not_ended' ? notEndedWord(line.reason, 'booking') : null
  const because =
    line.because === undefined
      ? null
      : paymentWhy({
          of: 'booking',
          state: line.toState,
          reason: line.because.reason,
          provider,
          stuck,
          pausedBy: line.because.pausedBy,
          by: line.because.by === null ? null : whoView(line.because.by, null),
        })
  return {
    provider,
    ...(notEnded === null ? {} : { notEnded }),
    ...(because === null ? {} : { because }),
  }
}

// ───────────────────────────────── the floor plan (#327) ─────────────────────────────────

/**
 * One of the venue's own spot kinds, as the legend and the filter read it (D134). The symbol is a
 * name out of the shape folder's list, which the screen looks up in its own table of components:
 * nothing a venue stores is ever drawn as markup.
 */
export interface RvKindView {
  readonly key: string
  readonly label: string
  readonly symbol: SpotSymbol
  readonly filters: boolean
  readonly defaultSeats: number | null
}

/** One hold on a spot, as its sheet reads it. */
export interface RvHoldView {
  readonly reservationId: string
  readonly kind: ReservationKind
  readonly status: ReservationStatus
  /** `HH:mm` in the venue's zone: the hour the party is expected, or the block begins. */
  readonly time: string
  /** When it ends; null for a block nobody has put an end to (D137). */
  readonly until: string | null
  readonly seatedAt: string | null
  readonly name: string | null
  readonly partySize: number | null
  /** A block's reason, as its code; the screen words it. */
  readonly reason: string | null
  /** It covers the moment the plan was read: who is on the spot now, not later tonight. */
  readonly now: boolean
}

/** The Table a spot's orders go onto; null for a spot that is not a table (D134, log 1.68). */
export interface RvSpotTableView {
  readonly id: string
  readonly label: string
  readonly numbered: boolean
  /** It has a phone code. The code itself stays in the backend (rule 3). */
  readonly hasCode: boolean
  /** Its codes are open for phones right now: a party seated here is asked the same-guests
   * question (#329). */
  readonly open: boolean
}

/** One spot on the plan: its place out of the folder, its state, and what holds it. */
export interface RvSpotView {
  readonly id: string
  readonly name: string
  readonly kind: string
  /** The folder's checked name and whole numbers — never a path, a style or any other markup. */
  readonly place: SpotPlace
  readonly seats: number | null
  readonly state: RvSpotState
  readonly table: RvSpotTableView | null
  readonly holds: readonly RvHoldView[]
  readonly leading: RvHoldView | null
}

/** One plan, as the plan view draws it. */
export interface RvPlanView {
  readonly day: string
  /** The plan shown is the venue's current service day. */
  readonly today: boolean
  readonly passed: boolean
  /** Older than the month of plans (D141, 9.21): that night is a Log record only. */
  readonly tooOld: boolean
  readonly settingsMissing: boolean
  /** The venue's plans, for the picker where it has more than one. */
  readonly plans: readonly { readonly id: string; readonly name: string }[]
  /** null when the venue has no plan drawn yet: the screen says who to ask. */
  readonly planId: string | null
  readonly planName: string | null
  readonly kinds: readonly RvKindView[]
  readonly spots: readonly RvSpotView[]
  /** The box the spots and the scenery take up, as the drawing's own view box. */
  readonly extent: PlanExtent
  /** The plan's non-bookable walls, sofas, columns, fixtures and room names: drawn, never tapped. */
  readonly scenery?: PlanScenery
  /** Spots whose stored numbers the folder refused: drawn nowhere, counted here. */
  readonly unreadable: number
  /**
   * The linked groups to outline (D160 §1, #540): each party sitting on two spots of this plan or
   * more tonight. A walk-in nobody named has `name: null`.
   */
  readonly groups: readonly RvPlanGroupView[]
  /** How far an outline stands off its spots, in grid units (the box keeps that margin). */
  readonly outlinePad: number
  /** The night's waiting list, oldest first: what a free spot's sheet offers (#330). */
  readonly waiting: readonly RvWaitingView[]
}

/** One party's spots on the plan, for the outline drawn around them. */
export interface RvPlanGroupView {
  /** The party's reservation: a key, never shown. */
  readonly id: string
  readonly name: string | null
  /** Its spots on this plan, by our spot ids. */
  readonly spotIds: readonly string[]
}

/** One line of a spot's history (D141: the one Log). */
export interface RvSpotHistoryView {
  readonly seq: number
  readonly day: string
  readonly time: string
  readonly kind: string
  readonly fromState: string | null
  readonly toState: string | null
  readonly reason: string | null
  readonly by: WhoView
  readonly reservationId: string | null
  readonly name: string | null
}

/** One spot's history, newest first, with the spot it is about. */
export interface RvSpotHistoryList {
  readonly spot: { readonly id: string; readonly name: string } | null
  readonly lines: readonly RvSpotHistoryView[]
}

function rvHoldView(hold: SpotHoldRead, timezone: string): RvHoldView {
  const clock = clockIn(timezone)
  return {
    reservationId: hold.reservationId,
    kind: hold.kind,
    status: hold.status,
    time: clock(hold.startsAt) ?? '',
    until: clock(hold.until),
    seatedAt: clock(hold.seatedAt),
    name: hold.name,
    partySize: hold.partySize,
    reason: hold.reason,
    now: hold.now,
  }
}

export function rvPlanView(plan: FloorPlanRead, timezone: string): RvPlanView {
  return {
    day: plan.day,
    today: plan.day === plan.today,
    passed: plan.passed,
    tooOld: plan.tooOld,
    settingsMissing: plan.settingsMissing,
    plans: plan.plans.map((one) => ({ id: one.id, name: one.name })),
    planId: plan.planId,
    planName: plan.planName,
    kinds: plan.kinds.map((kind) => ({
      key: kind.key,
      label: kind.label,
      symbol: kind.symbol,
      filters: kind.filters,
      defaultSeats: kind.defaultSeats,
    })),
    spots: plan.spots.map((spot) => ({
      id: spot.id,
      name: spot.name,
      kind: spot.kind,
      place: spot.place,
      seats: spot.seats,
      state: spot.state,
      table: spot.table,
      holds: spot.holds.map((hold) => rvHoldView(hold, timezone)),
      leading: spot.leading === null ? null : rvHoldView(spot.leading, timezone),
    })),
    extent: plan.extent,
    scenery: plan.scenery ?? [],
    unreadable: plan.unreadable,
    groups: plan.groups.map((group) => ({
      id: group.reservationId,
      name: group.name,
      spotIds: group.spotIds,
    })),
    outlinePad: plan.outlinePad,
    waiting: plan.waiting.map((party) => rvWaitingView(party, timezone)),
  }
}

export function rvSpotHistoryView(
  spot: { readonly id: string; readonly name: string } | null,
  history: readonly SpotHistoryLine[],
  timezone: string,
): RvSpotHistoryList {
  const clock = clockIn(timezone)
  return {
    spot,
    lines: history.map((line) => ({
      seq: line.seq,
      day: line.serviceDate,
      time: clock(line.at) ?? '',
      kind: line.kind,
      fromState: line.fromState,
      toState: line.toState,
      reason: line.reason,
      by: whoView(line.who, line.via),
      reservationId: line.reservationId,
      name: line.name,
    })),
  }
}

// ───────────────────────────── the booking form's advice (#328) ─────────────────────────────

/**
 * What the booking form is told while it is typed (D134, D135, D137). Every entry but `taken` and
 * `night` is a warning that never blocks a save; those two are what the write path will refuse,
 * shown early so nobody finds out on Save. Times as text in the venue's zone, never a phone number.
 */
export interface RvChecksView {
  /** Why this night cannot be written at all; null when it can. */
  readonly night: ReservationRefusal | null
  readonly seats: { readonly guests: number; readonly seats: number } | null
  readonly sameContact: { readonly name: string | null; readonly time: string } | null
  /** The phone already belongs to a guest on the venue's list (#333). */
  readonly listed: { readonly guestId: string; readonly name: string | null } | null
  readonly closedNight: boolean
  /** The night's end has run (#332): a booking is still taken, and the form says so. */
  readonly nightEnded: boolean
  readonly beforeOpening: { readonly opens: string; readonly closes: string } | null
  readonly afterClosing: boolean
  readonly taken: {
    readonly spotId: string
    readonly spotName: string
    readonly reservationId: string
    readonly kind: ReservationKind
    readonly name: string | null
    readonly time: string
  } | null
}

export function rvChecksView(checks: BookingChecks, timezone: string): RvChecksView {
  const clock = clockIn(timezone)
  return {
    night: checks.night,
    seats: checks.seats,
    sameContact:
      checks.sameContact === null
        ? null
        : { name: checks.sameContact.name, time: clock(checks.sameContact.startsAt) ?? '' },
    listed: checks.listed,
    closedNight: checks.closedNight,
    nightEnded: checks.nightEnded,
    beforeOpening:
      checks.beforeOpening === null
        ? null
        : {
            opens: clock(checks.beforeOpening.opensAt) ?? '',
            closes: clock(checks.beforeOpening.closesAt) ?? '',
          },
    afterClosing: checks.afterClosing,
    taken:
      checks.taken === null
        ? null
        : {
            spotId: checks.taken.spotId,
            spotName: checks.taken.spotName,
            reservationId: checks.taken.reservationId,
            kind: checks.taken.kind,
            name: checks.taken.name,
            time: clock(checks.taken.from) ?? '',
          },
  }
}

// ───────────────────────────────── the door's advice (#329) ─────────────────────────────────

/** One Table of the spots being seated: whether its codes are open, and whether it carries a bill. */
export interface RvDoorTableView {
  readonly tableId: string
  /** Our name for the table, else its number, else the spot's name: resolved in the read (#558). */
  readonly label: string
  /** The label is a number, so a dialogue says «Маса 22» rather than a bare 22. */
  readonly numbered: boolean
  readonly open: boolean
  /** An order is on this table in its current sitting (a sent order or the bag): the only reason to ask (#419). */
  readonly hasOrder: boolean
  readonly bill: boolean
}

/** Somebody already on one of the spots: the arrival would be refused and names them. */
export interface RvOnTheSpotView {
  readonly spotId: string
  readonly spotName: string
  readonly reservationId: string
  readonly kind: ReservationKind
  readonly name: string | null
  /** `HH:mm` in the venue's zone. */
  readonly time: string
}

/** The nearest booking holding one of the spots later tonight. */
export interface RvHeldLaterView {
  readonly spotId: string
  readonly reservationId: string
  readonly kind: ReservationKind
  readonly name: string | null
  readonly time: string
}

/**
 * What the door is told before it seats anybody (#329): the night's own refusal, the Tables the
 * spots belong to with their codes and their bills, whoever is on a spot right now, the party
 * holding one later tonight, and the hour to offer as "Seat until {time}". Every entry but `night`
 * and `onTheSpot` is a warning that never blocks a seating; those two are what the write refuses.
 */
export interface RvArrivalChecksView {
  /** The spots the advice is about: what the Undo of "Free" holds again (#329). */
  readonly spotIds: readonly string[]
  readonly night: ReservationRefusal | null
  readonly tables: readonly RvDoorTableView[]
  readonly onTheSpot: RvOnTheSpotView | null
  readonly heldLater: RvHeldLaterView | null
  readonly until: string | null
  /** The pay rule the party carries, so the same-guests question says what becomes of it (#334). */
  readonly payRule: PayRule | null
}

export function rvArrivalChecksView(checks: ArrivalChecks, timezone: string): RvArrivalChecksView {
  const clock = clockIn(timezone)
  return {
    night: checks.night,
    spotIds: checks.spotIds,
    payRule: checks.payRule,
    tables: checks.tables.map((table) => ({
      tableId: table.tableId,
      label: table.label,
      numbered: table.numbered,
      open: table.open,
      hasOrder: table.hasOrder,
      bill: table.bill,
    })),
    onTheSpot:
      checks.onTheSpot === null
        ? null
        : {
            spotId: checks.onTheSpot.spotId,
            spotName: checks.onTheSpot.spotName,
            reservationId: checks.onTheSpot.reservationId,
            kind: checks.onTheSpot.kind,
            name: checks.onTheSpot.name,
            time: clock(checks.onTheSpot.from) ?? '',
          },
    heldLater:
      checks.heldLater === null
        ? null
        : {
            spotId: checks.heldLater.spotId,
            reservationId: checks.heldLater.reservationId,
            kind: checks.heldLater.kind,
            name: checks.heldLater.name,
            time: clock(checks.heldLater.from) ?? '',
          },
    until: clock(checks.until),
  }
}

// ───────────────────────────────── guests and regulars (#333) ─────────────────────────────────

/**
 * One guest on the venue's list. The number is on the row here, unlike the night's list: this is
 * the venue's own list of whom to call, every hostess may read it (D140), and the search narrows by
 * it. The email stays on the card.
 */
export interface RvGuestRowView {
  readonly id: string
  readonly name: string | null
  readonly phone: string | null
  readonly regular: boolean
  readonly archived: boolean
  /** On the reader's own private list; false for anyone who keeps none. */
  readonly mine: boolean
}

/** The venue's list, as one person reads it. */
export interface RvGuestListView {
  readonly rows: readonly RvGuestRowView[]
  readonly hasMore: boolean
  /** The reader keeps a private list here: the screen offers "My own list". */
  readonly privateList: boolean
}

/** One booking on a guest's card. */
export interface RvGuestBookingView {
  readonly id: string
  readonly status: ReservationStatus
  /** The night (`YYYY-MM-DD`). */
  readonly day: string
  /** `HH:mm` in the venue's zone. */
  readonly time: string
  readonly partySize: number | null
  readonly spots: readonly string[]
}

/** One guest's card. */
export interface RvGuestCardView {
  readonly id: string
  readonly name: string | null
  readonly phone: string | null
  readonly email: string | null
  readonly note: string | null
  readonly regular: boolean
  readonly archived: boolean
  readonly came: number
  readonly missed: number
  readonly bookings: readonly RvGuestBookingView[]
  /** The reader's own private list; null for anyone who keeps none here. */
  readonly mine: { readonly onList: boolean; readonly note: string | null } | null
}

export function rvGuestListView(list: GuestListRead): RvGuestListView {
  return {
    rows: list.rows.map((row) => ({
      id: row.id,
      name: row.name,
      phone: row.phone,
      regular: row.isRegular,
      archived: row.archived,
      mine: row.onMyList,
    })),
    hasMore: list.hasMore,
    privateList: list.privateList,
  }
}

export function rvGuestCardView(card: GuestCard, timezone: string): RvGuestCardView {
  const clock = clockIn(timezone)
  return {
    id: card.id,
    name: card.name,
    phone: card.phone,
    email: card.email,
    note: card.note,
    regular: card.isRegular,
    archived: card.archived,
    came: card.came,
    missed: card.missed,
    bookings: card.bookings.map((one) => ({
      id: one.id,
      status: one.status,
      day: one.serviceDate,
      time: clock(one.startsAt) ?? '',
      partySize: one.partySize,
      spots: one.spots,
    })),
    mine: card.mine,
  }
}
