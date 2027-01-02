// The words of an alert on a phone or in Telegram (D120 "Alerts reach everyone"; ticket #83), and
// the bot's short answers to a press of Done. Plain text, no notes and no guest data: an alert's
// details already hold none, and only the fields named here are ever read from them.
//
// The words follow the venue's home language (`homeLanguage`: the one it was created with, not its
// menu's main one, D218): Bulgarian for `bg_BG`, English for any other.
// Like the shell's `strings.ts`, the two tables live here, pure, with no next-intl. The Bulgarian
// terms are the ones Martin approved for Tonight (docs/deliverables/2026-10-21-tonight-screen-1-plan.md
// §9, §11: «изпратена поръчка», «гостуване», «чака вас», «отворена за телефони») and GLOSSARY.md;
// the rest are listed in the pull request for Martin to confirm.
//
// Pure: the worker gives it the venue's name, the table's label and the POS's name (`{source}`, D82).
//
// Who reads it can change the words (#503): an owner's push about a refund outside Restro carries its
// amount and time; the venue's Telegram group and Restro's team chat never see an amount (decision
// log 5.8). Nothing here says who made a refund: Restro's software cannot know (the three limits of
// #503), so the words stay calm and leave it to the owner.

import { CURRENCIES, type Currency, formatMoney } from '../money'
import { type PauseCause, pauseCauseOf } from '../pause-causes'
import { wallClock } from '../service-day'
import type { Receiver, Step } from './alert-delivery'
import { RECOVERY_PHASES, type RecoveryPhase, somethingToCollect } from './alert-rules'
import { type ChargedCard, checkFailedCase, type LateCase } from './check-failed'
import { type GroupReason, groupReasonOf } from './pause-group'

/** The two pilot languages. */
export type AlertLocale = 'bg' | 'en'

/**
 * The language a venue's alerts are worded in: Bulgarian for `bg_BG`, English for any other. Give
 * it the venue's `homeLanguage`, never `default_locale`: that one is the menu's (D218).
 */
export function alertLocale(homeLanguage: string | null | undefined): AlertLocale {
  return homeLanguage === 'bg_BG' ? 'bg' : 'en'
}

/** A message: a short title, and the details under it (possibly empty). */
export interface AlertMessage {
  readonly title: string
  readonly body: string
}

/** What the words need to know beyond the alert itself. */
export interface MessageContext {
  readonly locale: AlertLocale
  readonly venueName: string
  /** The alert's table as {@link tableLabel} words it, or null. */
  readonly tableLabel: string | null
  /** The POS's name for staff (D82). */
  readonly source: string
  /** The payment provider's name for `{provider}` (#222), or null where it is not known. */
  readonly provider?: string | null
  /** The venue's time zone, for a time in the words (#503); without it no time is said. */
  readonly timeZone?: string
}

/** The alert as the words read it. */
export interface AlertWords {
  readonly kind: string
  readonly details: Readonly<Record<string, unknown>>
  /** `payment_check_failed` only: a card of its payment was charged (`paymentsWithChargedCard`). */
  readonly cardCharged?: ChargedCard | undefined
  /** `payment_check_failed` only: the provider said so later (`chargedAfterNotCharged`, #1529). */
  readonly chargedLate?: LateCase | undefined
}

/** What the group's message ends with when the day's close cleared the alert (#162). */
export function clearedLine(locale: AlertLocale = 'en'): string {
  return TABLES[locale].clearedAtNightEnd
}

/** What the bot says back to a person who pressed Done. */
export type TelegramAnswer =
  | 'not_an_alert'
  | 'no_venue'
  | 'not_linked'
  | 'denied'
  | 'cannot'
  | 'already'
  | 'done'
  | 'failed'

/** What of a payment waits for the provider's access (`payment_access_waiting`, #1290). */
type AccessWaitStep = 'hold' | 'capture' | 'release' | 'refund'

function accessWaitStep(step: unknown): AccessWaitStep {
  return step === 'hold' || step === 'release' || step === 'refund' ? step : 'capture'
}

/** What one read answered (#1290): the provider's code or status, null for no answer. */
interface ReadAnswer {
  readonly answer: string | null
  readonly requestId: string | null
}

/** `account_invalid (req_1)`: the read's answer in its sentence, or the words for none. */
function readAnswer(read: ReadAnswer, none: string): string {
  return `${read.answer ?? none}${read.requestId === null ? '' : ` (${read.requestId})`}`
}

