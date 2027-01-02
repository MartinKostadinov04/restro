// What the three other Tonight screens draw (#86; plans
// `docs/deliverables/2026-10-27-tonight-{sent-orders,log,end-of-night}-plan.md`), made from core's
// reads by pure functions so the words, the order and the permissions can be tested without a
// database. Plain data, safe to send to the browser: our ids and public fields only (rule 3),
// times as text in the venue's zone, money as minor units (the screen formats it through the
// `money` module).
import {
  REFUSAL_CODES,
  REFUSED_PAUSE_CAUSES,
  type RefusedPauseCause,
  TEAM_PAUSE_CAUSES,
  type TeamPauseCause,
} from '@restro/core'
import { CHANGED_PARTS, type ChangedPart } from '@restro/core/apply'
import {
  type AlertLocale,
  alertMessage,
  type EndedCount,
  type FailureView,
  type LogCard,
  type LogEnded,
  type LogItemName,
  type LogKind,
  type LogLine,
  type LogPage,
  type LogSetUp,
  type NightAccess,
  type NightFixRow,
  type NightRead,
  paymentNumberOf,
  type SentOrderDetail,
  type SentOrderPage,
  type SentOrderRow,
  type StopKind,
  tableLabel,
} from '@restro/core/service'

import { providerDisplayName } from '@/connectors/notices'
import type { PayWhy } from '@/service/payment-why'
import { type Can, canOf } from '@/service/tonight-asks'

import { notEndedWord, type PayWhyOf, paymentWhy } from './payment-why'
import type { ActionRow } from './view'
import { type WhoView, whoView } from './who'

export { type WhoView, whoView }

/** The venue's own time, `HH:mm`, whatever the server's zone is (the CLAUDE.md time rule). */
export function clockIn(timezone: string): (value: Date | string | null) => string | null {
  const hours = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  })
  return (value) => (value === null ? null : hours.format(new Date(value)))
}

// ───────────────────────────── the words of a sent order ─────────────────────────────

/** The state words of a sent order (plan §8, `st_*`). */
export type StateWord =
  | 'waiting'
  | 'sending'
  | 'checking'
  | 'added'
  | 'approval'
  | 'notsent'
  | 'check'

const STATE_WORDS: Readonly<Record<string, StateWord>> = {
  waiting: 'waiting',
  sending: 'sending',
  checking: 'checking',
  added: 'added',
  awaiting_approval: 'approval',
  not_sent: 'notsent',
  unconfirmed: 'check',
}

/** The word of a state code; an unknown state reads as "Check the bill", the cautious one. */
export function stateWord(state: string | null): StateWord | null {
  if (state === null) return null
  return STATE_WORDS[state] ?? 'check'
}

/** The reason words (plan §8, `rs_*`). */
export type ReasonWord =
  | 'soldout'
  | 'refused'
  | 'paused'
  | 'closed'
  | 'hours'
  | 'unreachable'
  | 'price_changed'

const REASON_WORDS: Readonly<Record<string, ReasonWord>> = {
  // The POS says an item ran out, or the item isn't on the POS: the guest sees "sold out".
  item_unavailable: 'soldout',
  item_not_on_pos: 'soldout',
  ordering_paused: 'paused',
  table_closed: 'closed',
  staff_closed: 'closed',
  closing_hour: 'hours',
  pos_unreachable: 'unreachable',
  pos_unavailable: 'unreachable',
  // A price changed before it went in (#1482, #1479).
  price_changed: 'price_changed',
  // The POS can't place it: no POS table for it.
  pos_table_missing: 'refused',
  // Every other refusal the POS can give (`REFUSAL_CODES`).
  ...Object.fromEntries(
    REFUSAL_CODES.filter((code) => code !== 'item_unavailable').map((code) => [code, 'refused']),
  ),
}

/**
 * Codes that sit on a sent order and are rightly worded elsewhere or not at all: the staff
 * answers (shown as the answer), and why an order ended Unconfirmed (the row says "Check the
 * bill" and nothing more).
 */
const SILENT_REASONS: ReadonlySet<string> = new Set([
  'staff_found',
  'staff_not_found',
  'check_timed_out',
  'check_ambiguous',
])

/** The reason's word and whether the code has no word at all (reported, never shown raw). */
export function reasonWordOf(reason: string | null): {
  readonly word: ReasonWord | null
  readonly unknown: boolean
} {
  if (reason === null || SILENT_REASONS.has(reason)) return { word: null, unknown: false }
  const word = REASON_WORDS[reason]
  return word === undefined ? { word: null, unknown: true } : { word, unknown: false }
}

/** Every reason code with a word, for the test that lists what core writes. */
export const REASON_WORD_CODES: readonly string[] = [
  ...Object.keys(REASON_WORDS),
  ...SILENT_REASONS,
]

// ──────────────────────────────── who did it ────────────────────────────────

/** A manager's answers to a payment, as the Log keeps them (`payment.answer`). */
export const PAYMENT_ANSWER_CODES = [
  'receipt_printed',
  'no_receipt',
  'on_till',
  'not_on_till',
  'close_on_till',
  'paid_twice',
] as const

/** One answer a manager gave about a payment. */
export type PaymentAnswerCode = (typeof PAYMENT_ANSWER_CODES)[number]

const answerCodeOf = (value: string | null): PaymentAnswerCode | null =>
  (PAYMENT_ANSWER_CODES as readonly (string | null)[]).includes(value)
    ? (value as PaymentAnswerCode)
    : null

// ───────────────────────────────── sent orders ─────────────────────────────────

