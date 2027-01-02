// The Log's sentences (Log plan §8): one per kind of `LOG_KINDS`, made from the semantic parts of
// a line (`LogLineView`) and the plan's strings. Pure: the translator, the table's name and the
// money are passed in. `lease.taken_over` and `payment.hold_unread` have no sentence and never show
// (D120); every other kind has one, and the compiler and a test both fail when a kind has none, so "Something
// happened (kind)" can never be drawn.
import type { LogLineView, PaymentPartView } from '@/server/tonight/night-view'

import { callKindsText } from './call-kinds'
import { connectionReason } from './connection-reason'
import { payWhyText } from './payment-why'

/** One kind of Log entry (core's `LogKind`, as the view carries it). */
type LogKind = LogLineView['kind']

/** The translator of the `tonight` messages. */
export type Say = (key: string, values?: Record<string, string | number>) => string

/** What a sentence needs besides the line. */
export interface SentenceContext {
  readonly say: Say
  /** The line's table as the screen words it ("Table 7"), or "the table". */
  readonly table: (line: LogLineView) => string
  /** A person's name, Restro or a guest's phone, with " · via Telegram" where it applies. */
  readonly who: (by: LogLineView['by']) => string
  readonly money: (minor: number) => string
  readonly source: string
  /**
   * Part 2's words for a payment's state (#115), by state code. Empty until it fills them: a
   * payment step with no word is worded without a state, never with a raw code.
   */
  readonly paymentStates: Readonly<Record<string, string>>
}

type Sentence = (line: LogLineView, c: SentenceContext) => string | null

const ref = (line: LogLineView) => line.reference ?? ''

function scopeText(line: LogLineView, c: SentenceContext): string {
  const scope = line.scope
  if (scope === null || scope.kind === 'venue') return c.say('p_all')
  if (scope.kind === 'bar') return scope.name ?? c.say('p_all')
  if (scope.kind === 'table') return c.table(line)
  return c.say('lg_sc_conn', { source: c.source })
}

function causeText(line: LogLineView, c: SentenceContext): string | null {
  switch (line.cause) {
    case 'staff':
      return c.say('lg_cz_staff', { who: c.who(line.by) })
    case 'unconfirmed':
      return c.say('lg_cz_unconfirmed')
    case 'guard':
      return c.say('lg_cz_guard')
    case 'vanished':
      return c.say('lg_cz_vanished', { source: c.source })
    case 'unreachable':
      return c.say('rs_unreachable', { source: c.source })
    case 'training_mode':
    case 'fiscal_device':
    case 'credentials':
    case 'no_rights':
    case 'cash_desk_missing':
    case 'period_closed':
    case 'pos_answer_unreadable':
    case 'other':
      return c.say(`lg_cz_${line.cause}`, { source: c.source })
    default:
      return null
  }
}

function stateText(line: LogLineView, c: SentenceContext): string {
  const word = line.state === null ? '' : stateWordText(line.state, c)
  return line.reason === null
    ? word
    : `${word} (${c.say(`rs_${line.reason}`, { source: c.source })})`
}

function stateWordText(state: NonNullable<LogLineView['state']>, c: SentenceContext): string {
  return state === 'approval' ? c.say('st_approval', { source: c.source }) : c.say(`st_${state}`)
}

/** The Log's word for each answer a manager gives: the receipt's or the till's own, never swapped. */
const PAYMENT_ANSWER_LOG_WORDS = {
  receipt_printed: 'lg_pay_ok',
  no_receipt: 'lg_pay_no',
  on_till: 'lg_pay_till',
  not_on_till: 'lg_pay_notill',
  close_on_till: 'lg_pay_close_on_till',
  paid_twice: 'lg_pay_paid_twice',
} as const

/**
 * The word for what a reservation became (#323): the party's status, or "changed" for a code the
 * screen has no word for, so a raw code is never drawn. "Not seated" is its own word and is never
 * worded as a no-show (D140).
 */
const RESERVATION_STATE_WORDS: Readonly<Record<string, string>> = {
  reserved: 'lg_rv_s_reserved',
  waiting: 'lg_rv_s_waiting',
  seated: 'lg_rv_s_seated',
  finished: 'lg_rv_s_finished',
  no_show: 'lg_rv_s_no_show',
  cancelled: 'lg_rv_s_cancelled',
  not_seated: 'lg_rv_s_not_seated',
  requested: 'lg_rv_s_requested',
  declined: 'lg_rv_s_declined',
  deleted: 'lg_rv_s_deleted',
}

function reservationStateText(line: LogLineView, c: SentenceContext): string {
  const key =
    line.reservationStatus === null ? undefined : RESERVATION_STATE_WORDS[line.reservationStatus]
  return c.say(key ?? 'lg_rv_s_other')
}

/** What a change to the floor plan's spots was: a spot of the plan, or a kind of spot (#323). */
const SPOT_SENTENCES: Readonly<Record<string, string>> = {
  created: 'lg_spot_added',
  removed: 'lg_spot_removed',
  kind_saved: 'lg_spot_kind',
  kind_removed: 'lg_spot_kind_removed',
  seats: 'lg_spot_seats',
}