/** The words of one language. */
interface Strings {
  readonly table: (label: string | null) => string
  readonly unconfirmedTitle: (table: string) => string
  readonly unconfirmedBody: (items: string, reference: string | null, source: string) => string
  readonly paused: (where: string) => string
  readonly stillPaused: (where: string) => string
  /** Under the paused title, for the venue's people: what happened and who must act (#921). */
  readonly pausedBody: Readonly<Record<PauseCause | 'other', (source: string) => string>>
  readonly back: (where: string) => string
  readonly preOpening: (venue: string, source: string) => string
  /** D191: a complete menu read was published as received; counts only, never an item. */
  readonly menuChangedALot: (venue: string, source: string, hidden: number, added: number) => string
  readonly menuChangedALotBody: string
  /**
   * #960: a floor reading's new tables and gone tables, counts only, never a table. The words are
   * the web app's `tables.newTables` and `tables.gone.line` (a test pins them equal), after the
   * venue's name.
   */
  readonly floorTablesNew: (venue: string, source: string, count: number) => string
  readonly floorTablesGone: (venue: string, source: string, count: number) => string
  readonly pace: (venue: string, table: string) => string
  readonly rate: (venue: string, table: string) => string
  readonly unstable: (venue: string, source: string) => string
  /** Restro's team only (#919): the venue's name and the POS's, nothing else of the venue. */
  readonly unreadable: (venue: string, source: string) => string
  /**
   * Restro's team only (#920): venues on one POS paused together. No venue's name: the count, the
   * POS's name and the window, with the shared reason's words (`groupReasons`) or the neutral ones.
   */
  readonly pausedTogether: (n: number, source: string, minutes: number, reason: string) => string
  /** The reason most of the group's pauses share, in #918's words (the failure's, the cause's). */
  readonly groupReasons: Readonly<Record<GroupReason, (source: string) => string>>
  /** The words when no reason is shared by most of the pauses. */
  readonly groupReasonNone: string
  readonly codeBlock: (venue: string) => string
  readonly outOfStock: (source: string, item: string | null) => string
  readonly paymentUnconfirmed: (table: string) => string
  readonly paymentUnconfirmedBody: (source: string) => string
  /** Only some of the cards were charged, and something is still to be collected (#1290). */
  readonly paymentPartPaid: (table: string) => string
  readonly paymentPartPaidBody: (source: string) => string
  /** A pay-first sent order whose entry is not known: is it on its payment table? (#113, #115) */
  readonly paymentUnconfirmedTillBody: (source: string) => string
  readonly paymentLinesNotBack: (table: string) => string
  readonly paymentLinesNotBackBody: (source: string) => string
  readonly paymentCheckFailed: (table: string) => string
  readonly paymentCheckFailedBody: string
  /** The same, where a card of the payment was charged (#1516). */
  readonly paymentCheckFailedChargedBody: string
  /** The same, where paying in the app no longer works (#1529). */
  readonly paymentCheckFailedChargedPosBody: (source: string) => string
  /** The provider said only after the payment ended that its card was charged (#1529). */
  readonly paymentCheckFailedLateBody: (provider: string) => string
  /** The same of a shared payment (#1290), with a title of its own. */
  readonly paymentChargedLateShared: (table: string) => string
  readonly paymentChargedLateSharedBody: (provider: string | null, source: string) => string
  readonly paymentStranded: (table: string) => string
  readonly paymentStrandedBody: (source: string) => string
  /** The same, where nobody knows if the card was charged (D213). */
  readonly paymentStrandedUnknownBody: (source: string) => string
  /** An empty bill staff close at the till (#1465). */
  readonly billToClose: (table: string, source: string) => string
  readonly billToCloseBody: string
  /** The same, for the empty bill a stopped payment left on its payment table. */
  readonly billToCloseStoppedBody: string
  readonly paymentCaptureFailed: (venue: string, table: string) => string
  readonly paymentCaptureFailedBody: (source: string) => string
  /** The same where the capture comes before the close (D202): the bill is still open (#1290). */
  readonly orderCaptureFailed: (venue: string, table: string) => string
  readonly orderCaptureFailedBody: (source: string) => string
  /** The same where nobody knows if the card was charged (#1290). */
  readonly paymentCaptureUnknown: (venue: string, table: string) => string
  readonly paymentCaptureUnknownBody: (provider: string) => string
  /** A payment that ended because the provider refused Restro's access (#1290). */
  readonly paymentAccessRefused: (venue: string, table: string) => string
  readonly paymentAccessRefusedBody: (provider: string, source: string) => string
  readonly paymentReleaseRefused: (venue: string, table: string) => string
  readonly paymentReleaseRefusedBody: string
  readonly paymentReleaseRefusedCapturedBody: string
  /** The refused cancel is over after all, and the alert closed by itself (#1060, #1215). */
  readonly paymentReleaseReleased: (venue: string, table: string) => string
  readonly paymentHoldExpired: (venue: string, table: string) => string
  readonly paymentHoldExpiredBody: (source: string) => string
  readonly payingPaused: (venue: string) => string
  readonly payingStillPaused: (venue: string) => string
  readonly payingBack: (venue: string) => string
  readonly payingPausedBody: (source: string) => string
  readonly payingUnstable: (venue: string) => string
  readonly paymentStuck: (venue: string, table: string) => string
  /** The same of a song request's payment (#1214), by the fault its code names. */
  readonly songPaymentStuck: Readonly<Record<SongStuckFault, (venue: string) => string>>
  /** The payment's last call and its answer, as codes, for Restro's team (#1290). */
  readonly lastCall: (call: string, answer: string) => string
  /** A payment nobody knows the end of, for Restro's team (D213): no amount, and no song's name. */
  readonly paymentOutcomeUnknown: (venue: string, table: string) => string
  readonly songOutcomeUnknown: (venue: string) => string
  /** The same of a booking's prepayment (D214), which has no table. */
  readonly prepaymentOutcomeUnknown: (venue: string) => string
  readonly paymentOutcomeUnknownBody: string
  /** A step that waits for the provider's access, for Restro's team (#1290): no amount. */
  readonly accessWaiting: (venue: string, step: AccessWaitStep) => string
  readonly accessWaitingBody: (
    provider: string,
    paymentId: string,
    requestId: string | null,
  ) => string
  /** A refund with no final answer, for Restro's team (#1290): no amount. */
  readonly refundUnansweredBody: (provider: string, paymentId: string) => string
  /** The provider holds the refund, and Restro could not record it (#1290). */
  readonly refundUnsavedBody: (provider: string, paymentId: string) => string
  /** A sent refund that was never read back for a day, for Restro's team (#1290): no amount. */
  readonly refundUnread: (venue: string) => string
  readonly refundUnreadBody: (provider: string, paymentId: string, sentAt: string) => string
  readonly prepaymentCaptureFailed: (venue: string) => string
  readonly prepaymentCaptureFailedBody: string
  readonly prepaymentStuck: (venue: string) => string
  readonly paymentAccountLost: (venue: string) => string
  readonly paymentAccountLostBody: (
    reason: 'access_removed' | 'account_restricted' | 'account_closed',
    provider: string,
    source: string,
  ) => string
  /** The provider refuses Restro's access to the venue's account (#1290): for the venue. */
  readonly accessRefusedBody: (provider: string, source: string) => string
  /** The same for Restro's team, with what the reads answered: the provider's own codes. */
  readonly accessRefusedTeam: (venue: string, provider: string) => string
  readonly accessRefusedTeamBody: (control: ReadAnswer, acting: ReadAnswer) => string
  /** The provider refuses Restro's own key (#1290): Restro's team, once for every venue. */
  readonly keyRefused: (provider: string) => string
  readonly keyRefusedBody: (venueCount: number, venues: string, requestId: string | null) => string
  /** The provider takes Restro's key again: said once, whatever state the alert's venue is in. */
  readonly keyAccepted: (provider: string) => string
  readonly keyAcceptedBody: (provider: string) => string
  /** One call refused three times running (#1290): Restro's team; nothing is paused. */
  readonly callRefused: (venue: string, provider: string) => string
  readonly callRefusedBody: (call: string, code: string | null, requestId: string | null) => string
  /** The provider refuses the key Restro refunds with (#1290): Restro's team, and its end. */
  readonly refundKeyRefused: (provider: string) => string
  readonly refundKeyRefusedBody: (venue: string, requestId: string | null) => string
  readonly refundKeyAccepted: (provider: string) => string
  readonly refundKeyAcceptedBody: string
  /** Restro's key may not make one call (#1290): Restro's team; nothing is paused. */
  readonly permissionMissing: (provider: string) => string
  readonly permissionMissingBody: (call: string, venue: string, requestId: string | null) => string
  /** The record of an account used before cannot be read (#1290): Restro's team; it is kept. */
  readonly recordUnreadable: (venue: string) => string
  readonly recordUnreadableBody: string
  /** Paying came back by itself after the account was lost (#1060): a reading found it working. */
  readonly paymentAccountBack: (venue: string) => string
  /** The night's refunds Restro sent passed the alarm (148): no amount in the text. */
  readonly refundAlarm: (venue: string) => string
  readonly refundAlarmBody: string
  /** A guest reported a problem with his song request (#530): no reason, no name, no words. */
  readonly songReport: (venue: string) => string
  readonly songReportBody: string
  /**
   * The provider refused a song request's hold over the email the guest left (#915; D189 point
   * 1a). Restro's team alone reads it. The words name the address as what was refused without ever
   * carrying one, and claim no cause for the refusal: Restro's own check accepted that address, so
   * which side changed is unknown and the reader has to go and find out. No address and no refusal
   * detail reaches them (D189 point 8).
   */
  readonly songHoldEmailRefused: (venue: string) => string
  readonly songHoldEmailRefusedBody: string
  /**
   * One phase of the payment recovery failed for an organisation on 3 passes in a row (#1050).
   * Restro's team alone reads it. The venue is the one its row sits on, named so the reader can
   * find the organisation; `failure` is the error types and SQLSTATE codes, never a message.
   */
  readonly recoveryFailing: (venue: string, phase: string | null) => string
  readonly recoveryFailingBody: (failure: string) => string
  readonly recoveryPhases: Readonly<Record<RecoveryPhase, string>>
  /** The same organisation's recovery works again: the alert closed by itself (#1060). */
  readonly recoveryRecovered: (venue: string, phase: string | null) => string
  /**
   * Restro's own refunds were stopped at the venue (148): a refund with Restro's mark and no row of
   * ours was made. Restro's team switches them back on after checking (#503); staff refund in the
   * provider's dashboard meanwhile. The owners' push names the refund's amount and time.
   */
  readonly refundRouteOff: (venue: string) => string
  /** Restro's team switched Restro's refunds back on (#1081): the owners told "off" hear it. */
  readonly refundRouteBack: (venue: string) => string
  readonly refundRouteOffBody: (provider: string, refund: RefundWords | null) => string
  /**
   * A bill closed with a party's prepayment taken off (D181) does not show that discount for
   * exactly the prepayment: the owners check the receipt. No amount in the text.
   */
  readonly deductionUnproven: (venue: string, table: string) => string
  readonly deductionUnprovenBody: (source: string) => string
  /** A booking's prepayment refunded in the provider while a card payment takes it off a bill. */
  readonly refundedWhileDeducted: (venue: string, table: string) => string
  readonly refundedWhileDeductedBody: (provider: string) => string
  /** A card dispute on a booking's prepayment while a card payment takes it off a bill (#656). */
  readonly disputedWhileDeducted: (venue: string, table: string) => string
  readonly disputedWhileDeductedBody: (provider: string) => string
  /** A refund the provider shows (#222): the group is told, with no amount. */
  readonly paymentRefunded: (table: string, provider: string, source: string) => string
  /** The same about a booking's prepayment (#584), which has no table: no word assumes one. */
  readonly prepaymentRefunded: (provider: string, source: string) => string
  /** Both again where nobody knew whether a receipt was printed (#1290): the storno is only for one. */
  readonly paymentRefundedReceiptNotKnown: (
    table: string,
    provider: string,
    source: string,
  ) => string
  readonly prepaymentRefundedReceiptNotKnown: (provider: string, source: string) => string
  /**
   * The same about a song request's payment (#796), which has no table and no receipt of the POS
   * (`docs/deliverables/2026-12-03-fiscal-rules-in-app-payments.md` Q4): no storno is asked.
   */
  readonly songPaymentRefunded: (provider: string) => string
  /** A refund outside Restro, to the owners (#503): its amount and when Restro saw it. */
  readonly refundOutsideTitle: (venue: string, provider: string, refund: RefundWords) => string
  readonly refundOutsideBody: (refund: RefundWords) => string
  /** A refund the provider has held for a day (#1398). */
  readonly refundHeld: (venue: string) => string
  readonly refundHeldBody: (provider: string, paymentId: string) => string
  /** A card dispute (#222): the table and the payment's day, with no amount. */
  readonly paymentDisputed: (table: string, date: string) => string
  /**
   * The same about a booking's prepayment (#656), which has no table and no evidence page: the
   * booking's night, where to answer, and that the booking shows by when.
   */
  readonly prepaymentDisputed: (date: string, provider: string) => string
  /**
   * A booking's prepayment the provider reported charged after it had ended (#1290): the booking's
   * night; then what to do with the money, which is refunded only where it was paid twice or the
   * booking is deleted.
   */
  readonly prepaymentChargedLate: (venue: string, date: string) => string
  readonly prepaymentChargedLateBody: (provider: string) => string
  readonly prepaymentChargedLateTwiceBody: (provider: string) => string
  readonly prepaymentChargedLateDeletedBody: (provider: string) => string
  /** The same about a song request's payment (#796): no table, no evidence page; answer there. */
  readonly songPaymentDisputed: (date: string, provider: string) => string
  /** `{provider}` where the provider's name is not known. */
  readonly providerNone: string
  /** A calendar day (`YYYY-MM-DD`) as the language writes it. */
  readonly day: (date: string) => string
  readonly reminder: (title: string) => string
  readonly digest: (count: number, venue: string) => string
  readonly done: (who: string, time: string) => string
  /** Restro's team after `done`'s "by", instead of the person's name (D211). */
  readonly restroTeam: string
  readonly clearedAtNightEnd: string
  readonly doneButton: string
  readonly answers: Readonly<Record<TelegramAnswer, string>>
}

const joinedParts = (parts: readonly string[]) => parts.filter((part) => part !== '').join(', ')

/** A refund in an owner's words: its amount, the time on the venue's clocks, and how it was found. */
interface RefundWords {
  readonly amount: string
  /** `02:00`, or null where the time is not known. */
  readonly time: string | null
  /** Found by the nightly backup read, not by a notice: the time is when that read saw it. */
  readonly nightly: boolean
  /** The provider holds it (#1398): it was started, and is not made. */
  readonly held: boolean
}

