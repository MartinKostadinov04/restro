// The rows of the Log's two exports (#87), without a database: oldest first with the day in front of
// the time, the screens' own words, amounts only as minor units for core's CSV writer (the money
// module), our ids only, and the end-of-night CSV's byte-order mark and columns.
import { nightCsv } from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import bg from '../../../messages/bg.json'
import en from '../../../messages/en.json'
import { logExportRows, sentExportRows } from './export-csv'
import { paymentCsvRow } from './night-csv'
import type { LogLineView, SentRowView } from './night-view'
import type { PaymentRowView } from './payment-view'

/** The `tonight` messages as a translator, with `{name}` filled in (no ICU plurals needed here). */
function say(messages: Record<string, string>) {
  return (key: string, values: Record<string, string | number> = {}) =>
    (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ''))
}
const english = say(en.tonight as unknown as Record<string, string>)
const bulgarian = say(bg.tonight as unknown as Record<string, string>)

const sent = (fields: Partial<SentRowView> = {}): SentRowView => ({
  id: 'so_A1',
  reference: 'K7Q',
  tableId: 'tb_A1',
  table: '7',
  numbered: true,
  itemCount: 3,
  totalMinor: 1250,
  state: 'added',
  reason: null,
  time: '23:14',
  landedAt: null,
  answer: null,
  ...fields,
})

const logLine = (fields: Partial<LogLineView> = {}): LogLineView => ({
  seq: 1,
  time: '23:10',
  kind: 'sitting.opened',
  table: '7',
  numbered: true,
  sentOrderId: null,
  reference: null,
  state: null,
  reason: null,
  answer: null,
  by: { who: { kind: 'person', name: 'Maria' }, telegram: false },
  scope: null,
  cause: null,
  alertTitle: null,
  guard: null,
  setting: [],
  subject: null,
  heldCount: null,
  codeCount: null,
  amountMinor: null,
  paymentState: null,
  paymentReason: null,
  accessRefused: false,
  paymentAnswer: null,
  provider: null,
  disputeState: null,
  refundFailed: false,
  stornoUndone: false,
  refundSeenUndone: false,
  paymentId: null,
  sentOrdersOfDay: null,
  openBills: null,
  endedEarly: false,
  outsideHours: false,
  reservationStatus: null,
  songStatus: null,
  songGreeting: null,
  songReason: null,
  callKinds: [],
  callUndone: false,
  ...fields,
})

describe('the sent orders export', () => {
  it('lists the days oldest first, each day oldest first, with the day in front of the time', () => {
    const rows = sentExportRows(
      [
        {
          day: '2026-10-25',
          rows: [
            sent({ reference: 'LATE', time: '23:59' }),
            sent({ reference: 'EARLY', time: '22:00' }),
          ],
        },
        { day: '2026-10-26', rows: [sent({ reference: 'NEXT', time: '23:14' })] },
      ],
      { say: english, source: 'barsy' },
    )
    expect(rows.map((row) => [row.time, row.reference])).toEqual([
      ['2026-10-25 22:00', 'EARLY'],
      ['2026-10-25 23:59', 'LATE'],
      ['2026-10-26 23:14', 'NEXT'],
    ])
  })

  it('writes the end-of-night CSV: BOM, the same columns, the amount as a decimal, no ids', () => {
    const rows = sentExportRows(
      [
        {
          day: '2026-10-26',
          rows: [
            sent({
              state: 'check',
              answer: {
                answer: 'found',
                by: { who: { kind: 'person', name: 'Maria' }, telegram: true },
              },
            }),
          ],
        },
      ],
      { say: english, source: 'barsy' },
    )
    const csv = nightCsv(rows, 'EUR')
    expect(
      csv.startsWith('﻿section,time,table,reference,what,state,reason,answer,who,amount,tip,detail'),
    ).toBe(true)
    const line = csv.split('\r\n')[1] ?? ''
    expect(line).toContain('2026-10-26 23:14')
    expect(line).toContain('K7Q')
    expect(line).toContain(',12.50,')
    expect(csv).not.toMatch(/\b(so|tb|nd|vn|tn|sm)_[0-9A-Za-z]{4,}/)
  })

  it('words the rows in Bulgarian when the admin reads Bulgarian', () => {
    const [row] = sentExportRows([{ day: '2026-10-26', rows: [sent()] }], {
      say: bulgarian,
      source: 'barsy',
    })
    expect(row?.table).toBe('Маса 7')
    expect(row?.section).toBe(bg.tonight.nt_sent)
  })
})