/** Which reservation rule a settings change moved, when it was one (#325). */
const SETTINGS_SENTENCES: Readonly<Record<string, string>> = {
  turn_time: 'lg_rv_set_turn_time',
  phone_required: 'lg_rv_set_phone',
  edit_past: 'lg_rv_set_past',
  private_list: 'lg_rv_set_private',
  closed_date_added: 'lg_rv_set_closed_added',
  closed_date_removed: 'lg_rv_set_closed_removed',
  booking_page_on: 'lg_rv_set_booking_on',
  booking_page_off: 'lg_rv_set_booking_off',
  guests_may_night: 'lg_rv_set_guests_night',
  guests_may_area: 'lg_rv_set_guests_area',
  guests_may_spot: 'lg_rv_set_guests_spot',
  auto_confirm_on: 'lg_rv_set_auto_on',
  auto_confirm_off: 'lg_rv_set_auto_off',
  // A booking's prepayment (#582).
  prepayment_on: 'lg_rv_set_prepay_on',
  prepayment_off: 'lg_rv_set_prepay_off',
  prepayment_amount: 'lg_rv_set_prepay_amount',
  prepayment_wording: 'lg_rv_set_prepay_wording',
  refund_wording: 'lg_rv_set_refund_wording',
  // The prepayment taken off the bill when guests pay in the app (D181, #682).
  prepayment_off_bill_on: 'lg_rv_set_off_bill_on',
  prepayment_off_bill_off: 'lg_rv_set_off_bill_off',
  // The club's own websites, which may show the booking page in a frame (#609).
  website_added: 'lg_rv_set_web_added',
  website_removed: 'lg_rv_set_web_removed',
}

/**
 * Each move of a booking's prepayment (#582, D136), and its pending life (#583): the link sent, the
 * money recorded paid in cash, the 48-hour warning. A reservation's sheet says the same sentences.
 */
/**
 * A song request's own states (#521), as the Log's codes. `support_withdrawn` is one guest leaving a
 * request others still hold; `withdrawn` is the last one leaving, which ends it. A release and a
 * sweep are never a refund (D163, row 1.18): nothing was taken, so the words never say "given
 * back". `not_confirmed` is a request nobody stood behind any more (D207): every card behind it was
 * over with nothing taken, and no release time had run out.
 */
export const SONG_STATUS_SENTENCES: Readonly<Record<string, string>> = {
  waiting: 'lg_sq_waiting',
  with_dj: 'lg_sq_with_dj',
  played: 'lg_sq_played',
  not_played: 'lg_sq_not_played',
  withdrawn: 'lg_sq_withdrawn',
  support_withdrawn: 'lg_sq_support_withdrawn',
  released: 'lg_sq_released',
  not_confirmed: 'lg_sq_not_confirmed',
  swept: 'lg_sq_swept',
}

/**
 * A greeting order's own states (D203), as the Log's codes: a greeting is sent, read out or not,
 * put back by an undone mark, taken back by the guest, let go when its time runs out, let go because
 * no payment went through (D207), or let go at the night's end. Each line holds for a greeting the venue gave away as well as a paid one,
 * nothing having been taken either way. A song's lines are never shown for one: the Log reads the
 * kind off the request.
 */
export const SONG_GREETING_STATUS_SENTENCES: Readonly<Record<string, string>> = {
  waiting: 'lg_sq_greet_waiting',
  played: 'lg_sq_greet_read',
  not_played: 'lg_sq_greet_not_read',
  released: 'lg_sq_greet_released',
  not_confirmed: 'lg_sq_greet_not_confirmed',
  swept: 'lg_sq_greet_swept',
  withdrawn: 'lg_sq_greet_withdrawn',
}

/** A greeting order's own money (D203): taken once it was read out, or let go. */
export const SONG_GREETING_MONEY_SENTENCES: Readonly<Record<string, string>> = {
  captured: 'lg_sq_greet_money_captured',
  released: 'lg_sq_greet_money_released',
}

/** One guest's money on a request: taken after it played, or let go. */
export const SONG_MONEY_SENTENCES: Readonly<Record<string, string>> = {
  captured: 'lg_sq_money_captured',
  released: 'lg_sq_money_released',
}

/** What a guest reported, by his reason's code (#530): the four codes of the fixed list. */
export const SONG_REPORT_REASON_SENTENCES: Readonly<Record<string, string>> = {
  song: 'lg_sq_report_open_song',
  greeting: 'lg_sq_report_open_greeting',
  money: 'lg_sq_report_open_money',
  other: 'lg_sq_report_open_other',
}

/** A guest's report on his request, and where it got to (#530): filed, looked at, closed. */
export const SONG_REPORT_SENTENCES: Readonly<Record<string, string>> = {
  open: 'lg_sq_report_open',
  reviewing: 'lg_sq_report_reviewing',
  closed: 'lg_sq_report_closed',
}

/** The door to new requests (D168): the DJ's own, or the venue's automatic stop. */
export const SONG_DOOR_SENTENCES: Readonly<Record<string, string>> = {
  open: 'lg_sq_door_open',
  closed: 'lg_sq_door_closed',
}

/** Which song settings changed (D171): the venue's, the DJ's set size, or the prices. */
export const SONG_SETTINGS_SENTENCES: Readonly<Record<string, string>> = {
  settings: 'lg_sq_settings',
  awaiting_set_size: 'lg_sq_settings_set_size',
  prices: 'lg_sq_settings_prices',
  // The price taken away, which is not a price change: every request from then on is free (D196).
  price_removed: 'lg_sq_settings_price_removed',
}

