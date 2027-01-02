// Who is told about an alert, how soon and how often (D120 "Alerts reach everyone"; D122 §7; spec
// #64 Implementation Decisions 13; ticket #83). Pure data and arithmetic: the delivery planner
// (`alert-delivery.ts`) reads these rules, and the worker sends what it plans.
//
// Receivers: the venue's ticked accounts by Web Push (`push`), the venue's Telegram group
// (`venueTelegram`) and the Restro team's Telegram chat (`team`). The numbers are starting values
// from engineering practice (Alertmanager's grouping and repeat settings, PagerDuty's one incident
// per problem); Martin asked that they may be tuned without a new decision.

import type { VenueKey } from '../access'
import type { VenueModules } from '../modules'
import { type OrderingSettings, WEEKDAYS } from '../ordering-settings'
import { localInstant, serviceDate } from '../service-day'
import { hoursConfigured } from '../service-hours'

/** The kinds other tickets raise (a test pins that they are the same text as there). */
export const ORDER_UNCONFIRMED_KIND = 'order_unconfirmed'
export const ORDER_RATE_KIND = 'order_rate'
export const ORDER_PACE_KIND = 'order_pace'
export const CONNECTION_UNSTABLE_KIND = 'connection_unstable'
/**
 * A connection paused because Restro can't read the POS's answers (#919): only Restro's team can
 * fix the connector, so the team is told at once and at any hour (#1332), once per pause. Audience
 * `restro`.
 */
export const CONNECTION_UNREADABLE_KIND = 'connection_unreadable'
/**
 * Pauses on several connections of one POS kind that started within minutes of each other (#920):
 * Restro's team gets one grouped alert that says what was seen and the reason most of them share
 * (an outage on the POS's side, or venues closing their day at the same hour). Audience `restro`; its row sits on the newest paused connection's venue, but it names no
 * venue: only the count, the POS kind and the shared reason.
 */
export const CONNECTIONS_PAUSED_TOGETHER_KIND = 'connections_paused_together'
/** An active venue-level pause (#83 raises it; it closes by itself when the pause lifts). */
export const PAUSED_KIND = 'ordering_paused'
/** The pre-opening check could not work with the POS (D120; a later ticket raises it). */
export const PRE_OPENING_KIND = 'pre_opening_check'
/**
 * A complete menu read, or its automatic publish, took a big share of the menu away (D191, #922):
 * Restro took the new menu as received, and a person checks it in the Studio.
 */
export const MENU_CHANGED_A_LOT_KIND = 'menu_changed_a_lot'
/**
 * A floor reading listed new tables (#960; D194 §3): each starts Not assigned with the New badge,
 * and the owner tags it in the Table manager. Counts only.
 */
export const FLOOR_TABLES_NEW_KIND = 'floor_tables_new'
/**
 * A floor reading made tables gone (#960; D195 §2): one grouped notification per reading, counts
 * only, whose action is Remove now.
 */
export const FLOOR_TABLES_GONE_KIND = 'floor_tables_gone'
/** A network was blocked after 50 wrong table codes (#70; D122 §3). */
export const TABLE_CODE_BLOCK_KIND = 'table_code_block'
/**
 * A guest reported his own song request (#530, row 1.18). Only a staff reply closes it, so neither
 * Done nor the day's close can end it without one.
 */
export const SONG_REPORT_KIND = 'song_report'
/** An item the POS says ran out (#80): a notice for Tonight, never pushed. */
export const OUT_OF_STOCK_KIND = 'item_out_of_stock'
/** A card payment's close could not be confirmed (#111): a manager or owner answers it. */
export const PAYMENT_UNCONFIRMED_KIND = 'payment_unconfirmed'
/**
 * True where such an alert is about a bill that only some of the cards paid, with something still to
 * be collected (#1290): its details carry how much (`toCollectMinor`).
 */
export function somethingToCollect(details: Readonly<Record<string, unknown>>): boolean {
  const { question, toCollectMinor } = details
  return question === 'paid' && typeof toCollectMinor === 'number' && toCollectMinor > 0
}
/**
 * After "No receipt", a card payment's items are not back on its table (#153): the bill may have
 * closed after all, and a manager or owner checks the till again.
 */
export const PAYMENT_LINES_NOT_BACK_KIND = 'payment_lines_not_back'
/** A card payment was stopped at its last check, before the close (#111). */
export const PAYMENT_CHECK_FAILED_KIND = 'payment_check_failed'
/** A payment's lines could not be moved back from its payment table (#111). */
export const PAYMENT_STRANDED_KIND = 'payment_stranded'
/**
 * Staff close an empty bill at the till (#1465): its items were paid from the phones, or a stopped
 * payment left it on its payment table, and Restro can't close it. One per bill, until a person
 * presses Done.
 */
export const BILL_TO_CLOSE_KIND = 'bill_to_close'
/** A closed bill's card payment could not be captured (#111): the owners are told. */
export const PAYMENT_CAPTURE_FAILED_KIND = 'payment_capture_failed'
/**
 * The provider refused to release a payment Restro cancelled (#112): the owners and Restro's team are
 * told; it closes when the provider drops the hold, or a later cancel lands (#1215).
 */
export const PAYMENT_RELEASE_REFUSED_KIND = 'payment_release_refused'
/**
 * A card payment's hold ran out while its question waited for an answer (#112): the bill may be
 * closed in the till with nothing charged, or its items may still sit on the payment table. The
 * owners and Restro's team are told, as a failed capture is; staff press Done once it is sorted.
 */