const EN: Strings = {
  table: (label) => (label === null ? 'A table' : `Table ${label}`),
  unconfirmedTitle: (table) => `${table}: an order couldn’t be confirmed`,
  unconfirmedBody: (items, reference, source) =>
    `${joinedParts([items, reference === null ? '' : `ref ${reference}`])}. Check the bill in ${source}.`,
  paused: (where) => `Ordering is paused at ${where}`,
  stillPaused: (where) => `Ordering is still paused at ${where}`,
  pausedBody: {
    pos_unreachable: (source) =>
      `Restro can’t reach ${source}. Ordering resumes by itself when the connection is back. You don’t need to do anything.`,
    unconfirmed_orders: (source) =>
      `Orders couldn’t be confirmed in ${source}. Check those orders in the Log. Ordering resumes by itself when ${source} answers again.`,
    training_mode: (source) =>
      `${source} is in training mode. Switch training mode off in ${source}; ordering resumes by itself.`,
    fiscal_device: (source) =>
      `${source}’s fiscal device isn’t working. Fix the fiscal device; ordering resumes by itself.`,
    credentials: (source) =>
      `${source} refused Restro’s login. Someone whose role includes connecting a POS should check Restro’s user in ${source} and its password under Settings → Integrations; ordering resumes by itself.`,
    no_rights: (source) =>
      `Restro’s user in ${source} lacks a right it needs. Whoever manages the users in ${source} should check its rights there; ordering resumes by itself.`,
    cash_desk_missing: (source) =>
      `Restro’s cash desk is missing in ${source}. Whoever manages the settings of ${source} should set it up again there; ordering resumes by itself.`,
    period_closed: (source) =>
      `The day is closed in ${source}. Open the new day in ${source}; ordering resumes by itself.`,
    pos_answer_unreadable: (source) =>
      `Restro can’t read ${source}’s answers. Restro’s team has been told; ordering resumes by itself once they fix it. You don’t need to do anything.`,
    other: (source) => `There is a problem with ${source}. Restro’s team has been told.`,
  },
  back: (where) => `Ordering is back at ${where}`,
  preOpening: (venue, source) => `${venue} can’t open: Restro can’t work with ${source}`,
  menuChangedALot: (venue, source, hidden, added) =>
    `${venue}: the menu from ${source} changed a lot (${hidden} ${hidden === 1 ? 'item' : 'items'} gone, ${added} new)`,
  menuChangedALotBody:
    'Restro took the new menu and kept the venue’s own changes on the items still in it. Check it in the Studio.',
  floorTablesNew: (venue, source, count) =>
    count === 1
      ? `${venue}: 1 new table in ${source}. Tag it in the Table manager.`
      : `${venue}: ${count} new tables in ${source}. Tag them in the Table manager.`,
  floorTablesGone: (venue, source, count) =>
    count === 1
      ? `${venue}: 1 table is gone from ${source}. Restro keeps it for at least 7 days in case it comes back.`
      : `${venue}: ${count} tables are gone from ${source}. Restro keeps them for at least 7 days in case they come back.`,
  pace: (venue, table) => `${venue}: ${table} hit the order pace limit`,
  rate: (venue, table) => `${venue}: ${table} changed its order too fast`,
  unstable: (venue, source) => `${venue}: the connection to ${source} is unstable`,
  unreadable: (venue, source) =>
    `${venue}: Restro can’t read ${source}’s answers. Check the connector.`,
  pausedTogether: (n, source, minutes, reason) =>
    `${n} connections to ${source} paused ordering within ${minutes} minutes. Shared reason: ${reason}.`,
  groupReasons: {
    timeout: (source) => `${source} did not answer in time`,
    connect: (source) => `${source} could not be reached`,
    http_5xx: (source) => `${source} answered with an error`,
    http_4xx: (source) => `${source} did not accept Restro’s request`,
    degraded: (source) => `${source} reports that it is not working fully`,
    slow: (source) => `${source} answered too slowly`,
    unparseable: (source) => `${source}’s answer could not be read`,
    refused: (source) => `${source} refused the request`,
    training_mode: (source) => `${source} is in training mode`,
    fiscal_device: (source) => `${source}’s fiscal device isn’t working`,
    credentials: (source) => `${source} refused Restro’s login`,
    no_rights: (source) => `Restro’s user in ${source} lacks a right it needs`,
    cash_desk_missing: (source) => `Restro’s cash desk is missing in ${source}`,
    period_closed: (source) => `the day is closed in ${source}`,
    pos_answer_unreadable: (source) => `Restro can’t read ${source}’s answers`,
  },
  groupReasonNone: 'none, the reasons differ',
  codeBlock: (venue) => `${venue}: a network was blocked after too many wrong table codes`,
  outOfStock: (source, item) =>
    `Out of stock in ${source}: ${item ?? 'an item'}. Hidden from the guest menu.`,
  paymentUnconfirmed: (table) => `${table}: a card payment is unconfirmed`,
  paymentUnconfirmedBody: (source) =>
    `Check in ${source} whether its receipt printed, then answer in Restro.`,
  paymentPartPaid: (table) => `${table}: part paid by card, the rest is still owed`,
  paymentPartPaidBody: (source) =>
    `Take the rest if it isn’t paid yet, close the bill in ${source}, then answer in Restro.`,
  paymentUnconfirmedTillBody: (source) =>
    `Check in ${source} whether the order is on its payment table, then answer in Restro.`,
  paymentLinesNotBack: (table) => `${table}: a card payment’s items are not back on the table`,
  paymentLinesNotBackBody: (source) =>
    `The bill may have closed after all. Check again in ${source} whether its receipt printed, then answer in Restro.`,
  paymentCheckFailed: (table) => `${table}: a card payment was stopped before closing`,
  paymentCheckFailedBody:
    'The bill changed, its payment table was busy or the card was refused, so it stopped before it closed. The card was not charged.',
  paymentCheckFailedChargedBody:
    'The bill changed, its payment table was busy or a card was refused, so it stopped before it closed. At least one card was already charged. Restro sends a full refund to each charged card.',
  paymentCheckFailedChargedPosBody: (source) =>
    `At least one card was already charged. Restro will try to refund each charged card in full. Take the payment in ${source}.`,
  paymentCheckFailedLateBody: (provider) =>
    `${provider} said later that the card was charged. Restro won’t refund it. Someone who may follow up payments needs to refund the whole card payment through ${provider}.`,
  paymentChargedLateShared: (table) => `${table}: a card was charged after a stopped payment`,
  paymentChargedLateSharedBody: (provider, source) =>
    `${provider ?? 'The payment provider'} said later that at least one card in this shared payment was charged. Restro won’t refund it. Someone who may follow up payments needs to check at ${provider ?? 'the payment provider'} which cards, and refund each of them in full there. The bill is paid in ${source}, if it hasn’t been already.`,
  paymentStranded: (table) => `${table}: check where a card payment’s items are`,
  paymentStrandedBody: (source) =>
    `If they aren’t on the guests’ table in ${source}, move them back.`,
  paymentStrandedUnknownBody: (source) =>
    `The card may already have been charged. Before taking payment again, ask someone whose role includes answering payment questions. The payment table stays busy until it is cleared in ${source}.`,
  billToClose: (table, source) => `${table}: close the empty bill in ${source}`,
  billToCloseBody: 'Nothing is left on it, but Restro can’t close it itself.',
  billToCloseStoppedBody:
    'A payment was stopped and its items are back on the guests’ table. Restro can’t close this bill itself. Until it’s closed, this payment table can’t take another payment.',
  paymentCaptureFailed: (venue, table) =>
    `${venue}: a closed bill’s card payment couldn’t be taken (${table})`,
  paymentCaptureFailedBody: (source) =>
    `The bill is closed in ${source}, but the card was not charged.`,
  orderCaptureFailed: (venue, table) =>
    `${venue}: an order’s card payment couldn’t be taken (${table})`,
  orderCaptureFailedBody: (source) =>
    `The card was not charged, and the order’s bill is still open in ${source}. Take the payment there.`,
  paymentCaptureUnknown: (venue, table) =>
    `${venue}: not known if a closed bill’s card payment was charged (${table})`,
  paymentCaptureUnknownBody: (provider) =>
    `It isn’t known if the card was charged. Check it in the account at ${provider} that was used then, before anyone takes the money again.`,
  paymentAccessRefused: (venue, table) => `${venue}: a card payment wasn’t taken (${table})`,
  paymentAccessRefusedBody: (provider, source) =>
    `Restro’s access was refused by ${provider}. The card was not charged. Take the payment in ${source}.`,
  paymentReleaseRefused: (venue, table) =>
    `${venue}: a card payment cancelled in Restro wasn’t cancelled at the payment provider (${table})`,
  paymentReleaseRefusedBody:
    'The card was not charged, but an amount may still be held on it. Restro keeps checking.',
  paymentReleaseRefusedCapturedBody:
    'The card was charged. Refund the guest with the payment provider if needed.',
  paymentReleaseReleased: (venue, table) =>
    `${venue}: the card payment cancelled in Restro is now cancelled at the payment provider too (${table})`,
  paymentHoldExpired: (venue, table) =>
    `${venue}: a card payment’s hold ran out before anyone answered (${table})`,
  paymentHoldExpiredBody: (source) =>
    `Nothing was charged. The bill may be closed in ${source}: if so, collect the payment. If not, move its items back from the payment table.`,
  payingPaused: (venue) => `Card payments in the app are paused at ${venue}`,
  payingStillPaused: (venue) => `Card payments in the app are still paused at ${venue}`,
  payingBack: (venue) => `Card payments in the app are back at ${venue}`,
  payingPausedBody: (source) =>
    `The payment provider is not answering. Ordering goes on; take payments in ${source}.`,
  payingUnstable: (venue) => `${venue}: card payments in the app are unstable`,
  paymentStuck: (venue, table) => `${venue}: a card payment is not moving on (${table})`,
  songPaymentStuck: {
    capture_not_due: (venue) => `${venue}: a song request’s payment was taken when it was not due`,
    captured_above_due: (venue) => `${venue}: more was taken for a song request than was due`,
    not_released: (venue) =>
      `${venue}: a card hold for a song request should be released, but may still stand`,
    not_taken: (venue) =>
      `${venue}: a song request’s payment is due, but there is no record that it was taken`,
    other: (venue) => `${venue}: a song request’s payment needs checking`,
  },
  lastCall: (call, answer) => `Last call: ${call}, answer: ${answer}.`,
  accessWaiting: (venue, step) =>
    `${venue}: ${
      {
        hold: 'the hold',
        capture: 'the capture',
        release: 'the release',
        refund: 'the refund',
      }[step]
    } has waited 30 minutes`,
  accessWaitingBody: (provider, paymentId, requestId) =>
    `Restro’s access is still refused by ${provider}. Payment ${paymentId}${
      requestId === null ? '' : `, last request ${requestId}`
    }.`,
  refundUnansweredBody: (provider, paymentId) =>
    `There is no final answer from ${provider}, so it isn’t known if the money went back. Restro keeps asking. Payment ${paymentId}.`,
  refundUnsavedBody: (provider, paymentId) =>
    `The refund is on record at ${provider}, but Restro can’t save it. Restro keeps trying. Payment ${paymentId}.`,
  refundUnread: (venue) => `${venue}: a refund isn’t confirmed after a day`,
  refundUnreadBody: (provider, paymentId, sentAt) =>
    `Payment ${paymentId}, refund sent ${sentAt}. The record of it at ${provider} was never read back.`,
  paymentOutcomeUnknown: (venue, table) =>
    `${venue}: not known if a card payment was charged (${table})`,
  songOutcomeUnknown: (venue) => `${venue}: not known if a song request’s payment was charged`,
  prepaymentOutcomeUnknown: (venue) => `${venue}: not known if a booking’s prepayment was charged`,
  paymentOutcomeUnknownBody:
    'Restro lost access to the venue’s payment account before an answer came. Only the venue can check the payment, in the payment account used then.',
  prepaymentCaptureFailed: (venue) => `${venue}: a booking’s prepayment couldn’t be taken`,
  prepaymentCaptureFailedBody: 'Nothing was charged, and the card hold was released.',
  prepaymentStuck: (venue) => `${venue}: a booking’s prepayment is not moving on`,
  songReport: (venue) => `${venue}: a guest reported a problem with a song request`,
  songReportBody: 'Open the Log to read it beside the request.',
  songHoldEmailRefused: (venue) =>
    `${venue}: a song request was lost because the payment provider refused the guest’s email`,
  songHoldEmailRefusedBody:
    'Nothing retries it. Restro’s own check accepted the address, so this refusal should not happen. Only a change in Restro can fix it; don’t contact the venue about it.',
  recoveryFailing: (venue, phase) =>
    `Card holds are not being taken or released for ${venue}’s organisation${phase === null ? '' : `: ${phase}`}`,
  recoveryFailingBody: (failure) =>
    `Holds may stay on guests’ cards with nothing taking or releasing them. The failure: ${failure}. This alert closes by itself when the next pass succeeds.`,
  recoveryPhases: {
    table_payments: 'card payments on table bills',
    prepayments: 'reservation prepayments',
    song_payments: 'paid song requests',
    orphan_tables: 'the payment tables check',
    probes: 'the payment provider probes',
    warnings: 'the 48-hour warnings on prepayments',
  },
  recoveryRecovered: (venue, phase) =>
    `Card holds are being taken and released again for ${venue}’s organisation${phase === null ? '' : `: ${phase}`}`,
  refundAlarm: (venue) => `${venue}: many refunds sent tonight`,
  refundAlarmBody:
    'Refunds for lines marked Not served passed what an ordinary night holds. Open Tonight, Money, and check each one. Nothing is blocked.',
  refundRouteOff: (venue) => `${venue}: refunds from Restro are switched off`,
  refundRouteBack: (venue) => `${venue}: refunds from Restro are back on`,
  refundRouteOffBody: (provider, refund) =>
    `${
      refund === null
        ? 'A refund carrying Restro’s mark was made that Restro did not send.'
        : `A ${refund.amount} refund carrying Restro’s mark was made${refund.time === null ? '' : ` at ${refund.time}`} that Restro did not send.`
    } Restro’s team switches refunds from Restro back on after checking. Meanwhile, refund in ${provider}’s dashboard.`,
  deductionUnproven: (venue, table) =>
    `${venue}: the prepayment taken off the bill does not show on it (${table})`,
  deductionUnprovenBody: (source) =>
    `The card was charged the bill less the booking’s prepayment. Check in ${source} that the receipt shows the prepayment taken off once, for its whole amount.`,
  refundedWhileDeducted: (venue, table) =>
    `${venue}: a prepayment taken off a bill was refunded (${table})`,
  refundedWhileDeductedBody: (provider) =>
    `The booking’s prepayment was refunded in ${provider} while a card payment took it off the table’s bill. The party may get it back twice. Check both.`,
  disputedWhileDeducted: (venue, table) =>
    `${venue}: card dispute on a prepayment taken off a bill (${table})`,
  disputedWhileDeductedBody: (provider) =>
    `The guest’s bank opened a card dispute on the booking’s prepayment while a card payment took it off the table’s bill. The party may get it back twice. Answer the dispute in ${provider} and check the bill.`,
  paymentAccountLost: (venue) => `${venue}: card payments are paused`,
  paymentAccountBack: (venue) => `${venue}: card payments are back on`,
  paymentAccountLostBody: (reason, provider, source) => {
    if (reason === 'account_closed') {
      return `Card payments in the app are paused: the venue’s ${provider} account is closed. Ordering goes on; take payments in ${source}. To take cards again, open Settings, Paying, and choose Reconnect.`
    }
    return reason === 'access_removed'
      ? `Restro lost access to the venue’s payment account. Open Settings, Paying, and choose Reconnect. Card holds made through Restro may still stand in your account at ${provider}. Do not capture them there.`
      : 'The payment account can’t take card payments now. Open Settings, Paying, to see what is missing and choose Reconnect.'
  },
  accessRefusedBody: (provider, source) =>
    `Restro’s access to the venue’s account is refused by ${provider}. Restro’s team is looking into it. Ordering goes on; take payments in ${source}.`,
  accessRefusedTeam: (venue, provider) =>
    `${venue}: ${provider} refuses Restro, no removal message`,
  accessRefusedTeamBody: (control, acting) =>
    `Card payments are paused here. Restro’s own account: ${readAnswer(control, 'no answer')}. The venue’s account: ${readAnswer(acting, 'no answer')}.`,
  keyRefused: (provider) => `Restro’s key is refused by ${provider}`,
  keyRefusedBody: (venueCount, venues, requestId) =>
    `Card payments are paused at ${venueCount} ${venueCount === 1 ? 'venue' : 'venues'}: ${venues}.${
      requestId === null ? '' : ` Request ${requestId}.`
    }`,
  keyAccepted: (provider) => `Restro’s key is accepted by ${provider} again`,
  keyAcceptedBody: (provider) =>
    `Card payments come back by themselves, venue by venue. A venue with a problem in its own ${provider} account stays paused.`,
  callRefused: (venue, provider) =>
    `${venue}: the same call was refused by ${provider} three times in a row`,
  callRefusedBody: (call, code, requestId) =>
    `Refused call: ${call}.${code === null ? '' : ` Code ${code}.`}${
      requestId === null ? '' : ` Request ${requestId}.`
    } No venue was paused.`,
  refundKeyRefused: (provider) => `Restro’s refund key is refused by ${provider}`,
  refundKeyRefusedBody: (venue, requestId) =>
    `Refunds from Restro wait until the key is accepted again. Card payments use another key, so this doesn’t stop them. Seen at ${venue}.${
      requestId === null ? '' : ` Request ${requestId}.`
    }`,
  refundKeyAccepted: (provider) => `Restro’s refund key is accepted by ${provider} again`,
  refundKeyAcceptedBody: 'Refunds that waited for it are tried again by themselves.',
  recordUnreadable: (venue) =>
    `${venue}: Restro can’t read its record of an earlier payment account`,
  recordUnreadableBody: 'The record is kept as it was.',
  permissionMissing: (provider) => `Restro’s key at ${provider} lacks a permission`,
  permissionMissingBody: (call, venue, requestId) =>
    `Refused call: ${call}, at ${venue}.${
      requestId === null ? '' : ` Request ${requestId}.`
    } No venue was paused.`,
  paymentRefunded: (table, provider, source) =>
    `${table}: a refund was made in ${provider}. Make the storno in ${source}.`,
  prepaymentRefunded: (provider, source) =>
    `A booking’s prepayment was refunded in ${provider}. Make the storno in ${source}.`,
  paymentRefundedReceiptNotKnown: (table, provider, source) =>
    `${table}: a refund was made in ${provider}. If a receipt was printed for the payment, make the storno in ${source}.`,
  prepaymentRefundedReceiptNotKnown: (provider, source) =>
    `A booking’s prepayment was refunded in ${provider}. If a receipt was printed for it, make the storno in ${source}.`,
  songPaymentRefunded: (provider) => `A song request’s card payment was refunded in ${provider}.`,
  refundOutsideTitle: (venue, provider, refund) =>
    `${venue}: a ${refund.amount} refund was ${refund.held ? 'started' : 'made'} in ${provider}’s dashboard or outside Restro${
      refund.time === null || refund.nightly ? '' : ` at ${refund.time}`
    }${refund.held ? ', not made yet' : ''}`,
  refundOutsideBody: (refund) =>
    `${
      refund.nightly && refund.time !== null
        ? `Restro’s nightly check found it at ${refund.time}. `
        : ''
    }If nobody at the venue ${refund.held ? 'started' : 'made'} it, tell Restro.`,
  refundHeld: (venue) => `${venue}: a refund still isn’t made after a day`,
  refundHeldBody: (provider, paymentId) =>
    `It’s held by ${provider}, usually because the balance in the account doesn’t cover it. Check the balance in ${provider}: if it stays too low, the refund fails. Payment ${paymentId}.`,
  paymentDisputed: (table, date) =>
    `${table}: card dispute on a payment of ${date}. The evidence is in Restro.`,
  prepaymentDisputed: (date, provider) =>
    `Card dispute on a booking’s prepayment for ${date}. Answer it in ${provider}; the booking in Restro shows by when.`,
  prepaymentChargedLate: (venue, date) =>
    `${venue}: a booking’s prepayment was charged after all (${date})`,
  prepaymentChargedLateBody: (provider) =>
    `${capitalised(provider)} said later that the card was charged. Don’t take the prepayment again. Check the amount in the payment account used then, and record it on the booking with “Record money…”.`,
  prepaymentChargedLateTwiceBody: (provider) =>
    `${capitalised(provider)} said later that the first card was charged too, so the prepayment was paid twice. Someone who may follow up payments needs to refund the first card in full, in the payment account used then. Leave the second payment as it is.`,
  prepaymentChargedLateDeletedBody: (provider) =>
    `${capitalised(provider)} said later that the card was charged, but the booking is deleted. Someone who may follow up payments needs to refund the card in full, in the payment account used then.`,
  songPaymentDisputed: (date, provider) =>
    `Card dispute on a song request’s payment of ${date}. Answer it in ${provider}.`,
  providerNone: 'the payment provider',
  day: (date) => dayWords(date, 'en-GB'),
  reminder: (title) => `Reminder: ${title}`,
  digest: (count, venue) => `${count} alerts at ${venue}`,
  done: (who, time) => `Done by ${who}, ${time}`,
  restroTeam: 'Restro’s team',
  clearedAtNightEnd: 'Cleared at the end of the night',
  doneButton: 'Done',
  answers: {
    not_an_alert: 'That button is not for an alert.',
    no_venue: 'This group is not linked to a venue in Restro.',
    not_linked: 'Your Telegram is not linked to a Restro account.',
    denied: 'Your role cannot answer alerts here.',
    cannot: 'This alert cannot be marked Done.',
    already: 'Already done.',
    done: 'Done.',
    failed: 'Something went wrong. Try again in Restro.',
  },
}