export const PREPAYMENT_SENTENCES: Readonly<Record<string, string>> = {
  link_sent: 'lg_rv_prepay_link_sent',
  cash: 'lg_rv_prepay_cash',
  warned: 'lg_rv_prepay_warned',
  asked: 'lg_rv_prepay_asked',
  held: 'lg_rv_prepay_held',
  due: 'lg_rv_prepay_due',
  taken: 'lg_rv_prepay_taken',
  released: 'lg_rv_prepay_released',
  charged_before: 'lg_rv_prepay_charged_before',
  not_held: 'lg_rv_prepay_not_held',
  not_taken: 'lg_rv_prepay_not_taken',
  not_charged: 'lg_rv_prepay_not_charged',
  outcome_unknown: 'lg_rv_prepay_outcome_unknown',
  amount: 'lg_rv_prepay_amount',
}

/** Each move of a prepayment's receipt (#585, D175): never its number or the guest's address. */
const PREPAYMENT_RECEIPT_SENTENCES: Readonly<Record<string, string>> = {
  issued: 'lg_rv_prepay_rcpt_issued',
  due: 'lg_rv_prepay_rcpt_due',
  entered: 'lg_rv_prepay_rcpt_entered',
}

/** Each change of the money on a reservation (#584): what became of it, never an amount. */
export const MONEY_SENTENCES: Readonly<Record<string, string>> = {
  recorded: 'lg_rv_money_recorded',
  kept: 'lg_rv_money_kept',
  to_give_back: 'lg_rv_money_to_give_back',
  given_back: 'lg_rv_money_given_back',
  refunded: 'lg_rv_money_refunded',
  refunded_all: 'lg_rv_money_refunded_all',
  refund_undone: 'lg_rv_money_refund_undone',
  none: 'lg_rv_money_none',
  deducted_at_pos: 'lg_rv_money_deducted_at_pos',
}

/** The word for each pay rule a reservation can carry (#334); no rule reads as the club's own. */
const PAY_RULE_SENTENCES: Readonly<Record<string, string>> = {
  venue: 'lg_rv_pr_venue',
  on_bill: 'lg_rv_pr_on_bill',
  pay_first: 'lg_rv_pr_pay_first',
}

/** What a change to a guest's record was; its details are never in the sentence (D140). */
const GUEST_SENTENCES: Readonly<Record<string, string>> = {
  archived: 'lg_guest_archived',
  note_kept: 'lg_guest_note',
  note_cleared: 'lg_guest_note_cleared',
}

/** What each step of setting up a phone, a tablet or a passkey reads as (#1280). */
export const SET_UP_SENTENCES = {
  phone_code_issued: 'lg_ph_code',
  phone_code_cancelled: 'lg_ph_code_cancelled',
  phone_code_locked: 'lg_ph_code_locked',
  own_phone_added: 'lg_ph_added',
  own_phone_ended: 'lg_ph_ended',
  passkey_added: 'lg_key_added',
  passkey_removed: 'lg_key_removed',
  code_issued: 'lg_tab_code',
  code_cancelled: 'lg_tab_code_cancelled',
  code_locked: 'lg_tab_code_locked',
  paired: 'lg_tab_added',
} as const

/** Why a phone ended, where nobody removed it: in place of who gave its code. */
const PHONE_ENDED_WHY: Readonly<Record<string, string>> = {
  person_left: 'lg_ph_left',
  account_unlinked: 'lg_ph_unlinked',
  giver_holds_less: 'lg_ph_giver_less',
}

/** A step of setting up a phone, a tablet or a passkey: whose or which, where the code came from, or why it ended. */
function setUpText(
  line: LogLineView,
  { step, device, giver, ownPhone, why, replaced }: NonNullable<LogLineView['setUp']>,
  c: SentenceContext,
): string {
  const name = line.subject ?? c.say('lg_someone')
  const who = device === null ? name : `${name} (${device})`
  const said = c.say(SET_UP_SENTENCES[step], { who, device: name })
  const ended = PHONE_ENDED_WHY[why ?? '']
  const from = giver === null ? null : c.who(giver)
  const more =
    step === 'phone_code_issued'
      ? replaced
        ? c.say('lg_ph_earlier_code')
        : null
      : ended === undefined && ownPhone
        ? c.say('lg_ph_from_own')
        : ended === 'lg_ph_giver_less' || ended === undefined
          ? from === null
            ? null
            : c.say(ended ?? 'lg_ph_from', { giver: from })
          : c.say(ended)
  return more === null ? said : `${said} · ${more}`
}