/** What the screens know about the actor: the controls the server would refuse are not drawn. */
export interface Frame {
  readonly venueId: string
  /** The POS' name for `{source}`. */
  readonly source: string
  readonly currency: string
  readonly device: boolean
  /**
   * Whether a write must name a person before it runs: true on a shared device nobody is on, false
   * on a person's own session and on a shared device whose person is still on it (their PIN started
   * their own short session, D141 12.11, #324). `device` stays true there: the controls a shared
   * device shows and the tips it hides do not change because somebody typed a PIN.
   */
  readonly asks: boolean
  readonly can: Can
  /** `account.connect`: the end of night's "paying is still paused" row offers Reconnect. */
  readonly canConnect: boolean
  /** `records.export`: the Log's "Export" is drawn only then (#87). */
  readonly canExport: boolean
  /** `records.download`: the end of the night as a file. */
  readonly canDownload: boolean
  readonly timezone: string
  /** The venue's current service day (`YYYY-MM-DD`). */
  readonly today: string
  /** The hour the service day ends (`HH:mm`). */
  readonly dayEndsAt: string
  readonly now: string
}

export function frameOf(
  access: NightAccess,
  input: {
    readonly venueId: string
    readonly source: string
    readonly now: Date
    /** A person's own short session is on this shared device: no write asks for a PIN (#324). */
    readonly remembered?: boolean
  },
): Frame {
  return {
    venueId: input.venueId,
    source: input.source,
    currency: access.venue.currency,
    device: access.device,
    asks: access.device && input.remembered !== true,
    can: canOf(access.keys),
    canConnect: access.keys.includes('account.connect'),
    canExport: access.keys.includes('records.export'),
    canDownload: access.keys.includes('records.download'),
    timezone: access.venue.timezone,
    today: access.today,
    dayEndsAt: access.venue.dayEndsAt,
    now: input.now.toISOString(),
  }
}

/** One sent order on a row. */
export interface SentRowView {
  readonly id: string
  readonly reference: string
  readonly tableId: string
  readonly table: string
  readonly numbered: boolean
  readonly itemCount: number
  readonly totalMinor: number
  readonly state: StateWord
  readonly reason: ReasonWord | null
  readonly time: string
  /** When Restro found it on the bill by itself, `HH:mm`. */
  readonly landedAt: string | null
  readonly answer: {
    readonly answer: 'found' | 'not_found'
    readonly by: WhoView
  } | null
}

/** The day's sent orders as the list draws them. */
export interface SentListView {
  readonly day: string
  readonly rows: readonly SentRowView[]
  readonly hasMore: boolean
  readonly counts: SentOrderPage['counts']
}

export function sentRowView(row: SentOrderRow, clock: ReturnType<typeof clockIn>): SentRowView {
  return {
    id: row.id,
    reference: row.reference,
    tableId: row.tableId,
    table: row.table,
    numbered: row.numbered,
    itemCount: row.itemCount,
    totalMinor: row.totalMinor,
    state: stateWord(row.state) ?? 'check',
    reason: reasonWordOf(row.reason).word,
    time: clock(row.createdAt) ?? '',
    landedAt: clock(row.landedAt),
    answer:
      row.answer === null
        ? null
        : { answer: row.answer.answer, by: whoView(row.answer.who, row.answer.via) },
  }
}

export function sentListView(page: SentOrderPage, timezone: string): SentListView {
  const clock = clockIn(timezone)
  return {
    day: page.day,
    rows: page.rows.map((row) => sentRowView(row, clock)),
    hasMore: page.hasMore,
    counts: page.counts,
  }
}

/** Reason codes on a page that have no word: reported by the loader, never drawn raw. */
export function unknownReasons(rows: readonly { readonly reason: string | null }[]): string[] {
  return [
    ...new Set(rows.flatMap((row) => (reasonWordOf(row.reason).unknown ? [row.reason ?? ''] : []))),
  ]
}

/** One step of a sent order in its sheet. */
export interface StepView {
  readonly time: string
  readonly landedLate: boolean
  readonly state: StateWord | null
  readonly reason: ReasonWord | null
  /** A staff answer to an Unconfirmed one, by its words. */
  readonly answer: 'found' | 'not_found' | null
  readonly by: WhoView
}

/** Everything about one sent order (plan O4). */
export interface SentDetailView {
  readonly row: SentRowView
  readonly lines: readonly {
    /** Our own item id: what the sold-out tap names (#437). */
    readonly itemId: string
    readonly qty: number
    readonly name: string
    readonly options: readonly string[]
    readonly note: string | null
    /** The item carries tonight's sold-out mark. */
    readonly soldOut: boolean
    /** Off sale elsewhere (the POS's flag or another layer): words only, no tap (rule 5). */
    readonly offSale: 'till' | 'other' | null
  }[]
  /**
   * It has joined a POS bill. Neither POS gives staff a bill number we store (sim-pos ids are
   * internal, barsy's account_id is not the number shown at the till), so the sheet names the
   * table of `row` and never the POS's own reference.
   */
  readonly onBill: boolean
  readonly steps: readonly StepView[]
}

export function sentDetailView(detail: SentOrderDetail, timezone: string): SentDetailView {
  const clock = clockIn(timezone)
  return {
    row: sentRowView(detail.order, clock),
    lines: detail.lines.map((line) => ({
      itemId: line.itemId,
      qty: line.qty,
      name: line.name,
      options: line.optionNames,
      note: line.note,
      soldOut: line.soldOut,
      offSale: line.offSale,
    })),
    onBill: detail.posBillRef !== null,
    steps: detail.steps.map((step) => ({
      time: clock(step.at) ?? '',
      landedLate: step.kind === 'sent_order.landed_late',
      state: step.kind === 'sent_order.landed_late' ? null : stateWord(step.toState),
      reason: reasonWordOf(step.reason).word,
      answer:
        step.reason === 'staff_found'
          ? 'found'
          : step.reason === 'staff_not_found'
            ? 'not_found'
            : null,
      by: whoView(step.who, step.via),
    })),
  }
}