export const PAYMENT_HOLD_EXPIRED_KIND = 'payment_hold_expired'
/**
 * Paying in the app is paused at a venue: no call to its payment provider succeeded for a minute
 * (#112, D127 3.8). It closes by itself when the breaker lifts; ordering goes on meanwhile.
 */
export const PAYING_PAUSED_KIND = 'paying_paused'
/**
 * Paying in the app paused at a venue for the third time in 30 minutes (#112, D120): Restro's team
 * is told the venue's paying is unstable, at any hour (#1332). Audience `restro`, one open per venue
 * per service day.
 */
export const PAYING_UNSTABLE_KIND = 'paying_unstable'
/**
 * A payment stayed `requested`, `priced` or `cancelling` past the recovery's bound although it was
 * tried again (#112), or a song request's hold that was to be let go still is not (#1233), or its
 * money was due and still is not taken (#1261), or its card form is over and no reading
 * of it could be recorded (#1294; never a group payment's, which ends with its gathering): Restro's
 * team looks, told at any hour (#1328). Audience `restro`.
 */
export const PAYMENT_STUCK_KIND = 'payment_stuck'
/**
 * The venue removed Restro at the provider while an ask for a payment's money had no answer (D213,
 * #1290): nobody knows if the card was charged. Told to Restro's team, once. Nothing about the
 * payment reads this alert: its row on the venue's list stays when the alert is done.
 */
export const PAYMENT_OUTCOME_UNKNOWN_KIND = 'payment_outcome_unknown'
/**
 * A capture, a release or a refund has waited `ACCESS_WAIT_ALERT_MS` because the provider refuses
 * Restro's access (#1290). Told to Restro's team, once per payment. It only tells: it pauses no
 * paying, feeds no breaker, and says nothing about the venue's connection.
 */
export const PAYMENT_ACCESS_WAITING_KIND = 'payment_access_waiting'
/**
 * How long a payment may stay where it should not before that alert. The recovery reads it to find
 * the payment, and `songs.hold_stuck` judges a song's money again by it, under its locks (#1261), as
 * the three stuck commands judge a card form that is over (#1294).
 */
export const PAYMENT_STUCK_MS = 10 * 60_000

/**
 * Has this payment stayed at its card form `PAYMENT_STUCK_MS` past the form's own end (#1294)? A
 * reading Restro records settles the form at that end, so one stays only when it cannot be read, or
 * when Restro refuses what was read. One rule for the three stuck commands, each asking it under its
 * locks with the database's clock.
 */
export function cardFormOverdue(
  payment: { readonly state: string; readonly sessionEndsAt: Date | null },
  now: Date,
): boolean {
  return (
    payment.state === 'awaiting_guest' &&
    payment.sessionEndsAt !== null &&
    now.getTime() - payment.sessionEndsAt.getTime() >= PAYMENT_STUCK_MS
  )
}
/**
 * The payment provider refused a song request's hold because of the email the guest left for the
 * provider's own confirmation of the payment (#915; D189 point 1a). Audience `restro`, one open per
 * venue per service day: a guest lost a request over a platform defect the venue cannot act on, so
 * its group is never told — telling it would be noise about our bug. The team is told at any hour
 * (#1332).
 *
 * It carries no address and no refusal detail (D189 point 8): the provider's own words quote the
 * address back, so the alert's subject is the venue and the payment, never the guest.
 */
export const SONG_HOLD_EMAIL_REFUSED_KIND = 'song_hold_email_refused'
/**
 * One phase of the payment recovery failed for one organisation on 3 passes in a row (#1050):
 * holds may sit on guests' cards with nothing reading them back. Audience `restro`, one open per
 * organisation and phase (`payment_recovery.failing`); it closes by itself on that phase's first
 * good pass (`payment_recovery.recovered`). Its row sits on one of the organisation's venues, but
 * its subject is the organisation. It carries the phase and the failure's types and SQLSTATE codes
 * only (D189 point 8).
 */
export const PAYMENT_RECOVERY_FAILING_KIND = 'payment_recovery_failing'
/**
 * The phases of one organisation's recovery pass, each with its own `try`, failure count and log:
 * - `table_payments`: the payments on a table's bill (on-bill and pay-first), their stuck alarm;
 * - `prepayments`: a booking's prepayments, their stuck alarm, and their receipts (#585);
 * - `song_payments`: the song requests' holds (#523), their stuck alarm (#1233);
 * - `orphan_tables`: the payment tables held by a payment that no longer owns them;
 * - `probes`: the paused payment providers' probes;
 * - `warnings`: a held prepayment's 48-hour warning (#583).
 */
export const RECOVERY_PHASES = [
  'table_payments',
  'prepayments',
  'song_payments',
  'orphan_tables',
  'probes',
  'warnings',
] as const

/** One phase of the recovery pass. */
export type RecoveryPhase = (typeof RECOVERY_PHASES)[number]

/**
 * The venue's payment account was lost (#109; D125 2.4): the provider's access was removed or the
 * account can't take card payments any more. Paying is paused; owners and managers are told, with
 * "Reconnect". It closes by itself when paying comes back.
 */
export const PAYMENT_ACCOUNT_LOST_KIND = 'payment_account_lost'

/**
 * The provider refuses Restro's access to the venue's account, and three reads showed that the
 * refusal is that account's (#1290): paying is paused. Told to those at the venue who follow up
 * money; it closes by itself when the access works again.
 */