/** The sentence of each shown kind; `null` is a kind that never shows. */
export const SENTENCES = {
  'sitting.opened': (l, c) =>
    c.say(l.outsideHours ? 'lg_opened_outside' : 'lg_opened', { table: c.table(l) }),
  'sitting.ended': (l, c) => c.say('lg_ended', { table: c.table(l) }),
  'sent_order.state': (l, c) =>
    l.answer !== null
      ? c.say('lg_so_answer', {
          ref: ref(l),
          answer: c.say(l.answer === 'found' ? 's_ok' : 's_no'),
        })
      : c.say('lg_so_state', { ref: ref(l), state: stateText(l, c) }),
  'bill.closed': (l, c) => c.say('lg_bill_closed', { table: c.table(l) }),
  'bill.left_open': (l, c) => c.say('lg_bill_left', { table: c.table(l), source: c.source }),
  'sent_order.landed_late': (l, c) => c.say('lg_so_late', { ref: ref(l) }),
  // A connection pause says why after its cause (#918): the failure's words, never its text.
  'pause.started': (l, c) =>
    [
      c.say('lg_paused', { scope: scopeText(l, c) }),
      causeText(l, c),
      // A refusal's cause is already said in its own words: not "refused the request" as well;
      // nor "the answer could not be read" after "Restro can't read the answers" (#919).
      (l.cause !== null && l.failure?.class === 'refused') || l.cause === 'pos_answer_unreadable'
        ? null
        : connectionReason(c.say, l.failure, c.source),
    ]
      .filter((part): part is string => part !== null)
      .join(' · '),
  'pause.lifted': (l, c) => c.say('lg_lifted', { scope: scopeText(l, c) }),
  'alert.raised': (l, c) => c.say('lg_alert', { alert: l.alertTitle ?? '' }),
  'alert.done': (l, c) => c.say('lg_alert_done', { alert: l.alertTitle ?? '' }),
  'alert.cleared': (l, c) => c.say('lg_alert_cleared', { alert: l.alertTitle ?? '' }),
  // A call's requests are named: the one this entry added, or every kind the call held (#180).
  'waiter_call.called': (l, c) =>
    c.say('lg_call', { table: c.table(l), kinds: callKindsText(c.say, l.callKinds) }),
  'waiter_call.done': (l, c) =>
    l.callUndone
      ? c.say('lg_call_undone', { who: c.who(l.by), table: c.table(l) })
      : c.say('lg_call_done', { table: c.table(l), kinds: callKindsText(c.say, l.callKinds) }),
  'waiter_call.lapsed': (l, c) =>
    c.say('lg_call_lapsed', { table: c.table(l), kinds: callKindsText(c.say, l.callKinds) }),
  // Screen 1's `r_toast` for the mark, as Martin confirmed for the Log (#200); its Undo has its
  // own words, chosen by the state the line carries (the lead's words, awaiting Martin).
  'receipt.brought': (l, c) =>
    l.receipt?.undone === true
      ? c.say('lg_receipt_unbrought', { who: c.who(l.by), n: l.receipt.paymentNumber ?? '' })
      : c.say('lg_receipt_brought', { table: c.table(l) }),
  'service_day.closed': (l, c) => c.say('lg_day_closed', { n: l.sentOrdersOfDay ?? 0 }),
  // The provider refused Restro's access and paying paused (#1290): the venue's account, or
  // Restro's own key.
  'paying.stopped': (l, c) =>
    l.restroKey === true
      ? c.say('lg_paying_key')
      : c.say('lg_paying_refused', { provider: l.provider ?? c.say('pb_provider_none') }),
  // Restro's access to an account is gone (#1290): removed or closed at the provider, now or at an
  // account the venue used before. Never a Disconnect, which a person does in Restro.
  'payment_account.removed': (l, c) =>
    c.say(
      l.accountRemoved?.closed === true
        ? l.accountRemoved.earlier
          ? 'lg_account_closed_earlier'
          : 'lg_account_closed'
        : l.accountRemoved?.earlier === true
          ? 'lg_account_removed_earlier'
          : 'lg_account_removed',
      { provider: l.provider ?? c.say('pb_provider_none') },
    ),
  'guard.tripped': (l, c) => c.say('lg_guard', { what: c.say(`lg_g_${l.guard ?? 'other'}`) }),
  // Which settings changed, by their part of Settings (S15): "Settings changed: ordering hours".
  // The one that is no person's doing is the venue's account losing card payments (#1290).
  'settings.changed': (l, c) =>
    l.stop?.kind === 'restricted'
      ? c.say('lg_account_restricted', { provider: l.provider ?? c.say('pb_provider_none') })
      : c.say('lg_settings', {
          what: (l.setting.length === 0 ? ['setting'] : l.setting)
            .map((word) => c.say(`lg_w_${word}`, { source: c.source }))
            .join(', '),
        }),
  // A role change names the role and how many abilities it holds now (#366): a default role the
  // venue ticked is read in the Log like any other, and the keys themselves are in the entry.
  'role.changed': (l, c) => {
    const role = l.subject ?? c.say('lg_someone')
    return l.heldCount === null
      ? c.say('lg_role', { role })
      : c.say('lg_role_holds', { role, n: l.heldCount })
  },
  // A person getting or losing a role is a change of staff (no sentence of its own in the plan).
  'assignment.changed': (l, c) => c.say('lg_staff', { who: l.subject ?? c.say('lg_someone') }),
  'staff.changed': (l, c) =>
    l.setUp === undefined
      ? c.say('lg_staff', { who: l.subject ?? c.say('lg_someone') })
      : setUpText(l, l.setUp, c),
  'pin.changed': (l, c) => c.say('lg_pin', { who: l.subject ?? c.say('lg_someone') }),
  'pin.revealed': (l, c) => c.say('lg_pin_seen', { who: l.subject ?? c.say('lg_someone') }),
  'device.changed': (l, c) =>
    l.setUp === undefined
      ? c.say('lg_device', { device: l.subject ?? c.say('lg_someone') })
      : setUpText(l, l.setUp, c),
  'table_code.reissued': (l, c) => c.say('lg_code_new', { table: c.table(l) }),
  'table_code.revealed': (l, c) =>
    l.codeCount !== null && l.codeCount > 1
      ? c.say('lg_code_seen_many', { count: l.codeCount })
      : c.say('lg_code_seen', { table: c.table(l) }),
  'payment.state': (l, c) => {
    // A step that is no new state of the money says what it was, never the charge again (S20).
    if (l.paymentReason !== null) {
      return c.say(l.paymentReason === 'table_freed' ? 'lg_pay_freed' : 'lg_pay_release_refused', {
        table: c.table(l),
      })
    }
    const word = l.accessRefused
      ? // Written only with "capture stopped" recorded, so it may say "not charged" (#1290).
        c.say('lg_pay_access_refused', { provider: l.provider ?? c.say('pb_provider_none') })
      : l.paymentState === null
        ? undefined
        : c.paymentStates[l.paymentState]
    return word === undefined || l.amountMinor === null
      ? c.say('lg_pay_plain', { table: c.table(l) })
      : c.say('lg_pay_state', { table: c.table(l), amount: c.money(l.amountMinor), state: word })
  },
  'payment.answered': (l, c) =>
    c.say('lg_pay_answer', {
      table: c.table(l),
      answer: c.say(PAYMENT_ANSWER_LOG_WORDS[l.paymentAnswer ?? 'no_receipt'], {
        source: c.source,
      }),
    }),
  // What the provider said after a payment had ended (#1290): the ending above it stays.
  'payment.late_answer': (l, c) => {
    const provider = l.provider ?? c.say('pb_provider_none')
    const late = l.lateAnswer
    if (late?.of === 'booking') {
      return c.say(late.charged ? 'lg_rv_prepay_late_taken' : 'lg_rv_prepay_late_not_taken', {
        provider,
      })
    }
    const answer = c.say(late?.charged === true ? 'lg_late_charged' : 'lg_late_not_charged', {
      provider,
    })
    return late?.of === 'song'
      ? `${c.say('sq_bk', { song: songText(l, c) })} · ${answer}`
      : c.say('lg_pay_answer', { table: c.table(l), answer })
  },
  // A refund the venue made at its provider (#222). One its provider still held says that it isn't
  // made yet, and a line of its own follows once it is (#1398). A refund that did not go through says
  // so, in the sheet's words; the storno taken back by Undo has the lead's words, awaiting Martin.
  'payment.refund_seen': (l, c) => {
    const provider = l.provider ?? c.say('pb_provider_none')
    return l.refundFailed
      ? c.say('py_refund_failed', { provider })
      : c.say(l.refundHeld === true ? 'lg_pay_refund_held' : 'lg_pay_refund', {
          amt: c.money(l.amountMinor ?? 0),
          provider,
        })
  },
  // A refund Restro sends for a line staff marked "Not served" (148): who asked, then each step.
  'payment.refund_requested': (l, c) =>
    c.say('lg_ref_requested', {
      who: c.who(l.by),
      amt: c.money(l.amountMinor ?? 0),
      table: c.table(l),
    }),
  'payment.refund_sent': (l, c) => {
    const values = {
      amt: c.money(l.amountMinor ?? 0),
      provider: l.provider ?? c.say('pb_provider_none'),
    }
    return c.say(
      l.refundStep === 'failed'
        ? 'lg_ref_failed'
        : l.refundStep === 'confirmed'
          ? 'lg_ref_confirmed'
          : 'lg_ref_sent',
      values,
    )
  },
  // "Got it" on a refund that did not go through, and its Undo (#234; the Undo's words: Martin 10-30).
  'payment.refund_failed_seen': (l, c) =>
    c.say(l.refundSeenUndone ? 'lg_pay_refund_seen_undone' : 'lg_pay_refund_seen'),
  'payment.storno': (l, c) => c.say(l.stornoUndone ? 'lg_pay_storno_undone' : 'lg_pay_storno'),
  // A refund whose result nobody knows (#1290, D214): Restro says so, a person records what they
  // found or takes it back, and a person says that no receipt was printed.
  'payment.refund_unknown': (l, c) => c.say('lg_ref_unknown', { amt: c.money(l.amountMinor ?? 0) }),
  'payment.refund_answered': (l, c) =>
    c.say(
      l.refundAnswer === 'refunded'
        ? 'lg_ref_said_yes'
        : l.refundAnswer === 'not_refunded'
          ? 'lg_ref_said_no'
          : 'lg_ref_said_undone',
      { amt: c.money(l.amountMinor ?? 0) },
    ),
  'payment.no_receipt': (l, c) => c.say(l.noReceiptUndone === true ? 'lg_nr_undone' : 'lg_nr'),
  'payment.dispute': (l, c) =>
    c.say('lg_pay_dispute', {
      state: c.say(
        l.disputeState === 'open' || l.disputeState === null
          ? 'py_disputed'
          : l.disputeState === 'lost'
            ? 'd_lost'
            : 'd_won',
      ),
    }),
  // Reservations (#323; D141: they write to the same Log as ordering). A line says what happened
  // to the booking, never who the guest is: his name and number stay in his record (D140).
  'reservation.created': (l, c) => c.say('lg_rv_created', { state: reservationStateText(l, c) }),
  'reservation.changed': (l, c) => c.say('lg_rv_changed', { state: reservationStateText(l, c) }),
  'reservation.status': (l, c) => c.say('lg_rv_status', { state: reservationStateText(l, c) }),
  'reservation.restored': (l, c) => c.say('lg_rv_restored', { state: reservationStateText(l, c) }),
  // Held, freed, or moved by Change tables (#331) — with a bill left behind on the table it left.
  'reservation.spots': (l, c) =>
    c.say(
      l.reservationStatus === 'released'
        ? 'lg_rv_freed'
        : l.reservationStatus === 'moved'
          ? 'lg_rv_moved'
          : l.reservationStatus === 'moved_bill'
            ? 'lg_rv_moved_bill'
            : 'lg_rv_held',
    ),
  // The pay rule a party carries (#334, D135): the rule it became, never an amount (D136).
  'reservation.pay_rule': (l, c) =>
    c.say('lg_rv_pay_rule', {
      rule: c.say(
        (l.reservationStatus === null ? undefined : PAY_RULE_SENTENCES[l.reservationStatus]) ??
          'lg_rv_pr_venue',
      ),
    }),
  // A booking's prepayment (#582): asked, held, taken or let go. An owner's "Close as unresolved"
  // (#661) names who closed it.
  'reservation.prepayment': (l, c) =>
    l.reservationStatus === 'unresolved'
      ? c.say('lg_rv_prepay_unresolved', { who: c.who(l.by) })
      : c.say(
          (l.reservationStatus === null ? undefined : PREPAYMENT_SENTENCES[l.reservationStatus]) ??
            'lg_rv_prepay_other',
        ),
  // A prepayment's receipt (#585): the POS issued it, the till owes it, or staff typed its number.
  'prepayment.receipt': (l, c) =>
    c.say(
      (l.reservationStatus === null
        ? undefined
        : PREPAYMENT_RECEIPT_SENTENCES[l.reservationStatus]) ?? 'lg_rv_prepay_other',
      { who: c.who(l.by), source: c.source },
    ),
  // The money on a reservation (#584): recorded by hand, kept, to be given back or given back.
  // "Deducted in the POS" (D180) names who said it.
  'reservation.money': (l, c) =>
    l.reservationStatus === 'deducted_at_pos'
      ? c.say('lg_rv_money_deducted_by', { who: c.who(l.by), source: c.source })
      : c.say(
          (l.reservationStatus === null ? undefined : MONEY_SENTENCES[l.reservationStatus]) ??
            'lg_rv_money_other',
        ),
  // The night's end (#332; D138): at the closing hour, or an admin's early end, with the bills it
  // found still open — the closing hour's warning, counted and named here.
  'night.closed': (l, c) =>
    l.endedEarly
      ? c.say('lg_night_ended_early', { who: c.who(l.by), n: l.openBills ?? 0 })
      : c.say('lg_night_ended', { n: l.openBills ?? 0 }),
  'plan.changed': (l, c) =>
    c.say(l.reservationStatus === 'removed' ? 'lg_plan_removed' : 'lg_plan_changed'),
  'spot.changed': (l, c) =>
    c.say(
      (l.reservationStatus === null ? undefined : SPOT_SENTENCES[l.reservationStatus]) ??
        'lg_spot_changed',
    ),
  'reservation_settings.changed': (l, c) =>
    c.say(
      (l.reservationStatus === null ? undefined : SETTINGS_SENTENCES[l.reservationStatus]) ??
        'lg_rv_settings',
    ),
  'guest.changed': (l, c) =>
    c.say(
      (l.reservationStatus === null ? undefined : GUEST_SENTENCES[l.reservationStatus]) ??
        'lg_guest_changed',
    ),
  'guest.erased': (_l, c) => c.say('lg_guest_erased'),
  // The sweep of the parties nobody seated, which the worker does when a night ends unclosed.
  'night.swept': (_l, c) => c.say('lg_rv_night_swept'),
  // An item marked sold out for the night, or put back on sale (D147, #437): in Tonight or in the
  // Studio (#516), naming the items by the guest menu's names (#514).
  'sold_out.marked': (l, c) => soldOutText(l, c, 'marked'),
  'sold_out.cleared': (l, c) => soldOutText(l, c, 'cleared'),
  // A guest asked for a song, or sent a greeting of its own (#521, D162, D203).
  'song_request.asked': (l, c) =>
    c.say(l.songGreeting === true ? 'lg_sq_greet_asked' : 'lg_sq_asked'),
  // Another guest put himself behind a request already waiting (D166): his own money, his own row.
  'song_request.supported': (_l, c) => c.say('lg_sq_supported'),
  // Where a request got to: with the DJ, played, not played, withdrawn, released or swept — and a
  // greeting order's own words where the request is one (D203).
  'song_request.status': (l, c) =>
    c.say(
      (l.songStatus === null
        ? undefined
        : l.songGreeting === true
          ? SONG_GREETING_STATUS_SENTENCES[l.songStatus]
          : SONG_STATUS_SENTENCES[l.songStatus]) ?? 'lg_sq_other',
    ),
  // One guest's money: taken once the request played or the greeting was read out, or let go.
  // After a removal the payment's own two endings, which are no "let go" (#1290).
  'song_request.money': (l, c) => {
    if (l.songStatus === 'not_charged' || l.songStatus === 'outcome_unknown') {
      const ended = songState(l, c, c.paymentStates[l.songStatus])
      if (ended !== null) return ended
    }
    return c.say(
      (l.songStatus === null
        ? undefined
        : l.songGreeting === true
          ? SONG_GREETING_MONEY_SENTENCES[l.songStatus]
          : SONG_MONEY_SENTENCES[l.songStatus]) ?? 'lg_sq_other',
    )
  },
  // A guest's report on his request (#530): the reason's code names what he reported, and the
  // reply's words are never in the Log.
  'song_request.report': (l, c) =>
    c.say(
      (l.songStatus === 'open' && l.songReason !== null
        ? SONG_REPORT_REASON_SENTENCES[l.songReason]
        : undefined) ??
        (l.songStatus === null ? undefined : SONG_REPORT_SENTENCES[l.songStatus]) ??
        'lg_sq_other',
    ),
  // The door to new requests, opened or closed (D168).
  'songs.door': (l, c) =>
    c.say((l.songStatus === null ? undefined : SONG_DOOR_SENTENCES[l.songStatus]) ?? 'lg_sq_other'),
  // The night's end swept up whatever was still waiting (row 1.13).
  'songs.night_end': (_l, c) => c.say('lg_sq_night_end'),
  // The venue's song settings or its prices (D171, D162).
  'song_settings.changed': (l, c) =>
    c.say(
      (l.songStatus === null ? undefined : SONG_SETTINGS_SENTENCES[l.songStatus]) ?? 'lg_sq_other',
    ),
  // Restro's team entered, and what it changed where the change itself names nobody (D211).
  'restro.entered': (_l, c) => c.say('lg_rt_entered'),
  'restro.changed': (l, c) =>
    c.say('lg_rt_changed', { what: c.say(l.changed ? `lg_rw_${l.changed}` : 'lg_w_setting') }),
  'restro.venue_created': (_l, c) => c.say('lg_rt_venue_created'),
  'restro.venue_deleted': (_l, c) => c.say('lg_rt_venue_deleted'),
  'restro.venue_restored': (_l, c) => c.say('lg_rt_venue_restored'),
  'lease.taken_over': null,
  'payment.hold_unread': null,
  'payment.hold': null,
  // What a reading said of the items a stopped payment left on its payment table (#1290): no words.
  'payment.lines_checked': null,
  // That a late charge was given back in full (#1290): kept for the booking it is of, no words.
  'payment.late_charge_returned': null,
  // Why Restro could not end a payment by itself, and that Restro's team was told of one (#1290).
  'payment.not_ended': stuckText,
  'payment.team_told': stuckText,
} as const satisfies Record<LogKind, Sentence | null>