// ──────────────────────────────────── the Log ────────────────────────────────────

/** The words of a pause's cause (`lg_cz_*`); null for a cause with none, so no code shows. */
export type CauseWord =
  | 'staff'
  | 'unconfirmed'
  | 'guard'
  | 'vanished'
  | 'unreachable'
  | RefusedPauseCause
  /** Restro's team must fix it (#919): Restro can't read the POS's answers. */
  | TeamPauseCause
  /** A connection pause whose cause has no words of its own (#921): "a problem with {source}". */
  | 'other'

const CAUSE_WORDS: Readonly<Record<string, CauseWord>> = {
  staff: 'staff',
  order_unconfirmed: 'unconfirmed',
  unconfirmed_orders: 'unconfirmed',
  guard_tripped: 'guard',
  table_vanished: 'vanished',
  pos_unreachable: 'unreachable',
  ...Object.fromEntries(REFUSED_PAUSE_CAUSES.map((cause) => [cause, cause])),
  ...Object.fromEntries(TEAM_PAUSE_CAUSES.map((cause) => [cause, cause])),
}

/**
 * The words of a pause line's cause. A connection pause with a cause that has no words says "a
 * problem" (#921); any other line with none has no words, so no code shows.
 */
function causeWordOf(line: LogLine): CauseWord | null {
  if (line.cause === null) return null
  const word = CAUSE_WORDS[line.cause]
  if (word !== undefined) return word
  return line.kind === 'pause.started' && line.scope?.kind === 'connection' ? 'other' : null
}

/** The words of a changed setting (`lg_w_*`, S15): which part of the settings it was. */
export type SettingWord =
  | 'pay_table'
  | 'table_tag'
  | 'table_link'
  | 'tables_removed'
  | 'tables_archived'
  | 'hours'
  | 'limits'
  | 'location'
  | 'calls'
  | 'alerts'
  | 'telegram'
  | 'pay_rule'
  | 'paying'
  | 'payments'
  | 'refunds'
  | 'menu_languages'
  | 'setting'

/** The part of the ordering settings each key belongs to, as Settings groups them. */
const ORDERING_KEY_WORDS: Readonly<Record<string, SettingWord>> = {
  serviceHours: 'hours',
  closedDayHours: 'hours',
  preOpeningCheck: 'hours',
  capMinor: 'limits',
  pacePer15Minutes: 'limits',
  locationCheck: 'location',
  spot: 'location',
  radiusMetres: 'location',
  passMinutes: 'location',
  callLapseMinutes: 'calls',
  alertRecipientUserIds: 'alerts',
  telegramChatId: 'telegram',
}

/** The word of each `settings.changed` reason that names one part whatever its keys. */
const SETTING_REASON_WORDS: Readonly<Record<string, SettingWord>> = {
  payment_table: 'pay_table',
  // The owner's tag of a POS table (D194): Not assigned, Guest or Payment.
  table_tag: 'table_tag',
  // A Guest table linked to another POS table (Change), the owner's Remove now, and the worker's
  // automatic archive of gone tables (D194, D195).
  table_linked: 'table_link',
  tables_removed: 'tables_removed',
  tables_archived: 'tables_archived',
  telegram_linked: 'telegram',
  telegram_left: 'telegram',
  pay_first: 'pay_rule',
  paying: 'paying',
  payments_connect: 'payments',
  payments_connected: 'payments',
  payments_disconnect: 'payments',
  payments_check: 'payments',
  payments_lost: 'payments',
  // An owner switching Restro's own refunds back on after the tripwire stopped them (#451).
  refund_route: 'refunds',
  // The languages guests read the menus in (D218).
  languages: 'menu_languages',
}

/**
 * The word of a reason whose entry keeps its keys, for an entry that kept none (written before
 * keys were kept): the alerts form saves recipients and the Telegram chat, so its keys say which.
 */
const KEYED_REASON_WORDS: Readonly<Record<string, SettingWord>> = {
  alerts: 'alerts',
  telegram_unlinked: 'telegram',
}

/**
 * Which settings a `settings.changed` line changed, by the part of Settings they sit in (S15): the
 * reason where it names one part, else the keys the entry kept, each by its part. A key with no
 * part of its own adds "a setting" after the named ones, so nothing changed goes unsaid. An entry
 * with no keys says its reason's part, or "a setting".
 */
export function settingWordsOf(reason: string | null, keys: readonly string[]): SettingWord[] {
  const named = SETTING_REASON_WORDS[reason ?? '']
  if (named !== undefined) return [named]
  if (keys.length === 0) return [KEYED_REASON_WORDS[reason ?? ''] ?? 'setting']
  const words = [...new Set(keys.flatMap((key) => ORDERING_KEY_WORDS[key] ?? []))]
  const unnamed = keys.some((key) => ORDERING_KEY_WORDS[key] === undefined)
  return unnamed ? [...words, 'setting'] : words
}

/** What Restro's team changed (`lg_rw_*`, D211); null for a part this version does not know. */
const changedPartOf = (reason: string | null): ChangedPart | null =>
  CHANGED_PARTS.find((part) => part === reason) ?? null

/** The words of a guard (`lg_g_*`). */
export type GuardWord = 'cap' | 'pace' | 'rate' | 'pin' | 'other'