describe('the Log export', () => {
  const context = { say: english, source: 'barsy', currency: 'EUR', locale: 'en-GB' } as const

  it('has one row per line the venue sees, oldest first, worded as the screen words it', () => {
    const rows = logExportRows(
      [
        {
          day: '2026-10-26',
          rows: [
            logLine({ seq: 3, time: '23:40', kind: 'sitting.ended' }),
            logLine({ seq: 2, time: '23:30', kind: 'lease.taken_over' }),
            logLine({ seq: 1, time: '23:10', kind: 'sitting.opened' }),
          ],
        },
      ],
      context as never,
    )
    expect(rows.map((row) => row.time)).toEqual(['2026-10-26 23:10', '2026-10-26 23:40'])
    expect(rows[0]).toMatchObject({
      section: en.tonight.tab_log,
      table: 'Table 7',
      who: 'Maria',
    })
    expect(rows[0]?.what).toBe(english('lg_opened', { table: 'Table 7' }))
  })

  it('says how each card of a group payment stopped, and why, as the screen does (#1290)', () => {
    const [row] = logExportRows(
      [
        {
          day: '2026-10-26',
          rows: [
            logLine({
              kind: 'payment.state',
              paymentState: 'not_charged',
              parts: [
                { amountMinor: 1200, state: 'captured', refundFailed: true },
                {
                  amountMinor: 800,
                  state: 'released',
                  refundFailed: false,
                  because: { key: 'pw_withdrawn', who: 'guest', provider: 'Stripe' },
                },
              ],
            }),
          ],
        },
      ],
      context as never,
    )
    expect(row?.what).toContain(
      " · One guest's part, €12.00: charged, the refund didn't go through · ",
    )
    expect(row?.what).toMatch(/ · Why \(the guest\): the guest took their part back$/)
  })

  it('says what a stop ended and why a payment ended, as the screen does (#1290)', () => {
    const rows = (locale: typeof english) =>
      logExportRows(
        [
          {
            day: '2026-10-26',
            rows: [
              logLine({
                seq: 2,
                kind: 'payment.state',
                paymentState: 'not_charged',
                why: {
                  seq: 1,
                  kind: 'account_closed',
                  provider: 'Stripe',
                  day: '2026-10-26',
                  when: '23:05',
                },
              }),
              logLine({
                seq: 1,
                kind: 'payment_account.removed',
                table: null,
                accountRemoved: { closed: true, earlier: false },
                provider: 'Stripe',
                stop: {
                  kind: 'account_closed',
                  payingPaused: true,
                  ended: { total: 4, notCharged: 2, unknown: 1, charged: 1 },
                },
              }),
            ],
          },
        ],
        { ...context, say: locale } as never,
      ).map((row) => row.what ?? '')
    const [cause = '', ending = ''] = rows(english)
    expect(cause).toContain("The venue's account at Stripe was closed")
    expect(cause).toContain('not charged: 2 · not known if charged: 1 · charged after all: 1')
    expect(cause).toContain('Card payments in the app were paused because of this')
    expect(ending).toMatch(/ · Why: the account at Stripe was closed, 23:05$/)
    const [bgCause = '', bgEnding = ''] = rows(bulgarian)
    expect(bgCause).toContain(
      'не е таксувано: 2 · не е ясно дали е таксувано: 1 · все пак е таксувано: 1',
    )
    expect(bgEnding).toMatch(/ · Причина: сметката в Stripe е закрита, 23:05$/)
  })

  it('carries a payment line’s amount as minor units for the money module, never a float', () => {
    const rows = logExportRows(
      [
        {
          day: '2026-10-26',
          rows: [
            logLine({
              kind: 'payment.answered',
              paymentAnswer: 'receipt_printed',
              amountMinor: 4200,
            }),
          ],
        },
      ],
      context as never,
    )
    expect(rows[0]?.amountMinor).toBe(4200)
    expect(nightCsv(rows, 'EUR')).toContain(',42.00,')
  })

  it('names Telegram when an answer came from there, and keeps no id in the file', () => {
    const rows = logExportRows(
      [
        {
          day: '2026-10-26',
          rows: [
            logLine({
              kind: 'sent_order.state',
              sentOrderId: 'so_A1',
              reference: 'K7Q',
              state: 'added',
              answer: 'found',
              by: { who: { kind: 'person', name: 'Maria' }, telegram: true },
            }),
          ],
        },
      ],
      context as never,
    )
    expect(rows[0]?.who).toBe(english('lg_via_tg', { who: 'Maria' }))
    expect(JSON.stringify(rows)).not.toMatch(/so_A1/)
  })
})

// A payment still waiting for a manager's answer is erased at its 18 months like any other (Martin
// 12-03). Until then the day's CSV is the venue's copy of it: the payment is a row of its own,
// marked by its state, so the venue's books keep it after Restro's row goes.
describe('the day CSV of an unanswered payment', () => {
  const payment: PaymentRowView = {
    id: 'py_A1',
    table: '7',
    numbered: true,
    bar: null,
    payTable: null,
    state: 'unconfirmed',
    reason: 'close_unknown',
    amountMinor: 1450,
    tipMinor: null,
    receiptNumber: null,
    currency: 'EUR',
    time: '23:40',
  }

  it('is a row of its own, marked as not confirmed, in both languages', () => {
    expect(paymentCsvRow(payment, english, 'Mistral')).toMatchObject({
      reference: 'py_A1',
      state: en.tonight.ps_unconfirmed,
      amountMinor: 1450,
    })
    expect(paymentCsvRow(payment, bulgarian, 'Mistral').state).toBe(bg.tonight.ps_unconfirmed)
    const line =
      nightCsv([paymentCsvRow(payment, english, 'Mistral')], 'EUR').split('\r\n')[1] ?? ''
    expect(line).toContain(',py_A1,')
    expect(line).toContain(`,${en.tonight.ps_unconfirmed},`)
    expect(line).toContain(',14.50,')
  })
})