const BG: Strings = {
  table: (label) => (label === null ? 'Маса' : `Маса ${label}`),
  unconfirmedTitle: (table) => `${table}: изпратена поръчка без потвърждение`,
  unconfirmedBody: (items, reference, source) =>
    `${joinedParts([items, reference === null ? '' : `номер ${reference}`])}. Проверете сметката в ${source}.`,
  paused: (where) => `Поръчките в ${where} са спрени`,
  stillPaused: (where) => `Поръчките в ${where} все още са спрени`,
  pausedBody: {
    pos_unreachable: (source) =>
      `Restro няма връзка с ${source}. Поръчките ще се пуснат сами, щом връзката се върне. Не е нужно да правите нищо.`,
    unconfirmed_orders: (source) =>
      `Поръчки не можаха да се потвърдят в ${source}. Проверете ги в Дневника. Поръчките се пускат сами, щом ${source} отговори отново.`,
    training_mode: (source) =>
      `${source} е в режим на обучение. Изключете режима на обучение в ${source} и поръчките ще се пуснат сами.`,
    fiscal_device: (source) =>
      `Фискалното устройство на ${source} не работи. Оправете фискалното устройство и поръчките ще се пуснат сами.`,
    credentials: (source) =>
      `${source} отказа влизането на Restro. Човек, чиято роля включва свързване на POS система, трябва да провери потребителя на Restro в ${source} и паролата му в Настройки → Интеграции. След това поръчките ще се пуснат сами.`,
    no_rights: (source) =>
      `Потребителят на Restro в ${source} няма нужните права. Който управлява потребителите в ${source}, трябва да провери правата му там. След това поръчките ще се пуснат сами.`,
    cash_desk_missing: (source) =>
      `Работното място на Restro липсва в ${source}. Който управлява настройките на ${source}, трябва да го настрои отново там. След това поръчките ще се пуснат сами.`,
    period_closed: (source) =>
      `Денят в ${source} е приключен. Отворете новия ден в ${source} и поръчките ще се пуснат сами.`,
    pos_answer_unreadable: (source) =>
      `Restro не може да разчете отговорите на ${source}. Екипът на Restro е уведомен. Поръчките ще се пуснат сами, щом екипът отстрани проблема. Не е нужно да правите нищо.`,
    other: (source) => `Има проблем с ${source}. Екипът на Restro е уведомен.`,
  },
  back: (where) => `Поръчките в ${where} са пуснати отново`,
  preOpening: (venue, source) => `${venue} не може да отвори: Restro не може да работи с ${source}`,
  menuChangedALot: (venue, source, hidden, added) =>
    `${venue}: менюто от ${source} се промени много (${hidden} ${hidden === 1 ? 'артикул изчезна' : 'артикула изчезнаха'}, ${added} ${added === 1 ? 'е нов' : 'са нови'})`,
  menuChangedALotBody:
    'Restro прие новото меню и запази промените на заведението по артикулите, които са останали в него. Проверете го в студиото.',
  floorTablesNew: (venue, source, count) =>
    count === 1
      ? `${venue}: 1 нова маса в ${source}. Отбележете я в „Управление на масите“.`
      : `${venue}: ${count} нови маси в ${source}. Отбележете ги в „Управление на масите“.`,
  floorTablesGone: (venue, source, count) =>
    count === 1
      ? `${venue}: 1 маса изчезна от ${source}. Restro я пази поне 7 дни, в случай че се върне.`
      : `${venue}: ${count} маси изчезнаха от ${source}. Restro ги пази поне 7 дни, в случай че се върнат.`,
  pace: (venue, table) => `${venue}: ${table} достигна лимита за поръчки`,
  rate: (venue, table) => `${venue}: поръчката на ${table} се променя твърде бързо`,
  unstable: (venue, source) => `${venue}: връзката с ${source} е нестабилна`,
  unreadable: (venue, source) =>
    `${venue}: Restro не може да разчете отговорите на ${source}. Проверете конектора.`,
  pausedTogether: (n, source, minutes, reason) =>
    `${n} връзки с ${source} спряха поръчките в рамките на ${minutes} минути. Обща причина: ${reason}.`,
  groupReasons: {
    timeout: (source) => `${source} не отговори навреме`,
    connect: (source) => `няма връзка с ${source}`,
    http_5xx: (source) => `${source} върна грешка`,
    http_4xx: (source) => `${source} не прие заявката на Restro`,
    degraded: (source) => `${source} съобщава, че не работи напълно`,
    slow: (source) => `${source} отговори твърде бавно`,
    unparseable: (source) => `отговорът на ${source} не може да бъде разчетен`,
    refused: (source) => `${source} отказа заявката`,
    training_mode: (source) => `${source} е в режим на обучение`,
    fiscal_device: (source) => `фискалното устройство на ${source} не работи`,
    credentials: (source) => `${source} отказа влизането на Restro`,
    no_rights: (source) => `потребителят на Restro в ${source} няма нужните права`,
    cash_desk_missing: (source) => `работното място на Restro липсва в ${source}`,
    period_closed: (source) => `денят в ${source} е приключен`,
    pos_answer_unreadable: (source) => `Restro не може да разчете отговорите на ${source}`,
  },
  groupReasonNone: 'няма, причините са различни',
  codeBlock: (venue) => `${venue}: мрежа е блокирана след твърде много грешни кодове на маси`,
  outOfStock: (source, item) =>
    `Изчерпано в ${source}: ${item ?? 'артикул'}. Скрито от менюто за гостите.`,
  paymentUnconfirmed: (table) => `${table}: плащане с карта без потвърждение`,
  paymentUnconfirmedBody: (source) =>
    `Проверете в ${source} дали бележката е отпечатана и отговорете в Restro.`,
  paymentPartPaid: (table) => `${table}: част е платена с карта, остатъкът още се дължи`,
  paymentPartPaidBody: (source) =>
    `Приемете остатъка, ако още не е платен, приключете сметката в ${source} и отговорете в Restro.`,
  paymentUnconfirmedTillBody: (source) =>
    `Проверете в ${source} дали поръчката е на масата ѝ за плащане и отговорете в Restro.`,
  paymentLinesNotBack: (table) => `${table}: артикулите на плащане с карта не са върнати на масата`,
  paymentLinesNotBackBody: (source) =>
    `Сметката може все пак да е приключена. Проверете отново в ${source} дали бележката е отпечатана и отговорете в Restro.`,
  paymentCheckFailed: (table) => `${table}: плащане с карта е спряно преди приключване`,
  paymentCheckFailedBody:
    'Сметката се промени, масата ѝ за плащане беше заета или картата беше отказана, затова плащането спря преди приключване. Картата не е таксувана.',
  paymentCheckFailedChargedBody:
    'Сметката се промени, масата ѝ за плащане беше заета или някоя карта беше отказана, затова плащането спря преди приключване. Поне една карта вече е таксувана. За всяка таксувана карта Restro изпраща връщане на цялата сума.',
  paymentCheckFailedChargedPosBody: (source) =>
    `Поне една карта вече е таксувана. За всяка таксувана карта Restro ще опита да върне цялата сума. Приемете плащането в ${source}.`,
  paymentCheckFailedLateBody: (provider) =>
    `По-късно дойде отговор от ${provider}, че картата е таксувана. Restro няма да върне сумата. Човек, който може да проследява плащанията, трябва да върне цялото плащане с карта през ${provider}.`,
  paymentChargedLateShared: (table) => `${table}: карта е таксувана след спряно плащане`,
  paymentChargedLateSharedBody: (provider, source) =>
    `По-късно дойде отговор от ${provider ?? 'доставчика на плащания'}, че поне една карта от това общо плащане е таксувана. Restro няма да върне сумата. Човек, който може да проследява плащанията, трябва да провери ${provider === null ? 'при доставчика на плащания' : `в ${provider}`} кои карти са таксувани и да върне там цялата сума по всяка от тях. Сметката се плаща в ${source}, ако още не е платена.`,
  paymentStranded: (table) => `${table}: проверете къде са артикулите от плащане с карта`,
  paymentStrandedBody: (source) => `Ако не са на масата на гостите в ${source}, върнете ги там.`,
  paymentStrandedUnknownBody: (source) =>
    `Картата може вече да е таксувана. Преди да вземете плащане отново, попитайте човек, чиято роля включва отговори на въпроси за плащания. Масата за плащане остава заета, докато не бъде освободена в ${source}.`,
  billToClose: (table, source) => `${table}: приключете празната сметка в ${source}`,
  billToCloseBody: 'В нея не остана нищо, но Restro не може да я приключи.',
  billToCloseStoppedBody:
    'Плащане беше спряно и артикулите му са върнати на масата на гостите. Restro не може да приключи тази сметка. Докато е отворена, тази маса за плащане не може да приеме друго плащане.',
  paymentCaptureFailed: (venue, table) =>
    `${venue}: плащане с карта по приключена сметка не можа да бъде взето (${table})`,
  paymentCaptureFailedBody: (source) =>
    `Сметката е приключена в ${source}, но картата не е таксувана.`,
  orderCaptureFailed: (venue, table) =>
    `${venue}: плащане с карта по поръчка не можа да бъде взето (${table})`,
  orderCaptureFailedBody: (source) =>
    `Картата не е таксувана, а сметката на поръчката е още отворена в ${source}. Приемете плащането там.`,
  paymentCaptureUnknown: (venue, table) =>
    `${venue}: не е ясно дали е таксувано плащане с карта по приключена сметка (${table})`,
  paymentCaptureUnknownBody: (provider) =>
    `Не е ясно дали картата е таксувана. Проверете в сметката в ${provider}, използвана тогава, преди някой да приеме парите отново.`,
  paymentAccessRefused: (venue, table) => `${venue}: плащане с карта не е взето (${table})`,
  paymentAccessRefusedBody: (provider, source) =>
    `Достъпът на Restro е отказан от ${provider}. Картата не е таксувана. Приемете плащането в ${source}.`,
  paymentReleaseRefused: (venue, table) =>
    `${venue}: плащане с карта, отменено в Restro, не е отменено при доставчика на плащания (${table})`,
  paymentReleaseRefusedBody:
    'Картата не е таксувана, но по нея може още да има задържана сума. Restro продължава да проверява.',
  paymentReleaseRefusedCapturedBody:
    'Картата е таксувана. Ако е нужно, върнете сумата на госта през доставчика на плащания.',
  paymentReleaseReleased: (venue, table) =>
    `${venue}: плащането с карта, отменено в Restro, вече е отменено и при доставчика на плащания (${table})`,
  paymentHoldExpired: (venue, table) =>
    `${venue}: блокираната сума на плащане с карта изтече преди някой да отговори (${table})`,
  paymentHoldExpiredBody: (source) =>
    `Нищо не е таксувано. Сметката може да е приключена в ${source}: ако е така, вземете плащането. Ако не, върнете артикулите от масата за плащане.`,
  payingPaused: (venue) => `Плащането с карта в приложението е спряно в ${venue}`,
  payingStillPaused: (venue) => `Плащането с карта в приложението все още е спряно в ${venue}`,
  payingBack: (venue) => `Плащането с карта в приложението е пуснато отново в ${venue}`,
  payingPausedBody: (source) =>
    `Доставчикът на плащания не отговаря. Поръчките продължават; приемайте плащания в ${source}.`,
  payingUnstable: (venue) => `${venue}: плащането с карта в приложението е нестабилно`,
  paymentStuck: (venue, table) => `${venue}: плащане с карта не продължава (${table})`,
  songPaymentStuck: {
    capture_not_due: (venue) =>
      `${venue}: плащане за музикална заявка е взето, без да е било дължимо`,
    captured_above_due: (venue) => `${venue}: за музикална заявка е взето повече от дължимото`,
    not_released: (venue) =>
      `${venue}: задържане по карта за музикална заявка трябва да бъде освободено, но може още да е в сила`,
    not_taken: (venue) =>
      `${venue}: плащане за музикална заявка е дължимо, но няма запис, че е взето`,
    other: (venue) => `${venue}: плащане за музикална заявка трябва да се провери`,
  },
  lastCall: (call, answer) => `Последна заявка: ${call}, отговор: ${answer}.`,
  accessWaiting: (venue, step) =>
    `${venue}: ${
      {
        hold: 'задържането',
        capture: 'вземането',
        release: 'освобождаването',
        refund: 'връщането',
      }[step]
    } чака от 30 минути`,
  accessWaitingBody: (provider, paymentId, requestId) =>
    `Достъпът на Restro все още е отказан от ${provider}. Плащане ${paymentId}${
      requestId === null ? '' : `, последна заявка ${requestId}`
    }.`,
  refundUnansweredBody: (provider, paymentId) =>
    `Няма окончателен отговор от ${provider}, затова не е ясно дали сумата е върната. Restro продължава да пита. Плащане ${paymentId}.`,
  refundUnsavedBody: (provider, paymentId) =>
    `Връщането е отбелязано при ${provider}, но Restro не успява да го запише. Restro продължава да опитва. Плащане ${paymentId}.`,
  refundUnread: (venue) => `${venue}: връщане без потвърждение повече от ден`,
  refundUnreadBody: (provider, paymentId, sentAt) =>
    `Плащане ${paymentId}, връщането е изпратено на ${sentAt}. Записът за него в ${provider} така и не е прочетен.`,
  paymentOutcomeUnknown: (venue, table) =>
    `${venue}: не е ясно дали плащане с карта е таксувано (${table})`,
  songOutcomeUnknown: (venue) => `${venue}: не е ясно дали плащане за музикална заявка е таксувано`,
  prepaymentOutcomeUnknown: (venue) =>
    `${venue}: не е ясно дали предплащане по резервация е таксувано`,
  paymentOutcomeUnknownBody:
    'Restro загуби достъп до платежната сметка на обекта, преди да дойде отговор. Само обектът може да провери плащането, в платежната сметка, използвана тогава.',
  prepaymentCaptureFailed: (venue) => `${venue}: предплащане по резервация не можа да бъде взето`,
  prepaymentCaptureFailedBody: 'Нищо не е таксувано, а задържането по картата е освободено.',
  prepaymentStuck: (venue) => `${venue}: предплащане по резервация не продължава`,
  songReport: (venue) => `${venue}: гост съобщи за проблем с музикална заявка`,
  songReportBody: 'Отворете Дневника, за да го прочетете до заявката.',
  songHoldEmailRefused: (venue) =>
    `${venue}: музикална заявка се загуби, защото доставчикът на плащания отказа имейла на госта`,
  songHoldEmailRefusedBody:
    'Заявката не се опитва повторно. Проверката на Restro прие адреса, затова този отказ не би трябвало да се случва. Само промяна в Restro може да го поправи; не се свързвайте със заведението за това.',
  recoveryFailing: (venue, phase) =>
    `Задържаните суми по картите не се вземат и не се освобождават за организацията на ${venue}${phase === null ? '' : `: ${phase}`}`,
  recoveryFailingBody: (failure) =>
    `Задържани суми може да останат по картите на гостите, без нищо да ги взема или освобождава. Грешката: ${failure}. Сигналът се затваря сам, когато следващият опит мине успешно.`,
  recoveryPhases: {
    table_payments: 'плащания с карта по сметките на маси',
    prepayments: 'предплащания по резервации',
    song_payments: 'платени заявки за песни',
    orphan_tables: 'проверката на масите за плащане',
    probes: 'проверките към доставчика на плащания',
    warnings: '48-часовите предупреждения за предплащания',
  },
  recoveryRecovered: (venue, phase) =>
    `Задържаните суми по картите отново се вземат и освобождават за организацията на ${venue}${phase === null ? '' : `: ${phase}`}`,
  refundAlarm: (venue) => `${venue}: много връщания тази вечер`,
  refundAlarmBody:
    'Връщанията за редове, отбелязани като Не е сервирано, надхвърлиха обичайното за вечер. Отворете Тази вечер, Пари, и проверете всяко. Нищо не е блокирано.',
  refundRouteOff: (venue) => `${venue}: връщанията от Restro са спрени`,
  refundRouteBack: (venue) => `${venue}: връщанията от Restro са пуснати отново`,
  refundRouteOffBody: (provider, refund) =>
    `${
      refund === null
        ? 'Направено е връщане с отметката на Restro, което Restro не е изпратил.'
        : `Направено е връщане на ${refund.amount} с отметката на Restro${refund.time === null ? '' : ` в ${refund.time}`}, което Restro не е изпратил.`
    } Екипът на Restro включва отново връщанията от Restro след проверка. Дотогава връщайте през таблото на ${provider}.`,
  deductionUnproven: (venue, table) =>
    `${venue}: предплащането, приспаднато от сметката, не се вижда в нея (${table})`,
  deductionUnprovenBody: (source) =>
    `От картата е взета сметката без предплащането по резервацията. Проверете в ${source}, че бележката показва предплащането приспаднато веднъж, в пълния му размер.`,
  refundedWhileDeducted: (venue, table) =>
    `${venue}: върнато е предплащане, приспаднато от сметка (${table})`,
  refundedWhileDeductedBody: (provider) =>
    `Предплащането по резервацията е върнато в ${provider}, докато плащане с карта го приспада от сметката на масата. Гостите може да го получат два пъти. Проверете и двете.`,
  disputedWhileDeducted: (venue, table) =>
    `${venue}: спор по картово плащане на предплащане, приспаднато от сметка (${table})`,
  disputedWhileDeductedBody: (provider) =>
    `Банката на госта откри спор по картово плащане на предплащането по резервацията, докато плащане с карта го приспада от сметката на масата. Гостите може да го получат два пъти. Отговорете на спора в ${provider} и проверете сметката.`,
  paymentAccountLost: (venue) => `${venue}: плащанията с карта са спрени`,
  paymentAccountBack: (venue) => `${venue}: плащанията с карта са пуснати отново`,
  paymentAccountLostBody: (reason, provider, source) => {
    if (reason === 'account_closed') {
      return `Плащането с карта в приложението е спряно: сметката на заведението в ${provider} е закрита. Поръчките продължават; приемайте плащания в ${source}. За да приемате отново карти, отворете Настройки, Плащане, и изберете Свържи отново.`
    }
    return reason === 'access_removed'
      ? `Restro загуби достъп до платежната сметка на обекта. Отворете Настройки, Плащане, и изберете Свържи отново. В сметката ви в ${provider} може още да има суми, задържани по карти през Restro. Не ги вземайте оттам.`
      : 'Платежната сметка не може да приема плащания с карта. Отворете Настройки, Плащане, за да видите какво липсва, и изберете Свържи отново.'
  },
  accessRefusedBody: (provider, source) =>
    `Достъпът на Restro до сметката на заведението е отказан от ${provider}. Екипът на Restro проверява. Поръчките продължават; приемайте плащания в ${source}.`,
  accessRefusedTeam: (venue, provider) =>
    `${venue}: достъпът на Restro е отказан от ${provider}, няма съобщение за премахване`,
  accessRefusedTeamBody: (control, acting) =>
    `Плащането с карта тук е спряно. Собствената сметка на Restro: ${readAnswer(control, 'няма отговор')}. Сметката на заведението: ${readAnswer(acting, 'няма отговор')}.`,
  keyRefused: (provider) => `Ключът на Restro е отказан от ${provider}`,
  keyRefusedBody: (venueCount, venues, requestId) =>
    `Плащането с карта е спряно в ${venueCount} ${venueCount === 1 ? 'заведение' : 'заведения'}: ${venues}.${
      requestId === null ? '' : ` Номер ${requestId}.`
    }`,
  keyAccepted: (provider) => `Ключът на Restro отново се приема от ${provider}`,
  keyAcceptedBody: (provider) =>
    `Плащането с карта се пуска само, заведение по заведение. Заведение с проблем в сметката си в ${provider} остава спряно.`,
  callRefused: (venue, provider) =>
    `${venue}: една и съща заявка е отказана от ${provider} три пъти поред`,
  callRefusedBody: (call, code, requestId) =>
    `Отказана заявка: ${call}.${code === null ? '' : ` Код ${code}.`}${
      requestId === null ? '' : ` Номер ${requestId}.`
    } Нито едно заведение не е спряно.`,
  refundKeyRefused: (provider) => `Ключът на Restro за връщания е отказан от ${provider}`,
  refundKeyRefusedBody: (venue, requestId) =>
    `Връщанията от Restro чакат, докато ключът бъде приет отново. Плащането с карта ползва друг ключ и не спира заради това. Забелязано в ${venue}.${
      requestId === null ? '' : ` Номер ${requestId}.`
    }`,
  refundKeyAccepted: (provider) => `Ключът на Restro за връщания отново се приема от ${provider}`,
  refundKeyAcceptedBody: 'Връщанията, които го чакаха, се опитват отново сами.',
  recordUnreadable: (venue) =>
    `${venue}: записът в Restro за предишна сметка за плащания не може да се прочете`,
  recordUnreadableBody: 'Записът е запазен, както е бил.',
  permissionMissing: (provider) => `На ключа на Restro в ${provider} му липсва разрешение`,
  permissionMissingBody: (call, venue, requestId) =>
    `Отказана заявка: ${call}, за ${venue}.${
      requestId === null ? '' : ` Номер ${requestId}.`
    } Нито едно заведение не е спряно.`,
  paymentRefunded: (table, provider, source) =>
    `${table}: направено е връщане в ${provider}. Направете сторно в ${source}.`,
  prepaymentRefunded: (provider, source) =>
    `Предплащане по резервация е върнато в ${provider}. Направете сторно в ${source}.`,
  paymentRefundedReceiptNotKnown: (table, provider, source) =>
    `${table}: направено е връщане в ${provider}. Ако за плащането е отпечатана касова бележка, направете сторно в ${source}.`,
  prepaymentRefundedReceiptNotKnown: (provider, source) =>
    `Предплащане по резервация е върнато в ${provider}. Ако за него е отпечатана касова бележка, направете сторно в ${source}.`,
  songPaymentRefunded: (provider) => `Картово плащане за музикална заявка е върнато в ${provider}.`,
  refundOutsideTitle: (venue, provider, refund) =>
    `${venue}: ${refund.held ? 'започнато' : 'направено'} е връщане на ${refund.amount} в таблото на ${provider} или извън Restro${
      refund.time === null || refund.nightly ? '' : ` в ${refund.time}`
    }${refund.held ? ', още не е направено' : ''}`,
  refundOutsideBody: (refund) =>
    `${
      refund.nightly && refund.time !== null
        ? `Нощната проверка на Restro го откри в ${refund.time}. `
        : ''
    }Ако никой в обекта не го е ${refund.held ? 'започнал' : 'направил'}, кажете на Restro.`,
  refundHeld: (venue) => `${venue}: връщане все още не е направено след един ден`,
  refundHeldBody: (provider, paymentId) =>
    `Задържано е от ${provider}, обикновено защото наличността в сметката не стига. Проверете наличността в ${provider}: ако остане недостатъчна, връщането няма да мине. Плащане ${paymentId}.`,
  paymentDisputed: (table, date) =>
    `${table}: спор по картово плащане от ${date}. Доказателствата са в Restro.`,
  prepaymentDisputed: (date, provider) =>
    `Спор по картово плащане на предплащане по резервация за ${date}. Отговорете в ${provider}; резервацията в Restro показва до кога.`,
  prepaymentChargedLate: (venue, date) =>
    `${venue}: предплащане по резервация все пак е таксувано (${date})`,
  prepaymentChargedLateBody: (provider) =>
    `По-късно дойде отговор от ${provider}, че картата е таксувана. Не вземайте предплащането отново. Проверете сумата в платежната сметка, използвана тогава, и я запишете в резервацията със „Запиши сума…“.`,
  prepaymentChargedLateTwiceBody: (provider) =>
    `По-късно дойде отговор от ${provider}, че и първата карта е таксувана, така че предплащането е платено два пъти. Човек, който може да проследява плащанията, трябва да върне цялата сума по първата карта през платежната сметка, използвана тогава. Второто плащане остава, както е.`,
  prepaymentChargedLateDeletedBody: (provider) =>
    `По-късно дойде отговор от ${provider}, че картата е таксувана, но резервацията е изтрита. Човек, който може да проследява плащанията, трябва да върне цялата сума по картата през платежната сметка, използвана тогава.`,
  songPaymentDisputed: (date, provider) =>
    `Спор по картово плащане за музикална заявка от ${date}. Отговорете в ${provider}.`,
  providerNone: 'доставчика на плащания',
  day: (date) => dayWords(date, 'bg-BG'),
  reminder: (title) => `Напомняне: ${title}`,
  digest: (count, venue) => `${count} сигнала в ${venue}`,
  done: (who, time) => `Готово от ${who}, ${time}`,
  restroTeam: 'екипа на Restro',
  clearedAtNightEnd: 'Изчистено в края на вечерта',
  doneButton: 'Готово',
  answers: {
    not_an_alert: 'Този бутон не е за сигнал.',
    no_venue: 'Тази група не е свързана с обект в Restro.',
    not_linked: 'Вашият Telegram не е свързан с акаунт в Restro.',
    denied: 'Ролята ви не може да отговаря на сигнали тук.',
    cannot: 'Този сигнал не може да се отбележи като готов.',
    already: 'Вече е готово.',
    done: 'Готово.',
    failed: 'Нещо се обърка. Опитайте отново в Restro.',
  },
}