/** At most this many item names in one sold-out line; the rest read "and N more". */
const SOLD_OUT_NAMES_SHOWN = 3

/** The sentence of each sold-out line, by what was done and where, without and with its items. */
const SOLD_OUT_SENTENCES = {
  marked: {
    tonight: ['lg_sold_out', 'lg_sold_out_items'],
    studio: ['lg_sold_out_studio', 'lg_sold_out_studio_items'],
  },
  cleared: {
    tonight: ['lg_back_on_sale', 'lg_sold_out_cleared_items'],
    studio: ['lg_sold_out_cleared_studio', 'lg_sold_out_cleared_studio_items'],
  },
} as const

/**
 * A sold-out line: "Marked sold out tonight: Mojito", "… in the Studio: Mojito, Gin and 4 more".
 * An item no published menu holds any more is counted, never named by its id (rule 3); a line
 * whose one item is gone says what was done without it.
 */
function soldOutText(line: LogLineView, c: SentenceContext, done: 'marked' | 'cleared'): string {
  const items = line.soldOut
  const [bare, withItems] = SOLD_OUT_SENTENCES[done][items?.studio === true ? 'studio' : 'tonight']
  if (items === undefined) return c.say(bare)
  const shown = items.names.slice(0, SOLD_OUT_NAMES_SHOWN)
  const more = items.names.length - shown.length + items.unnamed
  if (shown.length === 0) {
    return more > 1
      ? c.say(withItems, { items: c.say('lg_sold_out_count', { n: more }) })
      : c.say(bare)
  }
  const names = shown.join(', ')
  return c.say(withItems, {
    items: more === 0 ? names : c.say('lg_sold_out_more', { names, n: more }),
  })
}