export const PAYMENT_ACCESS_REFUSED_KIND = 'payment_access_refused'
/** The same, to Restro's team, with what the reads answered. Audience `restro`; closes with it. */
export const PAYMENT_ACCESS_REFUSED_TEAM_KIND = 'payment_access_refused_team'
/**
 * The provider refuses Restro's own key, or answers it as another account of Restro's (#1290):
 * paying is paused at every venue of that provider. One alert for all of them, to Restro's team
 * (audience `restro`), on the venue whose refusal showed it; the venues are told nothing.
 */
export const PAYMENT_KEY_REFUSED_KIND = 'payment_key_refused'
/**
 * Restro's key may not make one kind of call (#1290): it pauses nothing, and Restro's team is told
 * which call. Audience `restro`, one open per venue, call and service day.
 */
export const PAYMENT_PERMISSION_MISSING_KIND = 'payment_permission_missing'
/**
 * The stored record of an account a venue used before cannot be read (#1290): a removal there would
 * find no venue. Audience `restro`, once per venue; the record itself is kept as it is.
 */
export const PAYMENT_RECORD_UNREADABLE_KIND = 'payment_record_unreadable'
/**
 * The provider refused the same call three times running at one account, while Restro's key and the
 * account both answered (#1290): it pauses nothing. Audience `restro`; closes with no message at
 * the next good answer to that call.
 */
export const PAYMENT_CALL_REFUSED_KIND = 'payment_call_refused'
/**
 * The provider refuses the key Restro refunds with (#1290): refunds wait, and paying uses another
 * key. One alert per provider, on the venue whose refund showed it. Audience `restro`; closes,
 * saying so, when the key is taken again.
 */
export const PAYMENT_REFUND_KEY_REFUSED_KIND = 'payment_refund_key_refused'

/**
 * A refund the provider shows (#222; decision log 5.3, 5.8): the group is told once, with the table
 * and no amount. The storno itself is a to-do read from the refund rows, not this alert; it closes
 * when that to-do is answered or the refund did not go through. A refund with no row of ours (made
 * in the provider's dashboard or anywhere outside Restro, `outsideRestro`) is also pushed to the
 * owners, with its amount and time, at any hour (#503); Restro's own refunds are not. While the
 * provider holds such a refund (`held`, #1398) only the owners are told, that it was started; the
 * group hears of it once it is made.
 */
export const PAYMENT_REFUNDED_KIND = 'payment_refunded'
/**
 * The provider has held a refund for a day (#1398): the people who see the refund that failed are told
 * once, because the usual cause, too little money in the account, is theirs to mend. It closes when
 * the provider says that the refund was made or failed.
 */
export const PAYMENT_REFUND_HELD_KIND = 'payment_refund_held'
/**
 * The provider listed a refund and then said that it failed, and the guest still has to get the money
 * back (#1412): the people who see the refund that failed are told. It closes once another refund of
 * the same money is made, under way or not known (`settleFailedAlerts`).
 */
export const PAYMENT_REFUND_FAILED_KIND = 'payment_refund_failed'
/**
 * The provider lists two refunds of the same money, both made (#1412): the same people are told, once
 * per refund for good. It closes where a later list no longer says so (`settleTwiceAlerts`).
 */
export const PAYMENT_REFUND_TWICE_KIND = 'payment_refund_twice'
/** What a reading of a payment's refunds may raise or close besides the alert of the refund itself. */
export const REFUND_ALERT_KINDS = [PAYMENT_REFUND_FAILED_KIND, PAYMENT_REFUND_TWICE_KIND] as const
/**
 * A venue's refunds Restro sent in one night passed the alarm (the 11-18 refund decision,
 * 148; `REFUND_ALARM`): owners and managers, and Restro's team, are told. It is a signal to look, never
 * a block; a person presses Done once they have.
 */
export const PAYMENT_REFUND_ALARM_KIND = 'payment_refund_alarm'
/**
 * Restro's own refunds were stopped at a venue (148): a refund carrying Restro's stamp had no row of
 * ours (a leaked key or a bug, never a busy night). It closes itself when Restro's team switches the
 * route back on after checking (#503); owners cannot.
 */
export const PAYMENT_REFUND_ROUTE_OFF_KIND = 'payment_refund_route_off'
/**
 * A card payment took a party's prepayment off its table's bill (D181, #682), and the closed bill
 * read back does not show that discount for exactly the credit: the receipt may be wrong. The
 * payment closed and is captured as held; owners check the receipt in the POS.
 */
export const PREPAYMENT_DEDUCTION_UNPROVEN_KIND = 'prepayment_deduction_unproven'
/**
 * A booking's prepayment was refunded in the provider's dashboard while a card payment holds its
 * credit to take off a bill (D181, #682): the party may get the money back twice. Owners check.
 */
export const PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND = 'prepayment_refunded_while_deducted'
/**
 * A card dispute opened on a booking's prepayment (#656) while a card payment holds its credit to
 * take off a bill (D181, #682): the guest's bank may take it back as well. Owners check.
 */
export const PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND = 'prepayment_disputed_while_deducted'
/**
 * A card payment was disputed with the guest's bank (#222; decision log 5.11): the group is told
 * once, with the table and the payment's day and no amount. It closes when the dispute closes.
 */
export const PAYMENT_DISPUTED_KIND = 'payment_disputed'