/** A calendar day (`YYYY-MM-DD`) in the words of a language; the text itself if it is not one. */
function dayWords(date: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (match === null) return date
  // Bulgarian dates are written numerically, `28.10.2026`; its short month name carries a "г." of
  // its own that would double the sentence's full stop.
  if (locale === 'bg-BG') return `${match[3]}.${match[2]}.${match[1]}`
  const at = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(at)
}

const TABLES: Readonly<Record<AlertLocale, Strings>> = { bg: BG, en: EN }

const asText = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

/** `Table 7` for a table: our name for it, else its number; null when it has neither. */
export function tableLabel(
  locale: AlertLocale,
  table: { readonly name: string | null; readonly number: string | null },
): string | null {
  if (table.name !== null) return table.name
  return table.number === null ? null : TABLES[locale].table(table.number)
}

/** `2 × Gin tonic (no mint)` for each line of an Unconfirmed order. */
function itemsOf(details: Readonly<Record<string, unknown>>): string {
  const items = Array.isArray(details.items) ? details.items : []
  return items
    .flatMap((item: unknown) => {
      if (typeof item !== 'object' || item === null) return []
      const { name, qty, options } = item as Record<string, unknown>
      const label = asText(name)
      if (label === null || typeof qty !== 'number') return []
      const extras = Array.isArray(options) ? options.filter((o) => typeof o === 'string') : []
      return [`${qty} × ${label}${extras.length > 0 ? ` (${extras.join(', ')})` : ''}`]
    })
    .join(', ')
}