const GUARD_WORDS: Readonly<Record<string, GuardWord>> = {
  order_cap: 'cap',
  order_pace: 'pace',
  order_rate: 'rate',
  pin_wrong: 'pin',
}

/** What a payment was for (#1290). A song request is named as its money rows name it. */
export interface PaidForView {
  readonly of: 'table' | 'song' | 'booking'
  readonly song: { readonly title: string | null; readonly artist: string | null } | null
  readonly paymentNumber: string
}

/** One guest's part of a group payment that stopped (#1290). */
export interface PaymentPartView {
  readonly amountMinor: number
  /** The card's state code, worded as a payment's. */
  readonly state: string
  /** It was charged, and giving the money back did not go through. */
  readonly refundFailed: boolean
  /** Why it stopped, where its payment's own line does not say it. */
  readonly because?: PayWhy
}

/** One Log line, with the semantic parts its sentence is made of. */
export interface LogLineView {
  readonly seq: number
  readonly time: string
  readonly kind: LogKind
  readonly table: string | null
  readonly numbered: boolean
  readonly sentOrderId: string | null
  readonly reference: string | null
  /** The state a sent order moved to, as its word. */
  readonly state: StateWord | null
  readonly reason: ReasonWord | null
  readonly answer: 'found' | 'not_found' | null
  readonly by: WhoView
  readonly scope: LogLine['scope']
  readonly cause: CauseWord | null
  /** The alert's own title, in the admin's language. */
  readonly alertTitle: string | null
  readonly guard: GuardWord | null
  /** Which settings a `settings.changed` line changed, as words (S15); empty for other lines. */
  readonly setting: readonly SettingWord[]
  /** What a `restro.changed` line changed (D211); absent on every other line. */
  readonly changed?: ChangedPart | null
  readonly subject: string | null
  /** A step of setting up a person's phone or a shared tablet (#1280), on the lines about one. */
  readonly setUp?: Omit<LogSetUp, 'giver'> & { readonly giver: WhoView | null }
  /** What a role holds now, as a count (#366): the Log line says it in words. */
  readonly heldCount: number | null
  /** A table opened for phones outside opening hours, which staff confirmed (#1338). */
  readonly outsideHours: boolean
  /** How many codes one `table_code.revealed` entry showed (several tables at once). */
  readonly codeCount: number | null
  readonly amountMinor: number | null
  /** Part 2's payment state word key (empty until #115 fills `PAYMENT_STATE_WORDS`). */
  readonly paymentState: string | null
  /**
   * Why a payment step was logged where it is not a new state of the money (S20): the payment
   * table freed after the charge, or the hold's release refused. Null for every other line.
   */
  readonly paymentReason: 'table_freed' | 'release_refused' | null
  /**
   * The step where a payment ended because its provider refused Restro's access (#1290): recorded
   * only once it is certain the card is never charged. `provider` names who refused.
   */
  readonly accessRefused: boolean
  /** The answer a manager gave, by its own words: never a receipt word for a till answer. */
  readonly paymentAnswer: PaymentAnswerCode | null
  /** The payment a line is about, for its sheet. */
  readonly paymentId: string | null
  /** The payment provider's name for a refund or dispute line (#222); null where it is not known. */
  readonly provider: string | null
  /** A dispute line's state (`payment.dispute`), a refund line's `failed` (#222). */
  readonly disputeState: 'open' | 'won' | 'lost' | 'none' | null
  readonly refundFailed: boolean
  /** A refund made outside Restro that its provider still held at this line (#1398). */
  readonly refundHeld?: boolean
  /** A refund whose end isn't known because its provider's complete list lost it (#1412). */
  readonly refundNotListed?: boolean
  /** A storno line taken back by Undo (#222). */
  readonly stornoUndone: boolean
  /** A "Got it" line taken back by Undo (#234). */
  readonly refundSeenUndone: boolean
  /**
   * Where a refund Restro sent for a line marked "Not served" stands (148): asked by a person, sent
   * to the provider, confirmed by its list, or did not go through. Only on those entries.
   */
  readonly refundStep?: 'requested' | 'sent' | 'confirmed' | 'failed'
  /** A `payment.refund_answered` line (#1290): what the person recorded, or `undone`. */
  readonly refundAnswer?: 'refunded' | 'not_refunded' | 'undone'
  /** A `payment.no_receipt` line taken back by Undo (#1290). */
  readonly noReceiptUndone?: boolean
  readonly sentOrdersOfDay: number | null
  /** The bills still open when the night ended (#332); null for any other entry. */
  readonly openBills: number | null
  /** A `night.closed` an admin wrote before the closing hour (#332). */
  readonly endedEarly: boolean
  /**
   * A reservation entry's own code (#323): what the thing became — the party's status, the spots
   * held or freed, a plan or a guest record kept, removed or erased. Null for every other kind.
   */
  readonly reservationStatus: string | null
  /**
   * A song-request entry's own code (#521): what the request, its greeting, its money, the door or
   * the settings became. The DJ's reason for not playing a request is in the entry's details and
   * belongs to his own screen, not to this line. Null for every other kind.
   */
  readonly songStatus: string | null
  /**
   * Whether the line is a greeting's own order (D203) or a song's, read off the request itself, so
   * the Log's words say which it was. Null for every line that names no request.
   */
  readonly songGreeting: boolean | null
  /**
   * A song-request report's reason code (#530: `song`, `greeting`, `money` or `other`), which the
   * sentence names. A fixed code and never a note; null for every other line.
   */
  readonly songReason: string | null
  /** For `paying.stopped` only (#1290): Restro's own key was refused, not the venue's account. */
  readonly restroKey?: boolean
  /**
   * For `payment_account.removed` only (#1290): the venue's account at the provider was closed, or
   * only Restro's access to it removed; and whether it is an account the venue used before.
   */
  readonly accountRemoved?: { readonly closed: boolean; readonly earlier: boolean }
  /** A waiter call entry's kinds (#180): the one asked for, or all of a call that ended. */
  readonly callKinds: readonly string[]
  /** The Undo of "Handled" (RR-58): a `waiter_call.done` line that opens the call again. */
  readonly callUndone: boolean
  /**
   * A paper receipt's mark (#200), for `receipt.brought` lines only: `undone` is Undo of the mark
   * (the receipt is to be brought again), `paymentNumber` the number the guest shows.
   */
  readonly receipt?: { readonly undone: boolean; readonly paymentNumber: string | null }
  /**
   * A sold-out line's items (#514), by the guest menu's names in the reader's language, and how
   * many it named that no published menu holds any more (worded as "and N more", never an id).
   * Only on `sold_out.marked` and `sold_out.cleared` lines.
   */
  readonly soldOut?: {
    readonly names: readonly string[]
    readonly unnamed: number
    /** Marked in the Studio (#516) rather than in Tonight. */
    readonly studio: boolean
  }
  /**
   * Why a connection pause started (#918), on its `pause.started` line: the failure's class and
   * time, its fixed codes for Restro's team only. Absent where none was kept.
   */
  readonly failure?: FailureView
  /**
   * A line that stopped payments (#1290): what kind of stop it was, whether card payments in the
   * app were on and stopped with it, and how many payments it ended, counted when it was read.
   * Null `ended` is a stop that ended none.
   */
  readonly stop?: {
    readonly kind: StopKind
    readonly payingPaused: boolean
    readonly ended: EndedCount | null
  }
  /** A line where a payment ended because of a stop (#1290): which one, and where it is read. */
  readonly why?: {
    readonly seq: number
    readonly kind: StopKind
    readonly provider: string | null
    /** The stop's own service day, and when it came: with its date where this line's day differs. */
    readonly day: string
    readonly when: string
  }
  /**
   * A `payment.late_answer` line (#1290): what the provider said after the payment had ended, and
   * what the payment was for. A song request is named as its money rows name it.
   */
  readonly lateAnswer?: PaidForView & { readonly charged: boolean }
  /** What the payment of a line was for (#1290): where the sentence says how it stands. */
  readonly paidFor?: PaidForView
  /** Why a payment ended, where no stop's own line is linked (`why`), or why it is stuck (#1290). */
  readonly because?: PayWhy
  /**
   * A payment Restro could not finish by itself (#1290): not ended after a removal (`word` is the
   * reason's message key), not moving on from `state`, or charged with nothing recorded.
   */
  readonly stuck?:
    | { readonly kind: 'not_ended'; readonly word: string | null }
    | { readonly kind: 'not_moving'; readonly state: string | null }
    | { readonly kind: 'charge_not_recorded' }
  /** The cards of a group payment that stopped, on the line that says how it stands (#1290). */
  readonly parts?: readonly PaymentPartView[]
  /** What the provider said after the payment had ended: only in a stop's list of payments (#1290). */
  readonly laterAnswers?: readonly {
    readonly charged: boolean
    readonly provider: string | null
    readonly when: string
  }[]
  /** The night a line is of, as a date: only on a payment listed under a stop of another night. */
  readonly date?: string
}