/**
 * The money alerts (D122 §7): the kinds about one card payment, the same seven Tonight's actions
 * read and its red rows show. A refund's or a dispute's paperwork, paying paused and a lost account
 * are not among them.
 */
export const PAYMENT_ALERT_KINDS = [
  PAYMENT_UNCONFIRMED_KIND,
  PAYMENT_LINES_NOT_BACK_KIND,
  PAYMENT_CHECK_FAILED_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_RELEASE_REFUSED_KIND,
  PAYMENT_HOLD_EXPIRED_KIND,
] as const

/** The Restro team's own alerts (D122 §7): only the team reads them, in the Log too. */
export const TEAM_ALERT_KINDS = [
  ORDER_RATE_KIND,
  ORDER_PACE_KIND,
  CONNECTION_UNSTABLE_KIND,
  CONNECTION_UNREADABLE_KIND,
  CONNECTIONS_PAUSED_TOGETHER_KIND,
  PAYING_UNSTABLE_KIND,
  TABLE_CODE_BLOCK_KIND,
  PAYMENT_STUCK_KIND,
  PAYMENT_OUTCOME_UNKNOWN_KIND,
  PAYMENT_ACCESS_WAITING_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_KEY_REFUSED_KIND,
  PAYMENT_PERMISSION_MISSING_KIND,
  PAYMENT_RECORD_UNREADABLE_KIND,
  PAYMENT_CALL_REFUSED_KIND,
  PAYMENT_REFUND_KEY_REFUSED_KIND,
  SONG_HOLD_EMAIL_REFUSED_KIND,
  PAYMENT_RECOVERY_FAILING_KIND,
] as const

const MINUTE = 60_000

/** How one receiver is told about one kind. */
export interface ReceiverRule {
  /** Wait this long after the alert was raised before the first message (so a burst groups). */
  readonly firstDelayMs: number
  /** At most one message per this long to this receiver for this kind at the venue. */
  readonly minGapMs: number
  /** Reminders while nobody has acted; null for none. */
  readonly reminder: {
    readonly afterMs: number
    readonly max: number
    /** Push only: the reminder asks this permission, in place of the kind's own. */
    readonly asks?: VenueKey
  } | null
  /** Push only: every message of the kind asks this permission, in place of the kind's own. */
  readonly asks?: VenueKey
}

/**
 * What the money alerts ask of the phones they ring (#1275): a permission of their own, which the
 * roles Restro ships for running a venue have ticked and a club may tick for any other.
 */
const MONEY_PUSH = 'payments.alerts' satisfies VenueKey

/** The rules of one kind. */
export interface KindRule {
  /**
   * The one permission the kind is for (#1275): who holds it sees the alert in Tonight, may close it
   * where it has a Done, and may be rung by it. Null: only Restro's team is told.
   */
  readonly permission: VenueKey | null
  /**
   * Rings only people switched on in the Alerts settings. Any other kind rings everybody who holds
   * its permission when nobody switched on does, so the list never silences it for a venue.
   */
  readonly listedOnly?: boolean
  readonly push: ReceiverRule | null
  readonly venueTelegram: ReceiverRule | null
  readonly team: ReceiverRule | null
  /** Everyone who was told is told again when it ends ("Ordering is back"). */
  readonly back: boolean
  /**
   * "Back" waits this long after the alert ends, so a pause that returns within the time stays the
   * same one (D120: keyed per pause, a pause that returns within 10 minutes is the same pause).
   */
  readonly backAfterMs: number
  /**
   * It ends by itself (a pause lifting), so nobody presses Done on it. When Restro closes it, each
   * receiver told it began is told it is over: "back" for a kind with `back`, else a resolved notice
   * on the next pass (#1060). A person's close is never announced.
   */
  readonly closesItself: boolean
  /**
   * Announced resolved when Restro closes it, as a `closesItself` kind is, although a person may
   * also press Done on it (#1060): a person's Done is never announced. Kept apart from
   * `closesItself`, which also takes the Done button away and keeps the day's close off it.
   */
  readonly resolvedNotice?: boolean
  /**
   * Only Restro's team can close it, and its close is the trouble ending, not someone having read
   * it (#1081): an operator's close is announced resolved, as Restro's own close is (`closedByItself`).
   * A venue person's close still never is.
   */
  readonly resolvedByRestro?: boolean
  /**
   * Only a staff answer closes it, never the end of the night: a card hold still waits on the
   * answer (up to 7 days), so the day's close leaves it open (#162), and nobody presses Done on
   * it (#112).
   */
  readonly closesByAnswer: boolean
  /**
   * Told even outside service hours. Where it is false, an alert raised while the venue is closed
   * is dropped and never sent later (D120), so a kind that can be raised then and matters needs it.
   */
  readonly outsideServiceHours: boolean
  /**
   * A money alert (D122 §7): told outside service hours too, and repeated every 5 minutes until a
   * person closes it, so the day's close leaves it open and a closed venue never drops it.
   */
  readonly untilDone?: boolean
  /**
   * Told once, and never raised a second time: the day's close leaves it open. Either only a person's
   * Done closes it (an empty bill left to staff, #1465: until then a payment table may stay out of
   * use), or what it is about does (a refund the provider holds, #1398).
   */
  readonly keptPastDay?: boolean
}

const staffPush = (reminder: ReceiverRule['reminder'] = null): ReceiverRule => ({
  firstDelayMs: 0,
  minGapMs: MINUTE,
  reminder,
})
const venueGroup: ReceiverRule = { firstDelayMs: 0, minGapMs: 0, reminder: null }
const teamDigest = (): ReceiverRule => ({ firstDelayMs: 0, minGapMs: 10 * MINUTE, reminder: null })