/** `02:00` on the venue's clocks. */
function clockOf(at: Date, timeZone: string): string {
  const { hour, minute } = wallClock(at, timeZone)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** `25 Dec 2026, 00:30` on the venue's clocks, or null where the details hold no such time. */
function dayAndClockOf(value: unknown, words: Strings, context: MessageContext): string | null {
  const at = typeof value === 'string' ? new Date(value) : null
  if (at === null || Number.isNaN(at.getTime()) || context.timeZone === undefined) return null
  const { year, month, day } = wallClock(at, context.timeZone)
  const date = [String(year), ...[month, day].map((n) => String(n).padStart(2, '0'))].join('-')
  return `${words.day(date)}, ${clockOf(at, context.timeZone)}`
}

/**
 * A refund's amount and time from an alert's details (#503), or null where they are not there (an
 * alert raised before they were kept). The amount goes through the money module only (rule 8).
 */
function refundWordsOf(
  details: Readonly<Record<string, unknown>>,
  context: MessageContext,
): RefundWords | null {
  const { amountMinor, currency, seenAt } = details
  if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 1) {
    return null
  }
  if (typeof currency !== 'string' || !(CURRENCIES as readonly string[]).includes(currency)) {
    return null
  }
  const at = typeof seenAt === 'string' ? new Date(seenAt) : null
  const time =
    at === null || Number.isNaN(at.getTime()) || context.timeZone === undefined
      ? null
      : clockOf(at, context.timeZone)
  return {
    amount: formatMoney(
      amountMinor,
      currency as Currency,
      context.locale === 'bg' ? 'bg_BG' : 'en_US',
    ),
    time,
    nightly: details.found === 'nightly',
    held: details.held === true,
  }
}