/**
 * An item's guest-menu name in the reader's language: the locale of that language (`bg_BG` for
 * `bg`), else the menu's default language, else the first text the item has, as the composer
 * falls back. Null for none.
 */
export function menuTextIn(locale: AlertLocale, item: LogItemName | null): string | null {
  if (item === null) return null
  const entries = Object.entries(item.name).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
  )
  const own = entries.find(([key]) => key === locale || key.startsWith(`${locale}_`))
  const fallback = entries.find(([key]) => key === item.defaultLocale)
  return (own ?? fallback ?? entries[0])?.[1] ?? null
}

/** `26 October` / `26 октомври` for a service day. */
function dateIn(locale: AlertLocale, day: string): string {
  return new Intl.DateTimeFormat(locale === 'bg' ? 'bg-BG' : 'en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`))
}

/** The stops whose own line already says that card payments in the app stopped. */
const SAYS_PAYING_STOPPED: ReadonlySet<StopKind> = new Set(['restro_key', 'outage'])

/** What a line's payment was for, by the request or the table its line names. */
function paidForOf(line: LogLine): PaidForView {
  const song = line.song ?? null
  return {
    of: song !== null ? 'song' : line.table !== null ? 'table' : 'booking',
    song: song === null ? null : { title: song.title, artist: song.artist },
    paymentNumber: line.paymentId === null ? '' : paymentNumberOf(line.paymentId),
  }
}

/** Which of the approved word lists a line's payment has. */
function whyOf(line: LogLine): PayWhyOf {
  if (line.kind === 'payment.state') return 'table'
  if (line.kind === 'reservation.prepayment') return 'booking'
  if (line.kind === 'song_request.money') return line.songKind === 'greeting' ? 'greeting' : 'song'
  const { of } = paidForOf(line)
  return of === 'song' && line.songKind === 'greeting' ? 'greeting' : of
}

/** The time something came, with its date where that is another night than the line's own. */
const whenOf = (
  at: Date | string,
  day: string | null,
  line: LogLine,
  { clock, locale }: { clock: ReturnType<typeof clockIn>; locale: AlertLocale },
): string => {
  const time = clock(at) ?? ''
  return day === null || day === line.day ? time : `${dateIn(locale, day)}, ${time}`
}

const STUCK_KINDS: readonly LogKind[] = ['payment.not_ended', 'payment.team_told']

/** What a line says of how its payment ended or got stuck, beside its sentence (#1290). */
function endingOf(
  line: LogLine,
  input: { clock: ReturnType<typeof clockIn>; locale: AlertLocale },
): Pick<LogLineView, 'because' | 'laterAnswers' | 'paidFor' | 'parts' | 'stuck'> {
  const of = whyOf(line)
  const provider = providerDisplayName(line.providerKind)
  const stuck: LogLineView['stuck'] =
    line.kind === 'payment.not_ended'
      ? { kind: 'not_ended', word: notEndedWord(line.reason, of) }
      : line.kind !== 'payment.team_told'
        ? undefined
        : line.reason === 'charge_not_recorded'
          ? { kind: 'charge_not_recorded' }
          : { kind: 'not_moving', state: line.toState }
  // A line that already says why has no second one: the stop's own line, a refused access, a step
  // that is no new state of the money, a line that lists its cards.
  const said =
    line.why !== undefined ||
    line.cause === 'access_refused' ||
    line.reason === 'table_freed' ||
    line.reason === 'release_refused' ||
    stuck?.kind === 'charge_not_recorded' ||
    // Each card the line lists says its own why, and the others were charged; who cancelled ended them
    // all (#1412).
    (line.cards !== undefined && line.cards.length > 0 && line.because?.reason !== 'cancelled')
  const because =
    said || line.because === undefined
      ? null
      : paymentWhy({
          of,
          state: line.toState,
          reason: line.because.reason,
          provider,
          stuck: stuck !== undefined,
          pausedBy: line.because.pausedBy,
          cancelledBy: line.because.cancelledBy ?? null,
          by: line.because.by === null ? null : whoView(line.because.by, null),
        })
  return {
    ...(stuck === undefined ? {} : { stuck }),
    ...(STUCK_KINDS.includes(line.kind) || line.kind === 'song_request.money'
      ? { paidFor: paidForOf(line) }
      : {}),
    ...(because === null ? {} : { because }),
    ...(line.cards === undefined || line.cards.length === 0
      ? {}
      : { parts: paymentPartsOf(line.cards, line.why === undefined) }),
    ...(line.laterAnswers === undefined || line.laterAnswers.length === 0
      ? {}
      : {
          laterAnswers: line.laterAnswers.map((answer) => ({
            charged: answer.charged,
            provider: providerDisplayName(answer.providerKind),
            when: whenOf(answer.at, answer.day, line, input),
          })),
        }),
  }
}

/** The cards that stopped as a screen draws them; `withWhy` false where a stop's line says why. */
export function paymentPartsOf(
  cards: readonly LogCard[],
  withWhy: boolean,
): readonly PaymentPartView[] {
  return cards.map((card) => {
    const { amountMinor, state, refundFailed, reason } = card
    const because = withWhy
      ? paymentWhy({
          of: 'card',
          state,
          reason,
          provider: providerDisplayName(card.providerKind),
          cancelledBy: card.cancelledBy ?? null,
          by: card.by ? whoView(card.by, null) : null,
        })
      : null
    return { amountMinor, state, refundFailed, ...(because === null ? {} : { because }) }
  })
}

/** The Log's day as the screen draws it. */
export interface LogView {
  readonly day: string
  readonly today: boolean
  readonly rows: readonly LogLineView[]
  readonly hasMore: boolean
  readonly days: readonly string[]
}

/**
 * The reservations' kinds (#323). Each of their entries says in its `to_state` what the thing
 * became — the party's status, the spots held or freed, a plan kept or removed, a guest's record
 * listed, archived or erased — and the Log's sentence picks the word for it. Nothing else of the
 * entry reaches the screen: a guest's name and number are never in the Log (D140).
 */
/** The song-request kinds whose `to_state` is the line's own code (#521). */
const SONG_KINDS = new Set<string>([
  'song_request.asked',
  'song_request.supported',
  'song_request.status',
  'song_request.money',
  'song_request.report',
  'songs.door',
  'songs.night_end',
  'song_settings.changed',
])

const RESERVATION_KINDS = new Set<string>([
  'reservation.created',
  'reservation.changed',
  'reservation.status',
  'reservation.spots',
  'reservation.restored',
  'reservation.pay_rule',
  'prepayment.receipt',
  'reservation.prepayment',
  'reservation.money',
  'night.closed',
  'plan.changed',
  'spot.changed',
  'reservation_settings.changed',
  'guest.changed',
  'guest.erased',
])

export function logLineView(
  line: LogLine,
  input: {
    readonly clock: ReturnType<typeof clockIn>
    readonly locale: AlertLocale
    readonly source: string
    readonly venueName: string
  },
): LogLineView {
  const alerting =
    line.kind === 'alert.raised' || line.kind === 'alert.done' || line.kind === 'alert.cleared'
  const itemNames = line.items.map((name) => menuTextIn(input.locale, name))
  const named = itemNames.filter((name): name is string => name !== null)
  // An item alert names its one item (an out-of-stock notice, #514): by the guest menu's name.
  const alertItem = named[0]
  const answered =
    line.kind === 'sent_order.state' && line.reason !== null
      ? line.reason === 'staff_found'
        ? 'found'
        : line.reason === 'staff_not_found'
          ? 'not_found'
          : null
      : null
  return {
    seq: line.seq,
    time: input.clock(line.at) ?? '',
    kind: line.kind,
    table: line.table,
    numbered: line.numbered,
    sentOrderId: line.sentOrderId,
    reference: line.reference,
    state: line.kind === 'sent_order.state' ? stateWord(line.toState) : null,
    reason: line.kind === 'sent_order.state' ? reasonWordOf(line.reason).word : null,
    answer: answered,
    by: whoView(line.who, line.via),
    scope: line.scope,
    cause: causeWordOf(line),
    alertTitle: alerting
      ? alertMessage(
          {
            kind: line.reason ?? '',
            details:
              line.scope?.kind === 'bar'
                ? { scope: 'bar', barName: line.scope.name }
                : alertItem !== undefined
                  ? { name: alertItem }
                  : // A payment's alert with no table is a song request's (#796) where the line names
                    // the request, else a booking's prepayment (#657, #661).
                    line.paymentId !== null && line.table === null
                    ? {
                        ...(typeof line.songRequestId === 'string'
                          ? { songRequestId: line.songRequestId }
                          : { booking: true }),
                        // One about a refund says so, whoever's payment it is (#1290).
                        ...(line.alertSaid?.step === undefined
                          ? {}
                          : { step: line.alertSaid.step }),
                        // What is wrong with a stuck song payment (#1214).
                        ...(line.alertSaid?.code === undefined
                          ? {}
                          : { code: line.alertSaid.code }),
                        // A refund with nobody knowing of a receipt (#1412).
                        ...(line.alertSaid?.receiptNotKnown === undefined
                          ? {}
                          : { receiptNotKnown: line.alertSaid.receiptNotKnown }),
                      }
                    : // A floor alert's count of tables (#960).
                      typeof line.alertCount === 'number'
                      ? { count: line.alertCount }
                      : (line.alertSaid ?? {}),
          },
          {
            locale: input.locale,
            venueName: input.venueName,
            tableLabel:
              line.table === null
                ? null
                : tableLabel(
                    input.locale,
                    line.numbered
                      ? { name: null, number: line.table }
                      : { name: line.table, number: null },
                  ),
            source: input.source,
            provider: providerDisplayName(line.providerKind),
          },
          'new',
        ).title
      : null,
    guard: line.kind === 'guard.tripped' ? (GUARD_WORDS[line.reason ?? ''] ?? 'other') : null,
    setting: line.kind === 'settings.changed' ? settingWordsOf(line.reason, line.settingKeys) : [],
    ...(line.kind === 'restro.changed' ? { changed: changedPartOf(line.reason) } : {}),
    subject: line.subject,
    ...(line.setUp === undefined
      ? {}
      : {
          setUp: {
            ...line.setUp,
            giver: line.setUp.giver === null ? null : whoView(line.setUp.giver, null),
          },
        }),
    heldCount: line.heldCount,
    outsideHours: line.outsideHours,
    codeCount: line.codeCount,
    amountMinor: line.amountMinor,
    paymentState: line.kind === 'payment.state' ? line.toState : null,
    paymentReason:
      line.kind === 'payment.state' &&
      (line.reason === 'table_freed' || line.reason === 'release_refused')
        ? line.reason
        : null,
    accessRefused: line.kind === 'payment.state' && line.cause === 'access_refused',
    paymentAnswer: line.kind === 'payment.answered' ? answerCodeOf(line.toState) : null,
    paymentId: line.paymentId,
    provider: providerDisplayName(line.providerKind),
    disputeState:
      line.kind === 'payment.dispute'
        ? line.toState === 'open' || line.toState === 'won' || line.toState === 'lost'
          ? line.toState
          : 'none'
        : null,
    refundFailed: line.kind === 'payment.refund_seen' && line.toState === 'failed',
    ...(line.kind === 'payment.refund_seen' && line.toState === 'held' ? { refundHeld: true } : {}),
    ...(line.kind === 'payment.refund_unknown' && line.reason === 'not_listed'
      ? { refundNotListed: true }
      : {}),
    stornoUndone: line.kind === 'payment.storno' && line.toState === 'open',
    refundSeenUndone: line.kind === 'payment.refund_failed_seen' && line.toState === 'open',
    ...(line.kind === 'payment.refund_requested' || line.kind === 'payment.refund_sent'
      ? {
          refundStep:
            line.toState === 'sent' || line.toState === 'confirmed' || line.toState === 'failed'
              ? line.toState
              : ('requested' as const),
        }
      : {}),
    ...(line.kind === 'payment.refund_answered'
      ? {
          refundAnswer:
            line.toState === 'refunded' || line.toState === 'not_refunded'
              ? line.toState
              : ('undone' as const),
        }
      : {}),
    ...(line.kind === 'payment.no_receipt' ? { noReceiptUndone: line.toState === 'open' } : {}),
    sentOrdersOfDay: line.sentOrdersOfDay,
    openBills: line.openBills,
    endedEarly: line.kind === 'night.closed' && line.reason === 'ended_early',
    reservationStatus: RESERVATION_KINDS.has(line.kind) ? line.toState : null,
    songStatus: SONG_KINDS.has(line.kind) ? line.toState : null,
    songGreeting: (line.songKind ?? null) === null ? null : line.songKind === 'greeting',
    songReason: line.kind === 'song_request.report' ? line.reason : null,
    ...(line.kind === 'paying.stopped' ? { restroKey: line.reason === 'restro_key' } : {}),
    ...(line.kind === 'payment_account.removed'
      ? {
          accountRemoved: {
            closed: line.reason === 'account_closed',
            earlier: line.earlierAccount === true,
          },
        }
      : {}),
    callKinds: line.callKinds,
    callUndone: line.kind === 'waiter_call.done' && line.toState === 'open',
    ...(line.kind === 'receipt.brought'
      ? {
          receipt: {
            undone: line.toState === 'to_bring',
            paymentNumber: line.paymentId === null ? null : paymentNumberOf(line.paymentId),
          },
        }
      : {}),
    ...(line.failure === null ? {} : { failure: line.failure }),
    ...(line.kind === 'sold_out.marked' || line.kind === 'sold_out.cleared'
      ? {
          soldOut: {
            names: named,
            unnamed: itemNames.length - named.length,
            studio: line.via === 'studio',
          },
        }
      : {}),
    ...(line.stop === undefined
      ? {}
      : {
          stop: {
            kind: line.stop.kind,
            payingPaused: line.stop.payingStopped && !SAYS_PAYING_STOPPED.has(line.stop.kind),
            ended: line.stop.ended,
          },
        }),
    ...(line.why === undefined
      ? {}
      : {
          why: {
            seq: line.why.seq,
            kind: line.why.kind,
            provider: providerDisplayName(line.why.providerKind),
            day: line.why.day,
            when: whenOf(line.why.at, line.why.day, line, input),
          },
        }),
    ...(line.kind === 'payment.late_answer'
      ? { lateAnswer: { charged: line.toState === 'charged', ...paidForOf(line) } }
      : {}),
    ...endingOf(line, input),
  }
}

/**
 * The payments a stop ended (#1290), each as its line in the Log. A payment that ended on another
 * night than the stop says which; none says why again, under the stop itself.
 */
export function logEndedView(
  ended: LogEnded,
  input: {
    readonly timezone: string
    readonly locale: AlertLocale
    readonly source: string
    readonly venueName: string
  },
): readonly LogLineView[] {
  const { timezone, ...rest } = input
  const clock = clockIn(timezone)
  return ended.rows.map((line) => {
    const { why: _why, because: _because, ...own } = logLineView(line, { clock, ...rest })
    const view: LogLineView =
      own.parts === undefined
        ? own
        : { ...own, parts: own.parts.map(({ because: _cards, ...part }) => part) }
    const day = line.day ?? null
    return day === null || day === ended.day ? view : { ...view, date: dateIn(input.locale, day) }
  })
}

export function logView(
  page: LogPage,
  input: {
    readonly timezone: string
    readonly locale: AlertLocale
    readonly source: string
    readonly venueName: string
  },
): LogView {
  const clock = clockIn(input.timezone)
  return {
    day: page.day,
    today: page.today,
    rows: page.rows.map((line) =>
      logLineView(line, {
        clock,
        locale: input.locale,
        source: input.source,
        venueName: input.venueName,
      }),
    ),
    hasMore: page.hasMore,
    days: page.days,
  }
}

// ──────────────────────────────── the end of the night ────────────────────────────────

/** An answered problem on an earlier night (section 1): the answer and who gave it. */
export interface AnsweredFixView {
  readonly sentOrderId: string
  readonly reference: string
  readonly table: string
  readonly numbered: boolean
  readonly answer: 'found' | 'not_found'
  readonly by: WhoView
}

/** The end of one night as the page draws it. */
export interface NightView {
  readonly day: string
  readonly today: boolean
  readonly hasService: boolean
  readonly dayEndsAt: string
  /** Staff ended this night: the page offers no "End the night" (S13). */
  readonly ended: boolean
  /** When staff ended it, `HH:mm` in the venue's zone; null while it has not been ended. */
  readonly endedAt: string | null
  readonly full: boolean
  readonly days: readonly string[]
  /** Section 1: problems that still wait for an answer, as screen 1's rows. */
  readonly fix: readonly ActionRow[]
  readonly answered: readonly AnsweredFixView[]
  readonly sent: SentListView
  readonly totals: NightRead['totals']
  /** The door's counts: null where the venue works no reservations (#408). */
  readonly reservations: NightRead['reservations']
  /** Payments, captured, tips and the unconfirmed: `records.money` only, else null. */
  readonly money: NightRead['money']
}

function fixRow(row: NightFixRow, clock: ReturnType<typeof clockIn>): ActionRow {
  return {
    id: row.alertId ?? row.sentOrderId,
    kind: 'check',
    tableId: row.tableId,
    table: row.table,
    numbered: row.numbered,
    at: row.at.toISOString(),
    check: {
      alertId: row.alertId ?? '',
      sentOrderId: row.sentOrderId,
      reference: row.reference,
      items: row.items,
      sentAt: clock(row.sentAt),
      billBeforeMinor: row.billBeforeMinor,
      landedAt: clock(row.landedAt),
    },
  }
}

export function nightView(night: NightRead, timezone: string): NightView {
  const clock = clockIn(timezone)
  return {
    day: night.day,
    today: night.today,
    hasService: night.hasService,
    dayEndsAt: night.dayEndsAt,
    ended: night.ended,
    endedAt: clock(night.endedAt),
    full: night.full,
    days: night.days,
    fix: night.fix.filter((row) => row.answer === null).map((row) => fixRow(row, clock)),
    answered: night.fix.flatMap((row) =>
      row.answer === null
        ? []
        : [
            {
              sentOrderId: row.sentOrderId,
              reference: row.reference,
              table: row.table,
              numbered: row.numbered,
              answer: row.answer.answer,
              by: whoView(row.answer.who, row.answer.via),
            },
          ],
    ),
    sent: sentListView(night.sent.notAdded, timezone),
    totals: night.totals,
    reservations: night.reservations,
    money: night.money,
  }
}