/** A song request as its money rows name it (`ordering/song-name.ts`). */
function songText(line: LogLineView, c: SentenceContext): string {
  const paid = line.lateAnswer ?? line.paidFor
  const song = paid?.song ?? null
  if (line.songGreeting === true) return c.say('sq_name_gr')
  if (song === null || song.title === null) {
    return c.say('sq_name_none', { n: paid?.paymentNumber ?? '' })
  }
  return song.artist === null || song.artist === ''
    ? c.say('sq_name_title', { title: song.title })
    : c.say('sq_name', { title: song.title, artist: song.artist })
}

/** Where a song request's or a greeting's payment stands; null where the state has no word. */
function songState(
  line: LogLineView,
  c: SentenceContext,
  state: string | undefined,
): string | null {
  if (state === undefined) return null
  return line.songGreeting === true
    ? c.say('lg_sq_greet_state', { state })
    : c.say('lg_sq_state', { song: songText(line, c), state })
}

/**
 * A payment Restro could not finish by itself (#1290), named as its other lines name it. Null, so no
 * line, for a state or a reason with no word, never a raw code.
 */
function stuckText(l: LogLineView, c: SentenceContext): string | null {
  const { stuck, paidFor } = l
  if (stuck === undefined || paidFor === undefined) return null
  const of = paidFor.of
  const state = (() => {
    if (stuck.kind === 'charge_not_recorded') {
      // Restro charges a booking's prepayment as one amount: the refusal cannot come up for it.
      return of === 'booking'
        ? undefined
        : c.say('lg_charge_unrecorded', { provider: l.provider ?? c.say('pb_provider_none') })
    }
    if (stuck.kind === 'not_ended') {
      if (stuck.word === null) return undefined
      const why = c.say(stuck.word, {
        provider: l.provider ?? c.say('pb_provider_none'),
        source: c.source,
      })
      return c.say('lg_not_ended', { why })
    }
    const last = stuck.state === null ? undefined : c.paymentStates[stuck.state]
    if (last === undefined) return undefined
    return c.say(of === 'song' ? 'lg_stuck_song' : 'lg_stuck', { state: last })
  })()
  if (state === undefined) return null
  if (of === 'song') return songState(l, c, state)
  if (of === 'booking') return c.say('lg_rv_prepay_state', { state })
  return l.amountMinor === null
    ? c.say('lg_pay_answer', { table: c.table(l), answer: state })
    : c.say('lg_pay_state', { table: c.table(l), amount: c.money(l.amountMinor), state })
}