/** A count from an alert's details (D191's menu change): a whole number, or 0. */
function countIn(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** The recovery phase an alert's details name (#1050), or null for any other value. */
function recoveryPhaseOf(value: unknown): RecoveryPhase | null {
  return (RECOVERY_PHASES as readonly unknown[]).includes(value) ? (value as RecoveryPhase) : null
}

/** The strings of a details list that match a code's own pattern; anything else is left out. */
function codesIn(value: unknown, pattern: RegExp): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((one): one is string => typeof one === 'string' && pattern.test(one))
}

/**
 * A recovery failure as its error types and SQLSTATE codes (#1050), e.g.
 * `DrizzleQueryError, DatabaseError (42702)`: codes only, never a message.
 */
function failureWordsOf(details: Readonly<Record<string, unknown>>): string {
  const types = codesIn(details.types, /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/)
  const codes = codesIn(details.codes, /^[A-Za-z0-9_]{1,40}$/)
  const named = types.length === 0 ? '?' : types.join(', ')
  return codes.length === 0 ? named : `${named} (${codes.join(', ')})`
}

/** True where the payment ended because its provider refused Restro's access (#1290). */
function accessRefused(alert: AlertWords): boolean {
  return alert.details.reason === 'access_refused'
}

/** Its words: who refused, that the card was not charged, and where to take the money. */
function refusedAccess(
  words: Strings,
  venueName: string,
  table: string,
  provider: string,
  source: string,
): AlertMessage {
  return {
    title: words.paymentAccessRefused(venueName, table),
    body: words.paymentAccessRefusedBody(provider, source),
  }
}

/** The last call for a payment that is not moving on, or nothing where the alert names none. */
function lastCallBody(details: AlertWords['details'], words: Strings): string {
  const call = asText(details.lastCall)
  const answer = asText(details.lastAnswer)
  return call === null || answer === null ? '' : words.lastCall(call, answer)
}

/** What is wrong with a stuck song payment, by the code its alert carries (#1214). */
type SongStuckFault =
  | 'capture_not_due'
  | 'captured_above_due'
  | 'not_released'
  | 'not_taken'
  | 'other'

function songStuckFault(code: unknown): SongStuckFault {
  switch (code) {
    case 'capture_not_due':
    case 'captured_above_due':
    case 'not_released':
    case 'not_taken':
      return code
    default:
      return 'other'
  }
}

/** True where the alert is about a song request's payment, which has no table (#796). */
function aboutSong(alert: AlertWords, context: MessageContext): boolean {
  return context.tableLabel === null && typeof alert.details.songRequestId === 'string'
}

/**
 * True where the alert is about a booking's prepayment, which has no table (#584, #657): its
 * details name the reservation, or the Log, which keeps no details, says so (`booking`).
 */
/** A text that begins with a provider's name, which may be words of ours (`providerNone`). */
function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function aboutBooking(alert: AlertWords, context: MessageContext): boolean {
  if (context.tableLabel !== null) return false
  return typeof alert.details.reservationId === 'string' || alert.details.booking === true
}

/**
 * What the paused alert says under its title (#921), by the pause's cause: what happened and who
 * must act. The venue's people read it; Restro's team chat keeps the title alone. A staff pause, or
 * an alert with no cause, says nothing more; a cause with no words of its own is "a problem",
 * never its code.
 */
function pausedBodyOf(
  cause: unknown,
  words: Strings,
  source: string,
  receiver: Receiver | undefined,
): string {
  if (receiver === 'team' || typeof cause !== 'string' || cause === '' || cause === 'staff') {
    return ''
  }
  return words.pausedBody[pauseCauseOf(cause) ?? 'other'](source)
}

/**
 * The words of one alert at one step of its delivery, for one receiver. Left out, the receiver is
 * anyone but an owner's push: the words with no amount (Tonight's Log reads them so).
 */
