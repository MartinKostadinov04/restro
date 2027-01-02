// The words and the shapes of the other Tonight screens (#86), without a database: every reason
// code core writes on a sent order has a word (a code with none is reported, never drawn raw), the
// states read as the plan's words, and the end of the night draws what the role was handed.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { REFUSAL_CODES } from '@restro/core'
import { CHANGED_PARTS } from '@restro/core/apply'
import {
  ALERT_RULES,
  type LogLine,
  type NightRead,
  paymentNumberOf,
  type SentOrderRow,
} from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import en from '../../../messages/en.json'
import { logExportRows } from './export-csv'
import { nightCsvRows } from './night-csv'
import * as nightViews from './night-view'
import {
  clockIn,
  logLineView,
  menuTextIn,
  nightView,
  REASON_WORD_CODES,
  reasonWordOf,
  sentDetailView,
  sentRowView,
  settingWordsOf,
  stateWord,
  unknownReasons,
} from './night-view'
import { paymentDetailView, paymentsView } from './payment-view'

const repo = (path: string) => fileURLToPath(new URL(`../../../../../${path}`, import.meta.url))

describe('the Payments page’s money rows (#1290)', () => {
  const view = (fix: object, alert: object, refunds: readonly object[] = []) =>
    paymentsView(
      {
        fix: [
          {
            problem: 'unconfirmed',
            question: 'paid',
            chargeMinor: null,
            earlier: null,
            alert: null,
            payment: {
              id: 'py_1',
              table: '12',
              numbered: true,
              at: new Date(),
              captureBefore: null,
            },
            ...fix,
          },
        ],
        money: {
          alerts: [
            {
              alertId: 'al_1',
              kind: 'payment_capture_failed',
              table: '12',
              answer: null,
              ...alert,
            },
          ],
          refunds,
          disputes: { rows: [], openCount: 0 },
        },
        notBrought: [],
        unknown: [],
        stornoFix: [],
        cardRefunds: [],
        rows: [],
        prepayments: [],
        songPayments: [],
        cardsStopped: null,
        providerKind: null,
      } as never,
      'Europe/Sofia',
    )

  it('keep that the bill is still open, and what the table still owes', () => {
    const open = view({ problem: 'capture_failed', billOpen: true }, { billOpen: true })
    expect(open.fix[0]?.money).toMatchObject({ variant: 'capture_failed', billOpen: true })
    expect(open.money?.alerts[0]).toMatchObject({ billOpen: true })
    expect(view({ toCollectMinor: 4000 }, {}).fix[0]?.money).toMatchObject({ toCollectMinor: 4000 })
  })

  it('keep that no receipt covers a refund’s money, on the page and on the payment’s sheet', () => {
    const refund = {
      refundId: 'rf_1',
      booking: null,
      song: null,
      amountMinor: 500,
      failed: false,
      requestedBy: null,
      storno: null,
      seen: null,
      seenAt: new Date('2026-12-24T22:00:00Z'),
      origin: 'provider',
      unknown: false,
      answer: null,
      receiptUnknown: false,
      noReceiptSaid: null,
    }
    for (const noReceipt of [true, false]) {
      const refunds = [{ ...refund, noReceipt }]
      expect(view({}, {}, refunds).money?.refunds).toMatchObject([{ noReceipt }])
      const sheet = paymentDetailView(
        {
          payment: { at: null },
          number: 1,
          lines: [],
          refundRouteOff: false,
          steps: [],
          providerKind: null,
          refunds,
          dispute: null,
          evidence: null,
        } as never,
        'Europe/Sofia',
      )
      expect(sheet.refunds).toMatchObject([{ noReceipt }])
    }
  })

  it('keep a refund whose result isn’t known, and what a person recorded about it (#1290)', () => {
    const who = { kind: 'person', name: 'Мира' }
    const at = new Date('2026-12-24T22:05:00Z')
    const refund = {
      refundId: 'rf_1',
      booking: null,
      song: null,
      amountMinor: 500,
      failed: false,
      requestedBy: null,
      storno: null,
      seen: null,
      seenAt: new Date('2026-12-24T22:00:00Z'),
      origin: 'line',
      noReceipt: false,
      unknown: true,
      answer: null,
      receiptUnknown: false,
      noReceiptSaid: null,
    }
    const said = { by: { who, telegram: false }, time: '00:05' }
    const refunds = [
      refund,
      { ...refund, unknown: false, answer: { who, at, value: 'refunded' } },
      { ...refund, unknown: false, receiptUnknown: true, noReceiptSaid: { who, at } },
    ]
    expect(view({}, {}, refunds).money?.refunds).toMatchObject([
      { unknown: true, answer: null, receiptUnknown: false, noReceiptSaid: null },
      { unknown: false, answer: { value: 'refunded', ...said } },
      { receiptUnknown: true, noReceiptSaid: said },
    ])
  })

  it('keep that only a part of the bill was paid by card', () => {
    const part = view({}, { kind: 'payment_unconfirmed', partPaid: true })
    expect(part.money?.alerts[0]).toMatchObject({ variant: 'question', partPaid: true })
  })

  it('say neither where core did not', () => {
    const plain = view({}, {})
    expect(plain.fix[0]?.money).not.toHaveProperty('billOpen')
    expect(plain.fix[0]?.money).not.toHaveProperty('toCollectMinor')
    expect(plain.money?.alerts[0]).not.toHaveProperty('billOpen')
    expect(plain.money?.alerts[0]).not.toHaveProperty('partPaid')
  })
})