/** How many payments a stop ended and how each kind ended (#1290); null where it ended none. */
export function endedText(
  line: LogLineView,
  say: Say,
): { readonly count: string; readonly parts: string } | null {
  const ended = line.stop?.ended ?? null
  if (ended === null) return null
  const parts = [
    ended.notCharged === 0 ? [] : say('lg_stop_not_charged', { a: ended.notCharged }),
    ended.unknown === 0 ? [] : say('lg_stop_unknown', { b: ended.unknown }),
    ended.charged === 0 ? [] : say('lg_stop_charged', { c: ended.charged }),
  ].flat()
  return {
    count: say('lg_stop_count', { n: ended.total }),
    parts: parts.join(' · '),
  }
}

/** Why a payment ended, on its own line (#1290); null where nothing stopped it. */
export function whyText(line: LogLineView, say: Say): string | null {
  const why = line.why
  if (why === undefined) return null
  return say(`lg_why_${why.kind}`, {
    provider: why.provider ?? say('pb_provider_none'),
    when: why.when,
  })
}

/** What saying a line's own endings needs: the sentence's context without the table. */
type EndingContext = Pick<SentenceContext, 'money' | 'paymentStates' | 'say' | 'source' | 'who'>

/** One guest's part of a group payment that stopped (#1290), and why where it says it. */
export function partTexts(
  part: PaymentPartView,
  c: Omit<EndingContext, 'money'>,
  amount: string,
): readonly string[] {
  const state = part.refundFailed ? c.say('lg_part_refund_failed') : c.paymentStates[part.state]
  if (state === undefined) return []
  return [
    c.say('lg_pay_part', { amount, state }),
    part.because === undefined ? [] : payWhyText(part.because, c),
  ].flat()
}