export function alertMessage(
  alert: AlertWords,
  context: MessageContext,
  step: Step,
  receiver?: Receiver,
): AlertMessage {
  const { venueName, source } = context
  const words = TABLES[context.locale]
  const table = context.tableLabel ?? words.table(null)
  const provider = context.provider ?? words.providerNone
  switch (alert.kind) {
    case 'order_unconfirmed':
      return {
        title: words.unconfirmedTitle(table),
        body: words.unconfirmedBody(
          itemsOf(alert.details),
          asText(alert.details.reference),
          source,
        ),
      }
    case 'ordering_paused': {
      const barName = asText(alert.details.barName)
      const where =
        alert.details.scope === 'bar' && barName !== null ? `${barName}, ${venueName}` : venueName
      if (step === 'back' || step === 'resolved') return { title: words.back(where), body: '' }
      const still = step === 'reminder' || step === 'still_paused'
      return {
        title: still ? words.stillPaused(where) : words.paused(where),
        body: pausedBodyOf(alert.details.cause, words, source, receiver),
      }
    }
    case 'pre_opening_check':
      return { title: words.preOpening(venueName, source), body: '' }
    case 'menu_changed_a_lot':
      return {
        title: words.menuChangedALot(
          venueName,
          source,
          countIn(alert.details.hidden),
          countIn(alert.details.added),
        ),
        body: words.menuChangedALotBody,
      }
    case 'floor_tables_new':
      return {
        title: words.floorTablesNew(venueName, source, countIn(alert.details.count)),
        body: '',
      }
    case 'floor_tables_gone':
      return {
        title: words.floorTablesGone(venueName, source, countIn(alert.details.count)),
        body: '',
      }
    case 'order_pace':
      return { title: words.pace(venueName, table), body: '' }
    case 'order_rate':
      return { title: words.rate(venueName, table), body: '' }
    case 'connection_unstable':
      return { title: words.unstable(venueName, source), body: '' }
    case 'connection_unreadable':
      return { title: words.unreadable(venueName, source), body: '' }
    case 'connections_paused_together': {
      const shared = groupReasonOf(alert.details.reason)
      return {
        title: words.pausedTogether(
          Math.max(2, countIn(alert.details.count)),
          source,
          Math.max(1, countIn(alert.details.minutes)),
          shared === null ? words.groupReasonNone : words.groupReasons[shared](source),
        ),
        body: '',
      }
    }
    case 'table_code_block':
      return { title: words.codeBlock(venueName), body: '' }
    case 'item_out_of_stock':
      return { title: words.outOfStock(source, asText(alert.details.name)), body: '' }
    case 'payment_unconfirmed':
      if (somethingToCollect(alert.details)) {
        return { title: words.paymentPartPaid(table), body: words.paymentPartPaidBody(source) }
      }
      return {
        title: words.paymentUnconfirmed(table),
        // A pay-first sent order before any close asks whether it is on the till, not about a receipt.
        body:
          alert.details.question === 'till'
            ? words.paymentUnconfirmedTillBody(source)
            : words.paymentUnconfirmedBody(source),
      }
    case 'payment_lines_not_back':
      return {
        title: words.paymentLinesNotBack(table),
        body: words.paymentLinesNotBackBody(source),
      }
    case 'payment_check_failed': {
      // None of these words says that the guests can pay again, so whether they can is not asked.
      // Only a late charge raises it for a booking, and the Log keeps no more than whose alert it is.
      const late = alert.chargedLate ?? (aboutBooking(alert, context) ? 'booking' : undefined)
      const why = checkFailedCase(alert.details, alert.cardCharged, late, true)
      if (why === 'access_refused') return refusedAccess(words, venueName, table, provider, source)
      if (why === 'late_shared') {
        return {
          title: words.paymentChargedLateShared(table),
          body: words.paymentChargedLateSharedBody(context.provider ?? null, source),
        }
      }
      if (why === 'booking' || why === 'booking_twice' || why === 'booking_deleted') {
        const day = words.day(asText(alert.details.paymentDate) ?? '')
        return {
          title: words.prepaymentChargedLate(venueName, day),
          body: {
            booking: words.prepaymentChargedLateBody,
            booking_twice: words.prepaymentChargedLateTwiceBody,
            booking_deleted: words.prepaymentChargedLateDeletedBody,
          }[why](provider),
        }
      }
      const body = {
        charged: words.paymentCheckFailedChargedBody,
        charged_pos: words.paymentCheckFailedChargedPosBody(source),
        late: words.paymentCheckFailedLateBody(provider),
        access_removed: words.paymentCheckFailedBody,
        not_charged: words.paymentCheckFailedBody,
      }[why]
      return { title: words.paymentCheckFailed(table), body }
    }
    case 'payment_stranded':
      if (accessRefused(alert)) return refusedAccess(words, venueName, table, provider, source)
      return {
        title: words.paymentStranded(table),
        body:
          alert.details.outcome === 'unknown'
            ? words.paymentStrandedUnknownBody(source)
            : words.paymentStrandedBody(source),
      }
    case 'bill_to_close':
      return {
        title: words.billToClose(table, source),
        body: alert.details.stopped === true ? words.billToCloseStoppedBody : words.billToCloseBody,
      }
    case 'payment_capture_failed':
      // A booking's prepayment has no table and no bill (#657): its words name the booking.
      if (aboutBooking(alert, context)) {
        return {
          title: words.prepaymentCaptureFailed(venueName),
          body: words.prepaymentCaptureFailedBody,
        }
      }
      if (alert.details.outcome === 'unknown') {
        return {
          title: words.paymentCaptureUnknown(venueName, table),
          body: words.paymentCaptureUnknownBody(provider),
        }
      }
      if (alert.details.billClosed === false) {
        return {
          title: words.orderCaptureFailed(venueName, table),
          body: words.orderCaptureFailedBody(source),
        }
      }
      return {
        title: words.paymentCaptureFailed(venueName, table),
        body: words.paymentCaptureFailedBody(source),
      }
    case 'payment_release_refused':
      if (step === 'resolved') {
        return { title: words.paymentReleaseReleased(venueName, table), body: '' }
      }
      return {
        title: words.paymentReleaseRefused(venueName, table),
        // The provider's refusal says what happened to the card: captured is charged.
        body:
          alert.details.code === 'already_captured'
            ? words.paymentReleaseRefusedCapturedBody
            : words.paymentReleaseRefusedBody,
      }
    case 'payment_hold_expired':
      return {
        title: words.paymentHoldExpired(venueName, table),
        body: words.paymentHoldExpiredBody(source),
      }
    case 'paying_paused': {
      if (step === 'back' || step === 'resolved') {
        return { title: words.payingBack(venueName), body: '' }
      }
      const still = step === 'reminder' || step === 'still_paused'
      return {
        title: still ? words.payingStillPaused(venueName) : words.payingPaused(venueName),
        body: words.payingPausedBody(source),
      }
    }
    case 'payment_stuck':
      if (alert.details.step === 'refundRead') {
        const sentAt = dayAndClockOf(alert.details.sentAt, words, context)
        return {
          title: words.refundUnread(venueName),
          // The Log's line keeps no time, and its title says enough.
          body:
            sentAt === null
              ? ''
              : words.refundUnreadBody(provider, asText(alert.details.paymentId) ?? '', sentAt),
        }
      }
      // About its refund, whoever's payment it is; an older alert names no provider.
      if (alert.details.step === 'refund' && asText(alert.details.providerKind) !== null) {
        const paymentId = asText(alert.details.paymentId) ?? ''
        return {
          title: words.accessWaiting(venueName, 'refund'),
          // An alert that does not say what the refund waits for is an older one.
          body:
            alert.details.waitsFor === 'record'
              ? words.refundUnsavedBody(provider, paymentId)
              : words.refundUnansweredBody(provider, paymentId),
        }
      }
      if (aboutSong(alert, context)) {
        return {
          title: words.songPaymentStuck[songStuckFault(alert.details.code)](venueName),
          body: lastCallBody(alert.details, words),
        }
      }
      return {
        title: aboutBooking(alert, context)
          ? words.prepaymentStuck(venueName)
          : words.paymentStuck(venueName, table),
        body: lastCallBody(alert.details, words),
      }
    case 'payment_access_waiting':
      return {
        title: words.accessWaiting(venueName, accessWaitStep(alert.details.step)),
        body: words.accessWaitingBody(
          provider,
          asText(alert.details.paymentId) ?? '',
          asText(alert.details.requestId),
        ),
      }
    case 'payment_outcome_unknown':
      if (aboutBooking(alert, context)) {
        return {
          title: words.prepaymentOutcomeUnknown(venueName),
          body: words.paymentOutcomeUnknownBody,
        }
      }
      return {
        title: aboutSong(alert, context)
          ? words.songOutcomeUnknown(venueName)
          : words.paymentOutcomeUnknown(venueName, table),
        body: words.paymentOutcomeUnknownBody,
      }
    case 'paying_unstable':
      return { title: words.payingUnstable(venueName), body: '' }
    case 'payment_refunded': {
      // The owners' push about a refund outside Restro names its amount and time (#503).
      const refund = receiver === 'push' ? refundWordsOf(alert.details, context) : null
      if (refund !== null && alert.details.outsideRestro === true) {
        return {
          title: words.refundOutsideTitle(venueName, provider, refund),
          body: words.refundOutsideBody(refund),
        }
      }
      // A booking's prepayment has no table (#584): its words name the booking, never a table.
      const receiptNotKnown = alert.details.receiptNotKnown === true
      if (aboutBooking(alert, context)) {
        return {
          title: receiptNotKnown
            ? words.prepaymentRefundedReceiptNotKnown(provider, source)
            : words.prepaymentRefunded(provider, source),
          body: '',
        }
      }
      // Nor has a song request's payment (#796), nor a receipt to storno.
      if (aboutSong(alert, context)) return { title: words.songPaymentRefunded(provider), body: '' }
      return {
        title: receiptNotKnown
          ? words.paymentRefundedReceiptNotKnown(table, provider, source)
          : words.paymentRefunded(table, provider, source),
        body: '',
      }
    }
    case 'payment_disputed': {
      const day = words.day(asText(alert.details.paymentDate) ?? '')
      // A booking's prepayment has no table (#656): its words name the booking, never a table.
      if (typeof alert.details.reservationId === 'string' && context.tableLabel === null) {
        return { title: words.prepaymentDisputed(day, provider), body: '' }
      }
      if (aboutSong(alert, context)) {
        return { title: words.songPaymentDisputed(day, provider), body: '' }
      }
      return { title: words.paymentDisputed(table, day), body: '' }
    }
    case 'payment_account_lost':
      if (step === 'resolved') return { title: words.paymentAccountBack(venueName), body: '' }
      return {
        title: words.paymentAccountLost(venueName),
        body: words.paymentAccountLostBody(
          alert.details.reason === 'account_restricted' || alert.details.reason === 'account_closed'
            ? alert.details.reason
            : 'access_removed',
          provider,
          source,
        ),
      }
    case 'payment_access_refused':
      if (step === 'resolved') return { title: words.paymentAccountBack(venueName), body: '' }
      return {
        title: words.paymentAccountLost(venueName),
        body: words.accessRefusedBody(provider, source),
      }
    case 'payment_access_refused_team':
      if (step === 'resolved') return { title: words.paymentAccountBack(venueName), body: '' }
      return {
        title: words.accessRefusedTeam(venueName, provider),
        body: words.accessRefusedTeamBody(
          {
            answer: asText(alert.details.controlAnswer),
            requestId: asText(alert.details.controlRequestId),
          },
          {
            answer: asText(alert.details.actingAnswer),
            requestId: asText(alert.details.actingRequestId),
          },
        ),
      }
    case 'payment_key_refused': {
      // Each venue's pause lifts by its own reads, so this says only that the key is taken again.
      if (step === 'resolved') {
        return { title: words.keyAccepted(provider), body: words.keyAcceptedBody(provider) }
      }
      const names = Array.isArray(alert.details.venues) ? alert.details.venues.map(String) : []
      const venueCount = countIn(alert.details.venueCount)
      return {
        title: words.keyRefused(provider),
        body: words.keyRefusedBody(
          venueCount,
          `${names.join(', ')}${venueCount > names.length ? ', …' : ''}`,
          asText(alert.details.requestId),
        ),
      }
    }
    case 'payment_call_refused':
      return {
        title: words.callRefused(venueName, provider),
        body: words.callRefusedBody(
          asText(alert.details.call) ?? '',
          asText(alert.details.code),
          asText(alert.details.requestId),
        ),
      }
    case 'payment_refund_key_refused':
      if (step === 'resolved') {
        return { title: words.refundKeyAccepted(provider), body: words.refundKeyAcceptedBody }
      }
      return {
        title: words.refundKeyRefused(provider),
        body: words.refundKeyRefusedBody(venueName, asText(alert.details.requestId)),
      }
    case 'payment_permission_missing':
      return {
        title: words.permissionMissing(provider),
        body: words.permissionMissingBody(
          asText(alert.details.call) ?? '',
          venueName,
          asText(alert.details.requestId),
        ),
      }
    case 'payment_record_unreadable':
      return { title: words.recordUnreadable(venueName), body: words.recordUnreadableBody }
    case 'prepayment_deduction_unproven':
      return {
        title: words.deductionUnproven(venueName, table),
        body: words.deductionUnprovenBody(source),
      }
    case 'prepayment_refunded_while_deducted':
      return {
        title: words.refundedWhileDeducted(venueName, table),
        body: words.refundedWhileDeductedBody(provider),
      }
    case 'prepayment_disputed_while_deducted':
      return {
        title: words.disputedWhileDeducted(venueName, table),
        body: words.disputedWhileDeductedBody(provider),
      }
    case 'song_report':
      return { title: words.songReport(venueName), body: words.songReportBody }
    // Nothing of the alert's details is read: the words are the venue's name and two fixed
    // sentences, so no address and no word of the provider's can reach a message (D189 point 8).
    case 'song_hold_email_refused':
      return {
        title: words.songHoldEmailRefused(venueName),
        body: words.songHoldEmailRefusedBody,
      }
    // The phase and the failure's codes only, each read back through a fixed list or a code's own
    // pattern: nothing else of the details can reach the words (D189 point 8).
    case 'payment_recovery_failing': {
      const phase = recoveryPhaseOf(alert.details.phase)
      const phaseWords = phase === null ? null : words.recoveryPhases[phase]
      // The resolved line names the phase as the failing line does, so the two pair (#1060).
      if (step === 'resolved') {
        return { title: words.recoveryRecovered(venueName, phaseWords), body: '' }
      }
      return {
        title: words.recoveryFailing(venueName, phaseWords),
        body: words.recoveryFailingBody(failureWordsOf(alert.details)),
      }
    }
    case 'payment_refund_held':
      return {
        title: words.refundHeld(venueName),
        body: words.refundHeldBody(provider, asText(alert.details.paymentId) ?? ''),
      }
    case 'payment_refund_alarm':
      return { title: words.refundAlarm(venueName), body: words.refundAlarmBody }
    case 'payment_refund_route_off':
      if (step === 'resolved') return { title: words.refundRouteBack(venueName), body: '' }
      return {
        title: words.refundRouteOff(venueName),
        // Only a push names the refund's amount; Restro's team chat reads it with none.
        body: words.refundRouteOffBody(
          provider,
          receiver === 'push' ? refundWordsOf(alert.details, context) : null,
        ),
      }
    default:
      return { title: `${venueName}: ${alert.kind}`, body: '' }
  }
}

/** A message marked as a reminder (a pause's own words already say "still"). */
export function reminderMessage(message: AlertMessage, locale: AlertLocale): AlertMessage {
  return { ...message, title: TABLES[locale].reminder(message.title) }
}

/** One message for several: one as it is, more as a list of their titles. */
export function digestMessage(
  messages: readonly AlertMessage[],
  venueName: string,
  locale: AlertLocale,
): AlertMessage {
  const [only] = messages
  if (messages.length === 1 && only !== undefined) return only
  return {
    title: TABLES[locale].digest(messages.length, venueName),
    body: messages.map((message) => message.title).join('\n'),
  }
}

/** A message as Telegram shows it: title, then body. */
export function linkedMessage(message: AlertMessage): string {
  return message.body === '' ? message.title : `${message.title}\n${message.body}`
}

/** `Done by Maria, 02:14`: who answered, at the time on the venue's clocks. */
export function doneLine(
  by: string,
  at: Date,
  timeZone: string,
  locale: AlertLocale = 'en',
): string {
  return TABLES[locale].done(by, clockOf(at, timeZone))
}

/**
 * What stands where a name would in `doneLine` when a person of Restro's team did it (D211). Its
 * Bulgarian carries the ending that „Готово от“ asks for, so it fits nowhere else: the screens
 * have their own words for the team.
 */
export function restroTeamName(locale: AlertLocale): string {
  return TABLES[locale].restroTeam
}

/** What the bot says back to a person who pressed Done. */
export function telegramAnswer(locale: AlertLocale, answer: TelegramAnswer): string {
  return TABLES[locale].answers[answer]
}

/** The text on the Done button under an alert in the venue's Telegram group. */
export function doneButtonText(locale: AlertLocale): string {
  return TABLES[locale].doneButton
}