/** How often a money alert is repeated until a person closes it (D122 §7). */
export const MONEY_REPEAT_MS = 5 * MINUTE

const moneyRepeat: NonNullable<ReceiverRule['reminder']> = {
  afterMs: MONEY_REPEAT_MS,
  max: Number.POSITIVE_INFINITY,
}

const NOBODY: KindRule = {
  permission: null,
  push: null,
  venueTelegram: null,
  team: null,
  back: false,
  backAfterMs: 0,
  closesItself: false,
  closesByAnswer: false,
  outsideServiceHours: false,
}

const staffMoney = (rule: Pick<KindRule, 'permission'> & Partial<KindRule>): KindRule => ({
  ...NOBODY,
  outsideServiceHours: true,
  untilDone: true,
  push: staffPush(moneyRepeat),
  venueTelegram: { ...venueGroup, reminder: moneyRepeat },
  team: teamDigest(),
  ...rule,
})

/** Money of a closed bill: rings those who hold the money alerts' own permission, until it is done. */
const ringsMoney: KindRule = {
  ...NOBODY,
  permission: 'payments.todo_see',
  outsideServiceHours: true,
  untilDone: true,
  push: { firstDelayMs: 0, minGapMs: 0, reminder: moneyRepeat, asks: MONEY_PUSH },
  team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
}

/** The same people told once, and Restro's team (D181's prepayment signals). */
const ringsMoneyOnce: KindRule = {
  ...NOBODY,
  permission: 'payments.todo_see',
  push: { firstDelayMs: 0, minGapMs: 0, reminder: null, asks: MONEY_PUSH },
  team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
}