describe('the reason words of a sent order', () => {
  it('words the codes the plan names', () => {
    expect(reasonWordOf('item_unavailable')).toEqual({ word: 'soldout', unknown: false })
    expect(reasonWordOf('ordering_paused')).toEqual({ word: 'paused', unknown: false })
    expect(reasonWordOf('table_closed')).toEqual({ word: 'closed', unknown: false })
    expect(reasonWordOf('staff_closed')).toEqual({ word: 'closed', unknown: false })
    expect(reasonWordOf('closing_hour')).toEqual({ word: 'hours', unknown: false })
    expect(reasonWordOf('pos_unreachable')).toEqual({ word: 'unreachable', unknown: false })
    expect(reasonWordOf('price_changed')).toEqual({ word: 'price_changed', unknown: false })
  })

  it('words every refusal the POS can give as "refused it", except an item that ran out', () => {
    for (const code of REFUSAL_CODES) {
      expect(reasonWordOf(code)).toEqual({
        word: code === 'item_unavailable' ? 'soldout' : 'refused',
        unknown: false,
      })
    }
  })

  it('shows no word for an answer or a check, and no raw code', () => {
    for (const code of ['staff_found', 'staff_not_found', 'check_timed_out', 'check_ambiguous']) {
      expect(reasonWordOf(code)).toEqual({ word: null, unknown: false })
    }
    expect(reasonWordOf(null)).toEqual({ word: null, unknown: false })
  })

  it('reports a code with no word, and shows none', () => {
    expect(reasonWordOf('made_up_reason')).toEqual({ word: null, unknown: true })
    expect(
      unknownReasons([
        { reason: 'made_up_reason' },
        { reason: 'ordering_paused' },
        { reason: null },
      ]),
    ).toEqual(['made_up_reason'])
  })

  it('has a word for every reason code core and the worker write on a sent order', () => {
    // The codes are listed from the sources that write them, so a new one fails here.
    const found = new Set<string>()
    for (const path of [
      'packages/core/src/service/sent-order.ts',
      'packages/core/src/service/sent-order-answer.ts',
      'apps/worker/src/jobs/order-send.ts',
    ]) {
      for (const line of readFileSync(repo(path), 'utf8').split('\n')) {
        if (!/reason|settle\(|unconfirmed\(|paused\(\)/.test(line)) continue
        for (const match of line.matchAll(/'([a-z]+(?:_[a-z]+)+)'/g)) found.add(match[1] as string)
      }
    }
    // States, commands and other words that share those lines.
    const notReasons = new Set([
      'not_sent',
      'awaiting_approval',
      'sent_order',
      'on_bill',
      'pay_first',
      'by_state',
      'sent_order_missing',
      'sent_order_answered',
      'sent_order_settled',
      'no_turn',
    ])
    const missing = [...found].filter(
      (code) =>
        !notReasons.has(code) &&
        !REASON_WORD_CODES.includes(code) &&
        // A code the sources use that is not a sent order's reason (a refusal of a command, a key).
        !/^(sent_order|pos_table|table_order)\./.test(code) &&
        reasonWordOf(code).unknown,
    )
    expect(missing).toEqual([])
    expect(found.size).toBeGreaterThan(5)
  })
})

describe('the state words', () => {
  it("maps the stored states to the plan's words", () => {
    expect(stateWord('waiting')).toBe('waiting')
    expect(stateWord('sending')).toBe('sending')
    expect(stateWord('checking')).toBe('checking')
    expect(stateWord('added')).toBe('added')
    expect(stateWord('awaiting_approval')).toBe('approval')
    expect(stateWord('not_sent')).toBe('notsent')
    expect(stateWord('unconfirmed')).toBe('check')
  })

  it('reads an unknown state as the cautious one', () => {
    expect(stateWord('made_up')).toBe('check')
    expect(stateWord(null)).toBeNull()
  })
})

const row = (fields: Partial<SentOrderRow> = {}): SentOrderRow => ({
  id: 'so_A1',
  reference: 'K7Q',
  tableId: 'tb_A1',
  table: '7',
  numbered: true,
  itemCount: 3,
  totalMinor: 1250,
  state: 'added',
  reason: null,
  createdAt: new Date('2026-10-26T22:30:00Z'),
  landedAt: null,
  answer: null,
  ...fields,
})

describe('a sent order row', () => {
  const clock = clockIn('Europe/Sofia')

  it("words the time in the venue's zone, not the server's", () => {
    expect(clock(new Date('2026-10-26T22:30:00Z'))).toBe('00:30')
    expect(sentRowView(row(), clock).time).toBe('00:30')
  })

  it('keeps the answer and who gave it, and where it came from', () => {
    const answered = sentRowView(
      row({
        state: 'not_sent',
        answer: { answer: 'not_found', who: { kind: 'person', name: 'Maria' }, via: 'telegram' },
      }),
      clock,
    )
    expect(answered.answer).toEqual({
      answer: 'not_found',
      by: { who: { kind: 'person', name: 'Maria' }, telegram: true },
    })
    expect(answered.state).toBe('notsent')
  })

  it('carries our fields only: no POS reference, no guest data', () => {
    expect(Object.keys(sentRowView(row(), clock)).sort()).toEqual(
      [
        'answer',
        'id',
        'itemCount',
        'landedAt',
        'numbered',
        'reason',
        'reference',
        'state',
        'table',
        'tableId',
        'time',
        'totalMinor',
      ].sort(),
    )
  })
})

const line = (fields: Partial<LogLine> = {}): LogLine => ({
  seq: 1,
  at: new Date('2026-10-26T22:30:00Z'),
  kind: 'sent_order.state',
  tableId: 'tb_A1',
  table: '7',
  numbered: true,
  sentOrderId: 'so_A1',
  reference: 'K7Q',
  paymentId: null,
  fromState: null,
  toState: 'added',
  reason: null,
  who: { kind: 'restro' },
  via: null,
  scope: null,
  cause: null,
  subject: null,
  heldCount: null,
  outsideHours: false,
  codeCount: null,
  amountMinor: null,
  providerKind: null,
  sentOrdersOfDay: null,
  openBills: null,
  callKinds: [],
  settingKeys: [],
  items: [],
  failure: null,
  ...fields,
})

describe('a Log line', () => {
  const input = {
    clock: clockIn('Europe/Sofia'),
    locale: 'en' as const,
    source: 'Mistral',
    venueName: 'Club Nova',
  }

  it('names the venue in an alert line, so no title stops short (RR-57)', () => {
    for (const locale of ['en', 'bg'] as const) {
      for (const reason of Object.keys(ALERT_RULES)) {
        const title = logLineView(line({ kind: 'alert.raised', reason }), {
          ...input,
          locale,
        }).alertTitle
        expect(title, `${locale} ${reason}`).toBeTruthy()
        expect(title, `${locale} ${reason}`).not.toMatch(/(^[:,\s])|[\s,:]$|\s\s/)
      }
    }
    expect(
      logLineView(line({ kind: 'alert.raised', reason: 'ordering_paused' }), input).alertTitle,
    ).toBe('Ordering is paused at Club Nova')
  })

  it('tells a refund its provider held from one it made (#1398)', () => {
    const heldOf = (toState: string) =>
      logLineView(line({ kind: 'payment.refund_seen', toState }), input).refundHeld
    expect(heldOf('held')).toBe(true)
    expect(heldOf('seen')).toBeUndefined()
  })

  it('tells a stop of card payments by Restro’s own key from one by the venue’s account (#1290)', () => {
    const keyOf = (kind: LogLine['kind'], reason: string) =>
      logLineView(line({ kind, reason }), input).restroKey
    expect(keyOf('paying.stopped', 'restro_key')).toBe(true)
    expect(keyOf('paying.stopped', 'access_refused')).toBe(false)
    expect(keyOf('alert.raised', 'restro_key')).toBeUndefined()
  })

  it('tells a removed account from a closed one, and an earlier account from the current (#1290)', () => {
    const removed = (over: Partial<LogLine>) => logLineView(line(over), input).accountRemoved
    const kind = 'payment_account.removed'
    expect(removed({ kind, reason: 'access_removed', earlierAccount: false })).toEqual({
      closed: false,
      earlier: false,
    })
    expect(removed({ kind, reason: 'account_closed', earlierAccount: true })).toEqual({
      closed: true,
      earlier: true,
    })
    expect(removed({ kind: 'settings.changed', reason: 'payments_disconnect' })).toBeUndefined()
  })

  it('says what a stop ended, and that paying stopped unless its own line says so (#1290)', () => {
    const stop = (over: Partial<LogLine>) => logLineView(line(over), input).stop
    const ended = { total: 4, notCharged: 2, unknown: 1, charged: 1 }
    const kind = 'payment_account.removed'
    expect(stop({ kind, stop: { kind: 'access_removed', payingStopped: true, ended } })).toEqual({
      kind: 'access_removed',
      payingPaused: true,
      ended,
    })
    expect(
      stop({ kind, stop: { kind: 'access_removed', payingStopped: false, ended: null } }),
    ).toEqual({ kind: 'access_removed', payingPaused: false, ended: null })
    for (const said of ['restro_key', 'outage'] as const) {
      const stopped = { kind: said, payingStopped: true, ended }
      expect(stop({ kind: 'paying.stopped', stop: stopped })?.payingPaused).toBe(false)
    }
    expect(stop({ kind })).toBeUndefined()
  })

  it('says why a payment ended: the clock on its own night, with the date on another (#1290)', () => {
    const cause = {
      seq: 7,
      kind: 'access_removed' as const,
      providerKind: 'stripe',
      day: '2026-10-26',
      at: new Date('2026-10-26T21:05:00Z'),
    }
    const why = (day: string, locale: 'en' | 'bg' = 'en') =>
      logLineView(line({ kind: 'payment.state', day, why: cause }), { ...input, locale }).why
    expect(why('2026-10-26')).toEqual({
      seq: 7,
      kind: 'access_removed',
      provider: 'Stripe',
      day: '2026-10-26',
      when: '23:05',
    })
    expect(why('2026-10-27')?.when).toBe('26 October, 23:05')
    expect(why('2026-10-27', 'bg')?.when).toBe('26 октомври, 23:05')
  })

  it('says what a late answer was about: a table, a song or a booking (#1290)', () => {
    const late = (over: Partial<LogLine>) =>
      logLineView(
        line({ kind: 'payment.late_answer', toState: 'charged', paymentId: 'py_AB12CD', ...over }),
        input,
      ).lateAnswer
    expect(late({})).toMatchObject({ charged: true, of: 'table', song: null })
    expect(late({ toState: 'not_charged' })).toMatchObject({ charged: false })
    expect(late({ tableId: null, table: null })).toMatchObject({ of: 'booking', song: null })
    const song = { songRequestId: 'sq_1', greeting: false, title: 'Alpha', artist: 'A Band' }
    expect(late({ tableId: null, table: null, songRequestId: 'sq_1', song })).toMatchObject({
      of: 'song',
      song: { title: 'Alpha', artist: 'A Band' },
    })
  })

  it('lists the payments a stop ended, with the date of one that ended on another night (#1290)', () => {
    const cause = {
      seq: 7,
      kind: 'access_removed' as const,
      providerKind: 'stripe',
      day: '2026-10-26',
      at: new Date('2026-10-26T21:05:00Z'),
    }
    const ending = (seq: number, day: string) =>
      line({ kind: 'payment.state', toState: 'not_charged', seq, day, why: cause })
    const { clock: _clock, ...rest } = input
    const rows = nightViews.logEndedView(
      { day: '2026-10-26', rows: [ending(9, '2026-10-27'), ending(8, '2026-10-26')] },
      { ...rest, timezone: 'Europe/Sofia' },
    )
    expect(rows.map((row) => [row.seq, row.date])).toEqual([
      [9, '27 October'],
      [8, undefined],
    ])
    // Under the stop itself, no line says again what stopped it.
    expect(rows.every((row) => row.why === undefined)).toBe(true)
  })

  it('says why a payment ended from its own entry, and once: a stop’s own line says it already (#1290)', () => {
    const because = {
      reason: 'paying_paused',
      pausedBy: 'ordering',
      by: { kind: 'person', name: 'Мира' },
    }
    const ended = (over: Partial<LogLine>) =>
      logLineView(
        line({
          kind: 'payment.state',
          toState: 'released',
          paymentId: 'py_HIDDEN1',
          providerKind: 'stripe',
          because,
          ...over,
        } as Partial<LogLine>),
        input,
      )
    expect(ended({}).because).toEqual({
      key: 'pw_ordering_paused',
      who: 'person',
      provider: 'Stripe',
      by: { who: { kind: 'person', name: 'Мира' }, telegram: false },
    })
    const why = {
      seq: 7,
      kind: 'access_removed' as const,
      providerKind: 'stripe',
      day: '2026-10-26',
      at: new Date('2026-10-26T21:05:00Z'),
    }
    for (const said of [
      { why },
      { cause: 'access_refused' },
      { reason: 'table_freed' },
      { reason: 'release_refused' },
    ] as const) {
      expect(ended(said).because, JSON.stringify(said)).toBeUndefined()
    }
  })

  it('says what a payment that is stuck was for, and where it stands (#1290)', () => {
    const stuck = (over: Partial<LogLine>) =>
      logLineView(line({ paymentId: 'py_AB12CD', providerKind: 'stripe', ...over }), input)
    const song = (greeting: boolean) => ({
      tableId: null,
      table: null,
      song: { songRequestId: 'sq_1', greeting, title: 'Alpha', artist: 'A Band' },
      songKind: greeting ? ('greeting' as const) : ('song' as const),
    })
    const ended = (over: Partial<LogLine>) =>
      stuck({ kind: 'payment.not_ended', reason: 'request_not_played', ...over }).stuck
    expect(ended({ reason: 'lines_moving' })).toEqual({
      kind: 'not_ended',
      word: 'pn_lines_moving',
    })
    expect(ended(song(false))).toEqual({ kind: 'not_ended', word: 'pn_song_not_played' })
    expect(ended(song(true))).toEqual({ kind: 'not_ended', word: 'pn_greet_not_read' })
    expect(ended({ reason: 'a_new_code' })).toEqual({ kind: 'not_ended', word: null })

    const told = { kind: 'payment.team_told', reason: 'not_moving', toState: 'held' } as const
    const view = stuck({ ...told, because: { reason: 'busy', pausedBy: null, by: null } })
    expect(view).toMatchObject({
      stuck: { kind: 'not_moving', state: 'held' },
      paidFor: { of: 'table', song: null },
      because: { key: 'pr_busy' },
    })
    expect(stuck({ ...told, tableId: null, table: null }).paidFor?.of).toBe('booking')
    // The card was charged: why its payment stopped before that is no part of the line.
    const charged = stuck({
      ...told,
      reason: 'charge_not_recorded',
      because: { reason: 'busy', pausedBy: null, by: null },
    })
    expect(charged.stuck).toEqual({ kind: 'charge_not_recorded' })
    expect(charged.because).toBeUndefined()
  })

  it('gives each card that stopped its words, and its reason where no stop’s line says it (#1290)', () => {
    const cards = [
      {
        amountMinor: 1200,
        state: 'captured',
        refundFailed: true,
        reason: 'withdrawn',
        providerKind: 'stripe',
      },
    ]
    const group = { kind: 'payment.state', toState: 'not_charged', cards } as const
    const part = { amountMinor: 1200, state: 'captured', refundFailed: true }
    expect(logLineView(line(group), input).parts).toEqual([
      { ...part, because: { key: 'pw_withdrawn', who: 'guest', provider: 'Stripe' } },
    ])
    const why = {
      seq: 7,
      kind: 'access_removed' as const,
      providerKind: 'stripe',
      day: '2026-10-26',
      at: new Date('2026-10-26T21:05:00Z'),
    }
    expect(logLineView(line({ ...group, why }), input).parts).toEqual([part])
    const { clock: _clock, ...rest } = input
    const [under] = nightViews.logEndedView(
      { day: '2026-10-26', rows: [line({ ...group, day: '2026-10-26', why })] },
      { ...rest, timezone: 'Europe/Sofia' },
    )
    expect(under?.parts).toEqual([part])
  })

  it('says why a card wasn’t charged on that card only, where others of the group were (#1412)', () => {
    const card = { amountMinor: 1200, refundFailed: false, providerKind: 'stripe' }
    const cards = [
      { ...card, state: 'captured', reason: null },
      { ...card, state: 'not_charged', reason: 'capture_refused' },
    ]
    for (const toState of ['captured', 'unconfirmed', 'not_charged', 'outcome_unknown']) {
      const view = logLineView(
        line({
          kind: 'payment.state',
          toState,
          paymentId: 'py_1',
          providerKind: 'stripe',
          cards,
          because: { reason: 'capture_refused', pausedBy: null, by: null },
        } as Partial<LogLine>),
        input,
      )
      expect(
        view.parts?.map((part) => part.because !== undefined),
        toState,
      ).toEqual([false, true])
      expect(view.because, toState).toBeUndefined()
    }
  })

  it('says who cancelled a group payment, on it and on each of its cards (#1290)', () => {
    const mira = { kind: 'person', name: 'Мира' } as const
    const card = { amountMinor: 1200, state: 'released', refundFailed: false, reason: 'cancelled' }
    const cards = [
      { ...card, providerKind: 'stripe', cancelledBy: 'staff' as const, by: mira },
      { ...card, providerKind: 'stripe' },
    ]
    const cancelled = { reason: 'cancelled', pausedBy: null }
    const ended = { kind: 'payment.state', toState: 'released', paymentId: 'py_1', cards } as const
    const by = { who: mira, telegram: false }
    const venue = { key: 'pr_cancelled_venue', who: 'person', provider: 'Stripe', by }
    const staff = logLineView(
      line({ ...ended, because: { ...cancelled, cancelledBy: 'staff', by: mira } }),
      input,
    )
    expect(staff.because).toMatchObject({ key: 'pr_cancelled_venue', who: 'person', by })
    expect(staff.parts?.map((part) => part.because)).toEqual([venue, undefined])
    const guest = { ...cancelled, cancelledBy: 'guest' as const, by: null }
    expect(logLineView(line({ ...ended, because: guest }), input).because).toMatchObject({
      key: 'pr_cancelled',
      who: 'guest',
    })
    const unknown = { ...cancelled, by: null }
    expect(logLineView(line({ ...ended, because: unknown }), input).because).toBeUndefined()
  })

  it('says why a booking’s card was let go, and nothing where the reason is not sure (#1290)', () => {
    const because = (toState: string, reason: string | null) =>
      logLineView(
        line({
          kind: 'reservation.prepayment',
          toState,
          paymentId: 'py_1',
          providerKind: 'stripe',
          because: { reason, pausedBy: null, by: null },
        } as Partial<LogLine>),
        input,
      ).because
    expect(because('released', 'cancelled')).toMatchObject({ key: 'pw_booking_cancelled' })
    for (const reason of ['expired', 'hold_expired']) {
      expect(because('released', reason)).toMatchObject({ key: 'pr_expired' })
      expect(because('outcome_unknown', reason)).toBeUndefined()
    }
    expect(because('released', null)).toBeUndefined()
    expect(because('not_charged', 'cancelled')).toBeUndefined()
  })

  it('says nothing untrue of a payment that was charged, or that nobody knows of (#1290)', () => {
    const say = (key: string, values: Record<string, string | number> = {}) =>
      ((en.tonight as unknown as Record<string, string>)[key] ?? key).replace(
        /\{(\w+)\}/g,
        (_, name: string) => String(values[name] ?? ''),
      )
    const words = "the card payment wasn't completed"
    const drawn = (fields: object) => {
      const row = line({
        kind: 'payment.state',
        paymentId: 'py_1',
        providerKind: 'stripe',
        amountMinor: 1200,
        ...fields,
      } as Partial<LogLine>)
      const view = logLineView(row, input)
      const [csv] = logExportRows([{ day: '2026-10-26', rows: [view] }], {
        say,
        source: 'Till',
        currency: 'EUR',
        locale: 'en_US',
      })
      return { view, csv: csv?.what ?? '' }
    }
    const song = {
      table: null,
      songRequestId: 'sq_1',
      songKind: 'song',
      song: { title: 'Song', artist: 'Artist' },
    }
    const endings = [
      ['payment.state', 'expired', {}],
      ['song_request.money', 'hold_expired', song],
      ['song_request.money', 'hold_expired', { ...song, songKind: 'greeting' }],
    ] as const
    for (const [kind, reason, whose] of endings) {
      const because = { reason, pausedBy: null, by: null }
      const told = drawn({ ...whose, kind, toState: 'released', because })
      expect(told.view.because?.key, kind).toBe('pr_expired')
      expect(told.csv).toContain(words)
      for (const toState of ['captured', 'outcome_unknown']) {
        for (const said of [kind, 'payment.team_told']) {
          const silent = drawn({ ...whose, kind: said, toState, because })
          expect(silent.view.because, `${said} ${toState}`).toBeUndefined()
          expect(silent.csv).not.toBe('')
          expect(silent.csv).not.toContain(words)
        }
      }
    }
    // Nor any other reason that a charge makes untrue. Who took their card back stays true.
    const charged = (reason: string) =>
      drawn({
        toState: 'released',
        cards: ['captured', 'outcome_unknown'].map((state) => ({
          amountMinor: 1200,
          state,
          refundFailed: false,
          reason,
          providerKind: 'stripe',
        })),
      })
    for (const reason of ['hold_refused', 'capture_refused', 'hold_expired', 'not_held']) {
      const { view, csv } = charged(reason)
      expect(view.parts, reason).toHaveLength(2)
      for (const part of view.parts ?? []) expect(part, reason).not.toHaveProperty('because')
      expect(csv, reason).not.toContain('Why')
    }
    expect(charged('withdrawn').view.parts?.map((part) => part.because?.key)).toEqual([
      'pw_withdrawn',
      'pw_withdrawn',
    ])
    expect(charged('withdrawn').csv).toContain('Why')
    // One guest's card goes by its own state, not the group payment's.
    const card = {
      amountMinor: 1200,
      refundFailed: true,
      reason: 'expired',
      providerKind: 'stripe',
    }
    const group = drawn({
      toState: 'released',
      cards: ['captured', 'outcome_unknown', 'released'].map((state) => ({ ...card, state })),
    })
    expect(group.view.parts?.map((part) => part.because?.key)).toEqual([
      undefined,
      undefined,
      'pr_expired',
    ])
    expect(group.csv.split(words)).toHaveLength(2)
  })

  it('hands End of night and the payment’s sheet who cancelled, and no id of theirs (#1290)', () => {
    const at = new Date('2026-12-24T22:05:00Z')
    const step = { kind: 'payment.state', at, toState: 'released', reason: 'cancelled', via: null }
    const who = { kind: 'person', name: 'Мира' }
    const sheet = (cancelledBy?: 'guest' | 'staff') =>
      paymentDetailView(
        {
          payment: {
            at,
            reason: 'cancelled',
            ...(cancelledBy === undefined ? {} : { cancelledBy }),
          },
          number: 1,
          lines: [],
          refundRouteOff: false,
          steps: [{ ...step, who, ...(cancelledBy === undefined ? {} : { cancelledBy }) }],
          providerKind: null,
          refunds: [],
          dispute: null,
          evidence: null,
        } as never,
        'Europe/Sofia',
      )
    expect(sheet('staff')).toMatchObject({
      row: { cancelledBy: 'staff' },
      steps: [{ cancelledBy: 'staff' }],
    })
    expect(sheet().row).not.toHaveProperty('cancelledBy')
    expect(sheet().steps[0]).not.toHaveProperty('cancelledBy')
  })

  it('dates the provider’s later answer only when it came on another night (#1290)', () => {
    const answer = (day: string, at: string) => ({
      charged: true,
      providerKind: 'stripe',
      at: new Date(at),
      day,
    })
    const later = (locale: 'en' | 'bg') =>
      logLineView(
        line({
          kind: 'payment.state',
          day: '2026-10-26',
          laterAnswers: [
            answer('2026-10-26', '2026-10-26T21:05:00Z'),
            answer('2026-10-27', '2026-10-27T21:05:00Z'),
          ],
        }),
        { ...input, locale },
      ).laterAnswers
    expect(later('en')).toEqual([
      { charged: true, provider: 'Stripe', when: '23:05' },
      { charged: true, provider: 'Stripe', when: '27 October, 23:05' },
    ])
    expect(later('bg')?.[1]?.when).toBe('27 октомври, 23:05')
  })

  it('titles an alert with what it was about when it was raised (#1290)', () => {
    const titled = (alertSaid?: LogLine['alertSaid']) =>
      logLineView(
        line({
          kind: 'alert.raised',
          reason: 'payment_capture_failed',
          table: '7',
          numbered: true,
          ...(alertSaid === undefined ? {} : { alertSaid }),
        }),
        input,
      ).alertTitle
    expect(titled({ outcome: 'unknown' })).toMatch(/not known/i)
    expect(titled()).not.toMatch(/not known/i)
  })

  it('asks for the storno only if a receipt was printed, on each line that closes the alert (#1412)', () => {
    const titled = (kind: 'alert.raised' | 'alert.done' | 'alert.cleared', table: string | null) =>
      logLineView(
        line({
          kind,
          reason: 'payment_refunded',
          table,
          paymentId: 'py_1',
          providerKind: 'stripe',
          alertSaid: { receiptNotKnown: true },
        }),
        input,
      ).alertTitle
    for (const kind of ['alert.raised', 'alert.done', 'alert.cleared'] as const) {
      expect(titled(kind, '7'), kind).toMatch(
        /^Table 7: a refund was made in Stripe\. If a receipt was printed for the payment, make the storno in /,
      )
      expect(titled(kind, null), `${kind}, a booking`).toMatch(
        /^A booking’s prepayment was refunded in Stripe\. If a receipt was printed for it, make the storno in /,
      )
    }
  })

  it('titles a stuck song payment on the Log by its code, as the message does (#1214)', () => {
    const titled = (alertSaid?: LogLine['alertSaid']) =>
      logLineView(
        line({
          kind: 'alert.raised',
          reason: 'payment_stuck',
          table: null,
          paymentId: 'py_1',
          songRequestId: 'sq_1',
          ...(alertSaid === undefined ? {} : { alertSaid }),
        }),
        input,
      ).alertTitle
    expect(titled({ code: 'not_released' })).toMatch(/should be released, but may still stand$/)
    expect(titled({ code: 'not_taken' })).toMatch(/no record that it was taken$/)
    expect(titled()).toMatch(/payment needs checking$/)
  })

  it('carries what was recorded about a refund, and what was taken back (#1290)', () => {
    const answered = (toState: string) =>
      logLineView(line({ kind: 'payment.refund_answered', toState }), input).refundAnswer
    expect(['refunded', 'not_refunded', 'open'].map(answered)).toEqual([
      'refunded',
      'not_refunded',
      'undone',
    ])
    const noReceipt = (toState: string) =>
      logLineView(line({ kind: 'payment.no_receipt', toState }), input).noReceiptUndone
    expect(['done', 'open'].map(noReceipt)).toEqual([false, true])
    expect(
      logLineView(line({ kind: 'payment.refund_unknown', toState: 'unknown' }), input),
    ).not.toHaveProperty('refundAnswer')
  })

  it('names the alert’s table when it has one', () => {
    const view = logLineView(
      line({ kind: 'alert.raised', reason: 'payment_stranded', table: '7', numbered: true }),
      input,
    )
    expect(view.alertTitle).toContain('Table 7')
  })

  it('names the table on the done line as on the raised one (RR-91)', () => {
    for (const kind of ['alert.raised', 'alert.done'] as const) {
      const view = logLineView(
        line({ kind, reason: 'order_unconfirmed', table: '1', numbered: true }),
        input,
      )
      expect(view.alertTitle, kind).toBe('Table 1: an order couldn’t be confirmed')
    }
  })

  it("names a sold-out line's items in the admin's language, counting the ones gone (#514)", () => {
    const mojito = { name: { bg_BG: 'Мохито', en_US: 'Mojito' }, defaultLocale: 'bg_BG' }
    const view = logLineView(
      line({ kind: 'sold_out.marked', via: 'tonight', items: [mojito, null] }),
      input,
    )
    expect(view.soldOut).toEqual({ names: ['Mojito'], unnamed: 1, studio: false })
    const bg = logLineView(line({ kind: 'sold_out.cleared', via: 'studio', items: [mojito] }), {
      ...input,
      locale: 'bg',
    })
    expect(bg.soldOut).toEqual({ names: ['Мохито'], unnamed: 0, studio: true })
    // Only the sold-out kinds carry it.
    expect('soldOut' in logLineView(line(), input)).toBe(false)
  })

  it("names an out-of-stock alert's item by the guest menu's name, and none when it is gone", () => {
    const named = logLineView(
      line({
        kind: 'alert.raised',
        reason: 'item_out_of_stock',
        items: [{ name: { bg_BG: 'Мохито', en_US: 'Mojito' }, defaultLocale: 'bg_BG' }],
      }),
      input,
    )
    expect(named.alertTitle).toBe('Out of stock in Mistral: Mojito. Hidden from the guest menu.')
    const gone = logLineView(
      line({ kind: 'alert.done', reason: 'item_out_of_stock', items: [null] }),
      input,
    )
    expect(gone.alertTitle).toBe('Out of stock in Mistral: an item. Hidden from the guest menu.')
  })

  it('takes a menu text in the reader’s language, else the menu’s default, else the first', () => {
    const both = { bg_BG: 'Мохито', en_US: 'Mojito' }
    expect(menuTextIn('bg', { name: both, defaultLocale: 'en_US' })).toBe('Мохито')
    expect(menuTextIn('en', { name: both, defaultLocale: 'bg_BG' })).toBe('Mojito')
    const noEnglish = { bg_BG: 'Мохито', de_DE: 'Mojito-DE' }
    expect(menuTextIn('en', { name: noEnglish, defaultLocale: 'de_DE' })).toBe('Mojito-DE')
    expect(menuTextIn('en', { name: noEnglish, defaultLocale: null })).toBe('Мохито')
    expect(menuTextIn('en', null)).toBeNull()
    expect(menuTextIn('en', { name: {}, defaultLocale: 'bg_BG' })).toBeNull()
  })

  it('keeps the answer apart from an ordinary move', () => {
    const answer = logLineView(line({ reason: 'staff_found' }), input)
    expect(answer.answer).toBe('found')
    expect(logLineView(line(), input).answer).toBeNull()
  })

  it("titles an alert by its own kind, in the admin's language", () => {
    const view = logLineView(line({ kind: 'alert.raised', reason: 'order_unconfirmed' }), input)
    expect(view.alertTitle).toBeTruthy()
    expect(view.alertTitle).not.toContain('order_unconfirmed')
  })

  it('marks a receipt line as the mark or its Undo, with the number the guest shows (#200)', () => {
    const marked = logLineView(
      line({
        kind: 'receipt.brought',
        paymentId: 'py_A1',
        fromState: 'to_bring',
        toState: 'brought',
      }),
      input,
    )
    const undone = logLineView(
      line({
        kind: 'receipt.brought',
        paymentId: 'py_A1',
        fromState: 'brought',
        toState: 'to_bring',
      }),
      input,
    )
    expect(marked.receipt).toEqual({ undone: false, paymentNumber: paymentNumberOf('py_A1') })
    expect(undone.receipt).toEqual({ undone: true, paymentNumber: paymentNumberOf('py_A1') })
    // Every other kind is untouched.
    expect('receipt' in logLineView(line(), input)).toBe(false)
  })

  it('words a guard and a setting, and falls back to a plain word for an unknown one', () => {
    expect(logLineView(line({ kind: 'guard.tripped', reason: 'pin_wrong' }), input).guard).toBe(
      'pin',
    )
    expect(logLineView(line({ kind: 'guard.tripped', reason: 'new_guard' }), input).guard).toBe(
      'other',
    )
    expect(
      logLineView(line({ kind: 'settings.changed', reason: 'payment_table' }), input).setting,
    ).toEqual(['pay_table'])
    expect(logLineView(line({ kind: 'settings.changed', reason: 'x' }), input).setting).toEqual([
      'setting',
    ])
  })

  it('words a pause cause only when it has a word', () => {
    expect(logLineView(line({ kind: 'pause.started', cause: 'staff' }), input).cause).toBe('staff')
    expect(
      logLineView(line({ kind: 'pause.started', cause: 'pos_unreachable' }), input).cause,
    ).toBe('unreachable')
    expect(logLineView(line({ kind: 'pause.started', cause: 'made_up' }), input).cause).toBeNull()
  })

  it('words each cause of a connection pause, and "a problem" for one with none (#921)', () => {
    const connection = { kind: 'connection' as const, name: null }
    for (const cause of [
      'training_mode',
      'fiscal_device',
      'credentials',
      'no_rights',
      'cash_desk_missing',
      'period_closed',
    ]) {
      expect(
        logLineView(line({ kind: 'pause.started', cause, scope: connection }), input).cause,
      ).toBe(cause)
    }
    expect(
      logLineView(
        line({ kind: 'pause.started', cause: 'unconfirmed_orders', scope: connection }),
        input,
      ).cause,
    ).toBe('unconfirmed')
    // Restro's team must fix it (#919).
    expect(
      logLineView(
        line({ kind: 'pause.started', cause: 'pos_answer_unreadable', scope: connection }),
        input,
      ).cause,
    ).toBe('pos_answer_unreadable')
    expect(
      logLineView(line({ kind: 'pause.started', cause: 'made_up', scope: connection }), input)
        .cause,
    ).toBe('other')
    // Not a connection pause, or not a start: no words, so no code.
    expect(
      logLineView(line({ kind: 'pause.lifted', cause: 'made_up', scope: connection }), input).cause,
    ).toBeNull()
  })
})

const night = (fields: Partial<NightRead> = {}): NightRead => ({
  day: '2026-10-26',
  days: ['2026-10-26'],
  today: false,
  hasService: true,
  dayEndsAt: '07:00',
  closedAt: new Date('2026-10-27T05:05:00Z'),
  ended: false,
  endedAt: null,
  full: true,
  fix: [
    {
      alertId: 'al_A1',
      sentOrderId: 'so_A1',
      reference: 'K7Q',
      tableId: 'tb_A1',
      table: '7',
      numbered: true,
      items: [{ name: 'Gin tonic', options: ['no mint'], qty: 2 }],
      at: new Date('2026-10-26T22:30:00Z'),
      sentAt: new Date('2026-10-26T22:29:00Z'),
      billBeforeMinor: 4200,
      landedAt: null,
      answer: null,
    },
    {
      alertId: null,
      sentOrderId: 'so_B2',
      reference: 'M2P',
      tableId: 'tb_B2',
      table: 'Loge',
      numbered: false,
      items: [],
      at: new Date('2026-10-26T23:00:00Z'),
      sentAt: null,
      billBeforeMinor: null,
      landedAt: null,
      answer: { answer: 'found', who: { kind: 'person', name: 'Georgi' }, via: null },
    },
  ],
  sent: {
    counts: { all: 84, notAdded: 5, added: 79, notSent: 3, unconfirmed: 2 },
    notAdded: {
      day: '2026-10-26',
      rows: [row({ state: 'unconfirmed' })],
      hasMore: false,
      counts: { all: 84, notAdded: 5, added: 79, notSent: 3, unconfirmed: 2 },
    },
  },
  totals: {
    sittings: 30,
    sentOrders: 84,
    sentOrdersAdded: 79,
    sentOrdersNotSent: 3,
    sentOrdersUnconfirmed: 2,
    addedMinor: 123456,
    waiterCalls: 12,
    alerts: 4,
    pauses: 1,
    // A night closed before the funnel was written: every number of it is unknown (#358).
    menusOpened: null,
    itemsOpened: null,
    linesAdded: null,
    linesRemoved: null,
    sendsTried: null,
    sendsRefused: null,
    paysStarted: null,
    paysFinished: null,
    paysFailed: null,
    callsOpened: null,
    sittingsWithMenuOpened: null,
    sittingsWithLinesAdded: null,
    languageChosen: null,
    posAnswerSeconds: null,
  },
  reservations: null,
  money: null,
  ...fields,
})

describe('the end of the night', () => {
  it('splits section 1 into the problems that wait and the ones already answered', () => {
    const view = nightView(night(), 'Europe/Sofia')
    expect(view.fix.map((r) => r.check?.reference)).toEqual(['K7Q'])
    expect(view.fix[0]?.kind).toBe('check')
    expect(view.fix[0]?.check?.sentAt).toBe('00:29')
    expect(view.answered).toEqual([
      {
        sentOrderId: 'so_B2',
        reference: 'M2P',
        table: 'Loge',
        numbered: false,
        answer: 'found',
        by: { who: { kind: 'person', name: 'Georgi' }, telegram: false },
      },
    ])
  })

  it('hands a staff role no money: the view has no field for tips or captured money', () => {
    const view = nightView(night({ full: false }), 'Europe/Sofia')
    expect(view.full).toBe(false)
    expect(JSON.stringify(view)).not.toMatch(/tip|captured|payments/i)
  })
})

it('names Restro’s team in the file, never the person (D211)', () => {
  const words = en.tonight as unknown as Record<string, string>
  const read = night()
  const view = nightView(
    {
      ...read,
      fix: read.fix.map((problem) => ({
        ...problem,
        ...(problem.answer === null
          ? {}
          : { answer: { ...problem.answer, who: { kind: 'restro_team' as const } } }),
      })),
    },
    'Europe/Sofia',
  )
  const rows = nightCsvRows(view, [], {
    say: (key: string) => words[key] ?? key,
    source: 'tonight',
    timezone: 'Europe/Sofia',
  })
  expect(JSON.stringify(rows)).toContain("Restro's team")
})

describe('the reservation group of the end of the night (#408, D144)', () => {
  const counts = {
    resBookings: 5,
    resWalkIns: 2,
    resArrived: 4,
    resBookingsArrived: 3,
    resNoShows: 1,
    resCancelled: 1,
    resNotSeated: 1,
    resCoversBooked: 18,
    resCoversSeated: 14,
    noShowRate: 25,
    // The door's rest (#360): no screen reads it yet, the view passes it through.
    door: {
      resBlocks: 0,
      resPrepayAsked: 0,
      resPrepayTaken: 0,
      resPrepayMinor: null,
      resSatSeconds: null,
      resLateSeconds: null,
      resWaitedSeconds: null,
      resBookedAheadSeconds: null,
      resCancelLeadSeconds: null,
    },
  }
  const words = en.tonight as unknown as Record<string, string>
  const say = (key: string) => words[key] ?? key
  const csv = (view: ReturnType<typeof nightView>) =>
    nightCsvRows(view, [], { say, source: 'tonight', timezone: 'Europe/Sofia' })
  const door = (rows: ReturnType<typeof csv>) => rows.filter((row) => row.section === words.nt_res)

  it('is hidden, in the view and in the file, where reservations are off', () => {
    const view = nightView(night({ reservations: null }), 'Europe/Sofia')
    expect(view.reservations).toBeNull()
    expect(door(csv(view))).toEqual([])
  })

  it('shows zeros, and no rate, when reservations are on and nobody booked', () => {
    const zeros = {
      resBookings: 0,
      resWalkIns: 0,
      resArrived: 0,
      resBookingsArrived: 0,
      resNoShows: 0,
      resCancelled: 0,
      resNotSeated: 0,
      resCoversBooked: 0,
      resCoversSeated: 0,
      noShowRate: null,
      door: {
        resBlocks: 0,
        resPrepayAsked: 0,
        resPrepayTaken: 0,
        resPrepayMinor: null,
        resSatSeconds: null,
        resLateSeconds: null,
        resWaitedSeconds: null,
        resBookedAheadSeconds: null,
        resCancelLeadSeconds: null,
      },
    }
    const view = nightView(night({ reservations: zeros }), 'Europe/Sofia')
    expect(view.reservations).toEqual(zeros)
    expect(door(csv(view)).map((row) => row.detail)).toEqual([
      '0',
      '0',
      '0',
      '0',
      '0',
      '0',
      '0',
      '0',
      '',
    ])
  })

  it('writes one CSV row per count, in the screen’s order, with the rate as a percentage', () => {
    const rows = door(csv(nightView(night({ reservations: counts }), 'Europe/Sofia')))
    expect(rows.map((row) => [row.what, row.detail])).toEqual([
      ['Bookings', '5'],
      ['Walk-ins', '2'],
      ['Arrived', '4'],
      ['No-shows', '1'],
      ['Cancelled', '1'],
      ['Not seated', '1'],
      ['Covers booked', '18'],
      ['Covers seated', '14'],
      ['No-show rate', '25%'],
    ])
  })

  it('gives a role with night.view alone the group and no money', () => {
    const view = nightView(
      night({ full: false, money: null, reservations: counts }),
      'Europe/Sofia',
    )
    expect(view.reservations).toEqual(counts)
    expect(view.money).toBeNull()
    expect(door(csv(view))).toHaveLength(9)
    expect(JSON.stringify(csv(view))).not.toMatch(/captured|tip/i)
  })
})

describe('the screen review Log lines (S15, S20)', () => {
  const input = {
    clock: clockIn('Europe/Sofia'),
    locale: 'en' as const,
    source: 'Mistral',
    venueName: 'Club',
  }

  it('keeps what Restro’s team changed, and no part it does not know (D211)', () => {
    const changed = (reason: string | null) =>
      logLineView(line({ kind: 'restro.changed', reason }), input).changed
    expect(CHANGED_PARTS.map(changed)).toEqual([...CHANGED_PARTS])
    expect(changed('something_new')).toBeNull()
    expect(changed(null)).toBeNull()
    expect(logLineView(line(), input)).not.toHaveProperty('changed')
  })

  it('names a changed setting by its part of Settings', () => {
    const changed = (reason: string, keys: string[] = []) =>
      logLineView(line({ kind: 'settings.changed', reason, settingKeys: keys }), input).setting
    expect(changed('ordering', ['serviceHours', 'closedDayHours'])).toEqual(['hours'])
    expect(changed('ordering', ['capMinor', 'spot'])).toEqual(['limits', 'location'])
    expect(changed('payment_table')).toEqual(['pay_table'])
    // The Table manager's tag (D194) has its own word, not "a setting".
    expect(changed('table_tag')).toEqual(['table_tag'])
    // The Table manager's other commands each have their own word too (D195).
    expect(changed('table_linked')).toEqual(['table_link'])
    expect(changed('tables_removed')).toEqual(['tables_removed'])
    expect(changed('tables_archived')).toEqual(['tables_archived'])
    expect(changed('pay_first')).toEqual(['pay_rule'])
    // The menu languages (#1373): the entry keeps no setting keys, only its reason.
    expect(changed('languages')).toEqual(['menu_languages'])
    expect(changed('refund_route')).toEqual(['refunds'])
    expect(changed('telegram_linked')).toEqual(['telegram'])
    expect(changed('ordering')).toEqual(['setting'])
    expect(settingWordsOf(null, ['unknownKey'])).toEqual(['setting'])
    // A key with no part of its own is still said, after the parts that are named.
    expect(changed('ordering', ['unknownKey', 'capMinor'])).toEqual(['limits', 'setting'])
    // The alerts form saves the Telegram chat too: its keys say which part changed.
    expect(changed('alerts', ['telegramChatId'])).toEqual(['telegram'])
    expect(changed('alerts', ['alertRecipientUserIds', 'telegramChatId'])).toEqual([
      'alerts',
      'telegram',
    ])
    expect(changed('alerts')).toEqual(['alerts'])
    expect(changed('telegram_unlinked')).toEqual(['telegram'])
    expect(logLineView(line(), input).setting).toEqual([])
  })

  it('keeps why a payment step was logged, for the freed table and the refused release', () => {
    const step = (reason: string | null) =>
      logLineView(line({ kind: 'payment.state', toState: 'captured', reason }), input).paymentReason
    expect(step('table_freed')).toBe('table_freed')
    expect(step('release_refused')).toBe('release_refused')
    expect(step(null)).toBeNull()
  })

  // The cause is written only with "capture stopped" recorded, so the words may say "not charged".
  it('marks the line where a payment ended because the provider refused Restro’s access (#1290)', () => {
    const step = (kind: LogLine['kind'], cause: string | null) =>
      logLineView(line({ kind, toState: 'isolated', cause }), input)
    expect(step('payment.state', 'access_refused')).toMatchObject({ accessRefused: true })
    expect(step('payment.state', 'expired')).toMatchObject({ accessRefused: false })
    expect(step('sent_order.state', 'access_refused')).toMatchObject({ accessRefused: false })
  })
})

describe('a sent order detail (#1043)', () => {
  const detail = (posBillRef: string | null) =>
    sentDetailView({ order: row(), lines: [], sentAt: null, posBillRef, steps: [] }, 'Europe/Sofia')

  it('says only that it joined a bill, never the POS reference', () => {
    expect(detail('acc 1 #2').onBill).toBe(true)
    expect(detail(null).onBill).toBe(false)
    expect(JSON.stringify(detail('acc 1 #2'))).not.toContain('acc 1')
  })
})