/** What the provider said after the payment had ended (#1290), in a stop's list of payments. */
function laterText(
  line: LogLineView,
  { charged, provider, when }: NonNullable<LogLineView['laterAnswers']>[number],
  say: Say,
): string {
  if (line.kind === 'reservation.prepayment') {
    const said = say(charged ? 'lg_rv_prepay_late_taken' : 'lg_rv_prepay_late_not_taken', {
      provider: provider ?? say('pb_provider_none'),
    })
    return `${said}, ${when}`
  }
  const key = charged ? 'lg_later_charged' : 'lg_later_not_charged'
  return provider === null ? say(`${key}_none`, { when }) : say(key, { provider, when })
}

/**
 * How a payment ended, under its line (#1290), in reading order: why, each guest's part that
 * stopped, and what the provider said afterwards. Empty for any other line.
 */
export function endingTexts(line: LogLineView, c: EndingContext): readonly string[] {
  return [
    line.because === undefined ? [] : payWhyText(line.because, c),
    (line.parts ?? []).flatMap((part) => partTexts(part, c, c.money(part.amountMinor))),
    (line.laterAnswers ?? []).map((answer) => laterText(line, answer, c.say)),
  ].flat()
}

/**
 * What the Log says under a line's sentence (#1290), in reading order: what a stop did to the
 * payments and to paying in the app, or how and why a payment ended. Empty for any other line.
 */
export function logUnder(line: LogLineView, c: EndingContext): readonly string[] {
  const ended = endedText(line, c.say)
  return [
    ended === null ? [] : [ended.count, ended.parts],
    line.stop?.payingPaused === true ? c.say('lg_stop_paused') : [],
    endingTexts(line, c),
    whyText(line, c.say) ?? [],
  ].flat()
}

/** The sentence of a line; null for a kind that never shows, or a stuck payment with no words. */
export function logSentence(line: LogLineView, c: SentenceContext): string | null {
  const make: Sentence | null = SENTENCES[line.kind]
  return make === null ? null : make(line, c)
}