/** The rule of every kind this ticket knows; {@link ruleOf} falls back by audience. */
export const ALERT_RULES: Readonly<Record<string, KindRule>> = {
  // Unconfirmed orders reach the ticked accounts grouped: the first after 10 s, then one push a
  // minute at most, with one reminder after 10 minutes if no one acted (D120).
  [ORDER_UNCONFIRMED_KIND]: {
    ...NOBODY,
    permission: 'calls.see',
    push: {
      firstDelayMs: 10_000,
      minGapMs: MINUTE,
      reminder: { afterMs: 10 * MINUTE, max: 1 },
    },
    venueTelegram: { ...venueGroup, firstDelayMs: 10_000 },
    team: teamDigest(),
  },
  // One alert when a venue pause starts and one when it ends; no reminder for staff, one after 60
  // minutes for owners, the Restro team hourly and 3 at most (D120).
  [PAUSED_KIND]: {
    ...NOBODY,
    permission: 'calls.see',
    listedOnly: true,
    push: staffPush({ afterMs: 60 * MINUTE, max: 1, asks: MONEY_PUSH }),
    venueTelegram: venueGroup,
    team: {
      firstDelayMs: 0,
      minGapMs: 0,
      reminder: { afterMs: 60 * MINUTE, max: 3 },
    },
    back: true,
    backAfterMs: 10 * MINUTE,
    closesItself: true,
  },
  [PRE_OPENING_KIND]: {
    ...NOBODY,
    permission: 'calls.see',
    push: staffPush(),
    venueTelegram: venueGroup,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // A menu that changed a lot (D191): told once to the ticked accounts, the venue's group and the
  // Restro team, at any hour, since a menu read runs outside service hours too and the menu is
  // already live. No reminder: it is a notice to check the menu, never a hold, and Done closes it.
  [MENU_CHANGED_A_LOT_KIND]: {
    ...NOBODY,
    permission: 'calls.see',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    venueTelegram: venueGroup,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // The floor's new and gone tables (#960): the people who tag tables, by push, at once and at any
  // hour (a reading runs whenever the POS is reachable), once; a person presses Done.
  [FLOOR_TABLES_NEW_KIND]: {
    ...NOBODY,
    permission: 'tables.payment_table',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  [FLOOR_TABLES_GONE_KIND]: {
    ...NOBODY,
    permission: 'tables.pos_tables',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // The Restro team only, from here to the code block. D118's trip on a phone that edits too fast.
  // Quiet while closed: the phone was already refused, and the Log keeps the trip.
  [ORDER_RATE_KIND]: { ...NOBODY, team: teamDigest() },
  // Quiet while closed: phones can't order then, so it is never raised (`send.ts`). At a table staff
  // opened by hand outside opening hours they can, and the venue is in service while it is open
  // (#1338); one that has opened no weekday always is (#1336).
  [ORDER_PACE_KIND]: { ...NOBODY, team: teamDigest() },
  // A connection paused for the third time in 30 minutes: at any hour (#1332). It is told once a
  // service day, so one dropped while the venue is closed would silence the evening's too.
  [CONNECTION_UNSTABLE_KIND]: { ...NOBODY, team: teamDigest(), outsideServiceHours: true },
  // An answer Restro can't read (#919): the team at once, once per pause, with no reminder. Nobody
  // at the venue can act on it (they get the pause's own alert), and only a fix to the connector
  // ends it. At any hour (#1332): the check before opening can find it hours ahead (the venue sets
  // how long, two hours by default), and that is the time there is to fix it.
  [CONNECTION_UNREADABLE_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Venues on one POS paused together (#920): the worker's own grouping decides when one is due (at
  // most one per 10 minutes per POS kind, and only when the count grew: `PAUSE_GROUP`), across the
  // venues whose rows hold them, so the planner adds no gap or reminder of its own. It is told at
  // any hour: a POS vendor's outage is the team's whatever the anchor venue's hours.
  [CONNECTIONS_PAUSED_TOGETHER_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Unstable paying: at any hour (#1332). Reservation prepayments are paid by day too, and it is
  // told once a service day, as an unstable connection is.
  [PAYING_UNSTABLE_KIND]: { ...NOBODY, team: teamDigest(), outsideServiceHours: true },
  // Quiet while closed: nothing raises it yet, so its hours are to be decided when something does.
  [TABLE_CODE_BLOCK_KIND]: { ...NOBODY, team: teamDigest() },
  // A payment that stays where it should not (#112): the team's digest, at any hour (#1328). A
  // prepayment can be paid and get stuck by day, while the club is closed, and an alert dropped
  // then is never sent later.
  [PAYMENT_STUCK_KIND]: { ...NOBODY, team: teamDigest(), outsideServiceHours: true },
  // A payment Restro can no longer find out about (D213). Told at once and at any hour: a venue
  // may remove Restro at the provider by day, while it is closed. Once, with no reminder: the
  // payment's row on the venue's list is what stays.
  [PAYMENT_OUTCOME_UNKNOWN_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Money that waits for the provider to accept Restro's access again (#1290): at once and at any
  // hour, once per payment, with no reminder. The 30 minutes have passed before it is raised.
  [PAYMENT_ACCESS_WAITING_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // A hold the provider refused over the guest's email (#915). No address our own boundary accepts
  // was refused when the provider's sandbox was measured with fifteen of them (#898), so this
  // should not happen at all; one occurrence means something changed where nobody would see it,
  // and which side changed is exactly what the reader has to go and find out. It is a signal to
  // look, never a task. The first message waits 5 minutes, so a burst of refusals is one message;
  // one an hour per venue after that is ample to notice a change. No reminder: nobody at a venue
  // can act on it and only a code change ends it, so a reminder would nag about our own defect.
  // At any hour (#1332): the DJ can open song requests outside the venue's service hours.
  [SONG_HOLD_EMAIL_REFUSED_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 5 * MINUTE, minGapMs: 60 * MINUTE, reminder: null },
    outsideServiceHours: true,
  },
  // A recovery phase failing for an organisation (#1050): the worker already waited 3 passes
  // (about 90 seconds) before raising it, so the team is told at once, at any hour (guests' money
  // may stay held at night as by day), and reminded hourly, 3 times at most, as a pause is: only a
  // fix of ours ends it, and nobody at a venue can act on it. It closes by itself on the phase's
  // first good pass, so nobody presses Done, and the team is then told it is resolved (#1060).
  [PAYMENT_RECOVERY_FAILING_KIND]: {
    ...NOBODY,
    team: {
      firstDelayMs: 0,
      minGapMs: 0,
      reminder: { afterMs: 60 * MINUTE, max: 3 },
    },
    closesItself: true,
    outsideServiceHours: true,
  },
  // A guest's report on his song request (#530): the ticked accounts and the venue's group are told
  // once, in service hours (D120), and the alert stays in the list until a reply closes it. No
  // reminder, and no time is promised to the guest anywhere (row 1.18).
  [SONG_REPORT_KIND]: {
    ...NOBODY,
    permission: 'songs.see',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    venueTelegram: venueGroup,
    closesByAnswer: true,
  },
  // A task at the till, not money at risk (#1465): told once to who answers alerts and never repeated.
  // The last guests pay as the venue closes, so it is told outside service hours too.
  [BILL_TO_CLOSE_KIND]: {
    ...NOBODY,
    permission: 'calls.see',
    push: staffPush(),
    venueTelegram: venueGroup,
    outsideServiceHours: true,
    keptPastDay: true,
  },
  // Tonight is told about stock (#80); a phone is not.
  [OUT_OF_STOCK_KIND]: { ...NOBODY, permission: 'calls.see' },
  // Money the staff must act on (#111): an unconfirmed close (asked again when the items are not
  // back, #153), stuck lines and a stopped payment. D122 §7 over D120: outside quiet hours too, and
  // repeated every 5 minutes until Done (the two questions until they are answered, never Done).
  [PAYMENT_UNCONFIRMED_KIND]: staffMoney({ permission: 'payments.todo_see', closesByAnswer: true }),
  [PAYMENT_LINES_NOT_BACK_KIND]: staffMoney({
    permission: 'payments.todo_see',
    closesByAnswer: true,
  }),
  [PAYMENT_STRANDED_KIND]: staffMoney({ permission: 'calls.see' }),
  [PAYMENT_CHECK_FAILED_KIND]: staffMoney({ permission: 'calls.see' }),
  // A capture that failed is the owners' (the money of a closed bill): pushed to them at once and
  // repeated as every money alert is; the Restro team is told once; not the venue's group. A hold
  // that ran out unanswered and a hold the provider would not release are told the same way (#112).
  [PAYMENT_CAPTURE_FAILED_KIND]: ringsMoney,
  [PAYMENT_HOLD_EXPIRED_KIND]: ringsMoney,
  // The refused release closes by itself when the bank drops the hold (`payment.expired`), and
  // those told it began are then told it is released (#1060); the owners may still press Done.
  [PAYMENT_RELEASE_REFUSED_KIND]: { ...ringsMoney, resolvedNotice: true },
  // Paying paused (#112) is told as an ordering pause is, to the ticked accounts (owners and
  // managers, D127 3.8) and the team; not the venue's group, since ordering goes on.
  [PAYING_PAUSED_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    push: staffPush({ afterMs: 60 * MINUTE, max: 1, asks: MONEY_PUSH }),
    team: {
      firstDelayMs: 0,
      minGapMs: 0,
      reminder: { afterMs: 60 * MINUTE, max: 3 },
    },
    back: true,
    backAfterMs: 10 * MINUTE,
    closesItself: true,
  },
  // Lost access to the venue's payment account (#109; D125 2.4): paying is paused, so owners and
  // managers (who hold `payments.todo_see`) are pushed at once and the owners are reminded after an
  // hour; the venue's group and the Restro team are told once. Its words carry no amounts.
  // A refund and a dispute are paperwork with a deadline in days, never minutes (decision log
  // 5.3, 5.11): the venue's group is told once, with no reminder. The alert closes when the storno
  // is answered or the dispute closes; the day's close may clear one nobody closed, since the to-do
  // itself is read from the payment records (#162). A refund outside Restro is also pushed once to
  // the owners, with its amount, at any hour (#503): a refund nobody at the venue made must not wait
  // for the next opening. Which alert pushes, and which tells the group, is the alert's own
  // (`quietReceivers`).
  [PAYMENT_REFUNDED_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    outsideServiceHours: true,
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null, asks: MONEY_PUSH },
    venueTelegram: venueGroup,
  },
  // A refund held for a day (#1398): a push to the people who see a failed refund among their to-dos,
  // once. The group is not told: there is nothing to do at the till. A balance is no matter for the
  // night, so nothing is sent outside service hours; the alert stays open until the refund is made or
  // failed.
  [PAYMENT_REFUND_HELD_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null, asks: MONEY_PUSH },
    keptPastDay: true,
  },
  // A refund that failed after the provider listed it, and the same money refunded twice (#1412): told
  // as the one held for a day, and as little for the till.
  [PAYMENT_REFUND_FAILED_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null, asks: MONEY_PUSH },
    keptPastDay: true,
  },
  [PAYMENT_REFUND_TWICE_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    push: { firstDelayMs: 0, minGapMs: 0, reminder: null, asks: MONEY_PUSH },
    keptPastDay: true,
  },
  // The alarm and the stray-refund stop over Restro's own refunds (148). Not money alerts of D122 §7
  // (those seven are about one card payment): they are told as a pause of paying is, to the ticked
  // accounts (owners and managers hold `payments.todo_see`) and the team once, with a reminder to the
  // owners after an hour. The stop closes when Restro's team switches the route on, and is told at
  // any hour (#503): the nightly read may find the stray refund after closing, and the stop is then
  // the owners' only push about it (the refund's own alert stays quiet, `quietReceivers`).
  [PAYMENT_REFUND_ALARM_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    push: staffPush({ afterMs: 60 * MINUTE, max: 1, asks: MONEY_PUSH }),
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
  },
  [PAYMENT_REFUND_ROUTE_OFF_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    closesItself: true,
    // Switched back on by Restro's team only: the owners told "off" are told "back on" (#1081).
    resolvedByRestro: true,
    outsideServiceHours: true,
    push: staffPush({ afterMs: 60 * MINUTE, max: 1, asks: MONEY_PUSH }),
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
  },
  // A prepayment taken off a bill (D181) that the closed bill does not prove, or that was refunded
  // in the provider's dashboard or disputed by the guest's bank meanwhile: a signal for the owners
  // to look, pushed to them once, and the team once. None blocks anything; a person presses Done
  // once they have looked.
  [PREPAYMENT_DEDUCTION_UNPROVEN_KIND]: ringsMoneyOnce,
  [PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND]: ringsMoneyOnce,
  [PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND]: ringsMoneyOnce,
  [PAYMENT_DISPUTED_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    venueTelegram: venueGroup,
  },
  [PAYMENT_ACCOUNT_LOST_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    // It is a pause of paying: it ends when the reconnection lifts it, so nobody presses Done and the
    // day's close leaves it open (#162).
    closesItself: true,
    push: staffPush({ afterMs: 60 * MINUTE, max: 1, asks: MONEY_PUSH }),
    venueTelegram: venueGroup,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
  },
  // A refused access (#1290): the venue is told as for a lost account. The team has its own alert,
  // with the reads' answers, so this one does not reach it. Both end when the access works again.
  [PAYMENT_ACCESS_REFUSED_KIND]: {
    ...NOBODY,
    permission: 'payments.todo_see',
    closesItself: true,
    push: staffPush({ afterMs: 60 * MINUTE, max: 1, asks: MONEY_PUSH }),
    venueTelegram: venueGroup,
  },
  // At once and at any hour: a booking's payment is refused by day too, while the venue is closed.
  [PAYMENT_ACCESS_REFUSED_TEAM_KIND]: {
    ...NOBODY,
    closesItself: true,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  [PAYMENT_KEY_REFUSED_KIND]: {
    ...NOBODY,
    closesItself: true,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Nothing is paused and nothing here can see it mended, so the day's close clears it.
  [PAYMENT_PERMISSION_MISSING_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Nothing here can mend the record, so the day's close clears it.
  [PAYMENT_RECORD_UNREADABLE_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Nothing is paused: a good answer to the call closes it with no message, the day's close too.
  [PAYMENT_CALL_REFUSED_KIND]: {
    ...NOBODY,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
  // Open until the key is taken again, whatever the day: refunds wait for it.
  [PAYMENT_REFUND_KEY_REFUSED_KIND]: {
    ...NOBODY,
    closesItself: true,
    team: { firstDelayMs: 0, minGapMs: 0, reminder: null },
    outsideServiceHours: true,
  },
}

/**
 * The receivers one alert is kept from although its kind's rule names them (#503): a refund's push
 * goes to the owners only for a refund outside Restro (`outsideRestro`), and not when another alert
 * already told them of it (`ownersToldBy`: the stray refund's stop, so the owners get one alert, not
 * two). Restro's own refunds stay silent there, as before. The venue's group, whose
 * words ask for a storno, is not told of a refund that owes none (`noReceipt`, #1290), nor of one the
 * provider still holds (`held`, #1398): it is told once the refund is made. A pause is
 * kept from the people of a venue whose Ordering is off now (#1339), "back" included, and never from
 * Restro's team. An alert that closed because nothing works again (`closedQuietly`: the account its
 * pause was about is over, or takes no cards; #1290) is kept from everyone, so no "back" goes out.
 * So is one that closed because another of its kind took its place, where the kind tells its end
 * (`raiseInstead`, #1516): what it was about is not over.
 * One whose end another alert tells some receivers (`quietFor`, #1290) is kept from those.
 * Every other alert keeps its kind's rule.
 */
export function quietReceivers(
  kind: string,
  details: Readonly<Record<string, unknown>>,
  modules: Pick<VenueModules, 'ordering'>,
): readonly ('push' | 'venueTelegram' | 'team')[] {
  if (details.closedQuietly === true) return ['push', 'venueTelegram', 'team']
  const { quietFor } = details
  if (Array.isArray(quietFor) && quietFor.length > 0) {
    return (['push', 'venueTelegram', 'team'] as const).filter((to) => quietFor.includes(to))
  }
  if (kind === PAUSED_KIND) return modules.ordering ? [] : ['push', 'venueTelegram']
  if (kind !== PAYMENT_REFUNDED_KIND) return []
  const pushed = details.outsideRestro === true && details.ownersToldBy === undefined
  return [
    ...(pushed ? [] : (['push'] as const)),
    ...(details.noReceipt === true || details.held === true ? (['venueTelegram'] as const) : []),
  ]
}

/** The rule of a kind; one this ticket does not know follows its audience (venue, or Restro's team). */
export function ruleOf(kind: string, audience: 'venue' | 'restro'): KindRule {
  const known = Object.hasOwn(ALERT_RULES, kind) ? ALERT_RULES[kind] : undefined
  if (known !== undefined) return known
  return audience === 'restro'
    ? { ...NOBODY, team: teamDigest() }
    : {
        ...NOBODY,
        permission: 'calls.see',
        push: staffPush(),
        venueTelegram: venueGroup,
        team: teamDigest(),
      }
}

/**
 * The permission an alert is for, by its kind; null for one only Restro's team is told of. Every
 * reader decides by this, never by the row: what a row says (`alerts.permission`) is what its kind
 * asked when it was raised, in the words of before the new list.
 */
export function alertPermission(kind: string, audience: 'venue' | 'restro'): VenueKey | null {
  return audience === 'restro' ? null : ruleOf(kind, audience).permission
}

/** The venue's service hours on the service day of an instant. */
export interface ServiceHoursWindow {
  /** The service day (`YYYY-MM-DD`). */
  readonly date: string
  /**
   * When the day's service opens and closes. Null on a day the venue is closed (`inService` is then
   * false) and at a venue that has opened no weekday (`inService` is then true): it has no opening
   * and no closing, and none is made up.
   */
  readonly opensAt: Date | null
  readonly closesAt: Date | null
  /**
   * True from opening up to closing; at every hour for a venue that has opened no weekday, whose
   * bills are still paid and songs still asked for at any hour (#1336); and while a table staff
   * opened outside opening hours is open, whose phones may order (#1338).
   */
  readonly inService: boolean
}

/**
 * The service hours of the service day `now` falls on (D45: a night belongs to the evening it
 * started), in the venue's time zone and against the end of its service day. A venue that has opened
 * no weekday has nothing outside its service hours: always in service, with no times.
 *
 * `openedOutsideHours`: the venue has an open table that staff opened outside opening hours. Its
 * alerts are then sent as in service hours; the day's times stay the hours' own.
 */
export function serviceHoursWindow(
  settings: OrderingSettings,
  timeZone: string,
  dayEndsAt: string,
  now: Date,
  openedOutsideHours = false,
): ServiceHoursWindow {
  const date = serviceDate(now, timeZone, dayEndsAt)
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const weekday = WEEKDAYS[(new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7]
  const hours = settings.serviceHours[weekday as (typeof WEEKDAYS)[number]]
  if (hours === null) {
    const inService = openedOutsideHours || !hoursConfigured(settings.serviceHours)
    return { date, opensAt: null, closesAt: null, inService }
  }
  const opensAt = localInstant(date, hours.opens, timeZone, dayEndsAt)
  const closesAt = localInstant(date, hours.closes, timeZone, dayEndsAt)
  return {
    date,
    opensAt,
    closesAt,
    inService:
      openedOutsideHours ||
      (opensAt.getTime() <= now.getTime() && now.getTime() < closesAt.getTime()),
  }
}
