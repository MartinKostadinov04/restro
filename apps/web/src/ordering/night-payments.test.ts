// The pure parts of the end of the night's payments (#115): the meta line drops the pieces a
// payment doesn't have yet, and the CSV carries a payment under our own id, never a provider's.
import { describe, expect, it } from 'vitest'

import { moneyCsvRows, paymentCsvRow } from '@/server/tonight/night-csv'
import type { MoneySectionsView, PaymentRowView } from '@/server/tonight/payment-view'

import { joinedMeta } from './night-payments'

const RAW = '{table} · paid at {payTable} · {bar} · receipt {rcpt}'

describe('the meta line of a payment', () => {
  it('names every piece it has', () => {
    expect(
      joinedMeta(RAW, { table: 'Table 7', payTable: 'Pay 1', bar: 'Main bar', rcpt: '1042' }),
    ).toBe('Table 7 · paid at Pay 1 · Main bar · receipt 1042')
  })

  it('leaves out what is not there yet, with its words', () => {
    expect(joinedMeta(RAW, { table: 'Table 7', payTable: 'Pay 1', bar: null, rcpt: null })).toBe(
      'Table 7 · paid at Pay 1',
    )
    expect(joinedMeta(RAW, { table: 'Table 7', payTable: null, bar: '', rcpt: '1042' })).toBe(
      'Table 7 · receipt 1042',
    )
  })
})

describe('a payment in the CSV', () => {
  const say = (key: string, values?: Record<string, string | number>) =>
    `${key}${values === undefined ? '' : JSON.stringify(values)}`
  const row: PaymentRowView = {
    id: 'py_0123456789ABCDEF',
    table: '7',
    numbered: true,
    bar: null,
    payTable: 'Pay 1',
    state: 'released',
    reason: 'busy',
    amountMinor: 3800,
    tipMinor: 200,
    receiptNumber: null,
    currency: 'EUR',
    time: '01:30',
  }

  it('carries our id as its reference, its state and reason words and its amounts', () => {
    expect(paymentCsvRow(row, say, 'Mistral')).toMatchObject({
      section: 'nt_pay',
      time: '01:30',
      reference: 'py_0123456789ABCDEF',
      state: 'ps_released',
      reason: 'pr_busy{"source":"Mistral"}',
      amountMinor: 3800,
      tipMinor: 200,
      detail: '',
    })
  })

  it('says who cancelled only where that is known (#1290)', () => {
    const reason = (cancelledBy?: 'guest' | 'staff') =>
      paymentCsvRow(
        { ...row, reason: 'cancelled', ...(cancelledBy === undefined ? {} : { cancelledBy }) },
        say,
        'Mistral',
      ).reason
    expect(reason('guest')).toBe('pr_cancelled{"source":"Mistral"}')
    expect(reason('staff')).toBe('pr_cancelled_venue')
    expect(reason()).toBe('')
  })

  it('gives no reason that would be untrue of a card that was charged, or may have been (#1290)', () => {
    const drawn = (state: string, reason: string) =>
      paymentCsvRow({ ...row, state, reason }, say, 'Mistral').reason
    for (const [reason, key] of [
      ['expired', 'pr_expired'],
      ['hold_refused', 'pr_hold_refused'],
      ['capture_refused', 'pw_capture_refused'],
    ] as const) {
      expect(drawn('released', reason)).toBe(`${key}{"source":"Mistral"}`)
      for (const state of ['captured', 'outcome_unknown']) expect(drawn(state, reason)).toBe('')
    }
    expect(drawn('captured', 'paying_paused')).toBe('pr_paying_paused{"source":"Mistral"}')
  })

  it('has no tip column for a role that never sees tips', () => {
    expect(paymentCsvRow({ ...row, tipMinor: null }, say, 'Mistral')).not.toHaveProperty('tipMinor')
  })
})

describe('refunds and disputes in the CSV (#222)', () => {
  const say = (key: string, values?: Record<string, string | number>) =>
    `${key}${values === undefined ? '' : JSON.stringify(values)}`
  const amount = (minor: number, currency: string) => `${currency} ${minor}`
  const money: MoneySectionsView = {
    alerts: [],
    refunds: [
      {
        refundId: 'rf_1',
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        table: '7',
        numbered: true,
        amountMinor: 500,
        currency: 'EUR',
        receiptNumber: 'R-000123',
        serviceDate: '2026-10-28',
        earlier: false,
        failed: false,
        storno: { by: { who: { kind: 'person', name: 'Ivan' }, telegram: false }, time: '12:30' },
        seen: null,
      },
      {
        refundId: 'rf_2',
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        table: '7',
        numbered: true,
        amountMinor: 300,
        currency: 'EUR',
        receiptNumber: null,
        serviceDate: '2026-10-27',
        earlier: true,
        failed: false,
        storno: null,
        seen: null,
      },
    ],
    disputes: [
      {
        paymentId: 'py_9',
        paymentNumber: 'KQ7MD',
        table: '3',
        numbered: true,
        amountMinor: 4600,
        currency: 'EUR',
        state: 'open',
        serviceDate: '2026-10-25',
        due: { date: '2026-11-04', time: '11:00' },
      },
    ],
    openDisputes: 1,
  }

  it('has a row per refund and per dispute, "refund" and "dispute" in the what column, our ids only', () => {
    const rows = moneyCsvRows(money, { say, provider: 'Stripe', amount })
    expect(rows.map((row) => [row.section, row.what, row.reference])).toEqual([
      ['nt_refunds', 'refund', 'py_1'],
      ['nt_refunds', 'refund', 'py_1'],
      ['nt_disputes', 'dispute', 'py_9'],
    ])
    expect(rows[0]).toMatchObject({ state: 'st_ok', amountMinor: 500, detail: 'R-000123' })
    expect(rows[1]).toMatchObject({ state: 'nt_fix_storno', amountMinor: 300, detail: '' })
    expect(rows[2]).toMatchObject({
      state: 'py_disputed',
      amountMinor: 4600,
      reason: 'd_due{"provider":"Stripe","date":"2026-11-04 11:00"}',
    })
  })
  it('carries a refund Restro sent for a line marked Not served: its amount, who asked and that it is being sent (148)', () => {
    const sent: MoneySectionsView = {
      ...money,
      refunds: [
        {
          refundId: 'rf_5',
          paymentId: 'py_4',
          paymentNumber: 'QW3ER',
          table: '7',
          numbered: true,
          amountMinor: 1200,
          currency: 'EUR',
          receiptNumber: 'R-000125',
          serviceDate: '2026-11-18',
          earlier: false,
          failed: false,
          storno: null,
          seen: null,
          requestedBy: { who: { kind: 'person', name: 'Ivan' }, telegram: false },
          sending: true,
        },
      ],
    }
    expect(moneyCsvRows(sent, { say, provider: 'Stripe', amount })[0]).toMatchObject({
      section: 'nt_refunds',
      what: 'refund',
      reference: 'py_4',
      state: 'py_refund_sending',
      reason: expect.stringMatching(/^py_not_served: .*Ivan/),
      amountMinor: 1200,
      detail: 'R-000125',
    })
  })
  it('says nothing of a storno for a refund no receipt covers (#1290)', () => {
    const [, open] = money.refunds
    if (open === undefined) throw new Error('no refund')
    const none = { ...money, refunds: [{ ...open, noReceipt: true }] } as MoneySectionsView
    expect(moneyCsvRows(none, { say, provider: 'Stripe', amount })[0]).toMatchObject({
      what: 'refund',
      state: '',
      amountMinor: 300,
    })
  })
  it('says a refund waits while the provider refuses Restro’s access (#1290)', () => {
    const [refund] = money.refunds
    if (refund === undefined) throw new Error('no refund')
    const waits: MoneySectionsView = {
      ...money,
      refunds: [
        {
          ...refund,
          failed: false,
          storno: null,
          sending: true,
          waitsForAccess: true,
        } as typeof refund,
      ],
    }
    expect(moneyCsvRows(waits, { say, provider: 'Stripe', amount })[0]).toMatchObject({
      state: say('py_refund_waiting', { provider: 'Stripe' }),
    })
  })
  it('says a refund isn’t made yet while its provider holds it, and names that provider (#1398)', () => {
    const [refund] = money.refunds
    if (refund === undefined) throw new Error('no refund')
    const held = { ...refund, storno: null, held: true, provider: 'Revolut' }
    const view: MoneySectionsView = { ...money, refunds: [held] }
    expect(moneyCsvRows(view, { say, provider: 'Stripe', amount })[0]).toMatchObject({
      state: say('py_refund_held', { provider: 'Revolut' }),
      amountMinor: 500,
    })
  })
  // Rows A3, A4, A6, B3 and the short form of the final words (#1290, D214).
  describe('a refund whose result nobody knows, and one whose receipt nobody knows (#1290)', () => {
    const by = { who: { kind: 'person' as const, name: 'Mira' }, telegram: false }
    const at = { by, time: '13:05' }
    const stateOf = (over: Partial<MoneySectionsView['refunds'][number]>) => {
      const [, open] = money.refunds
      if (open === undefined) throw new Error('no refund')
      const view = { ...money, refunds: [{ ...open, ...over }] }
      return moneyCsvRows(view, { say, provider: 'Stripe', amount })[0]
    }

    it('says "not known if refunded", never failed, never being sent, and asks for no storno', () => {
      expect(stateOf({ unknown: true, sending: true })).toMatchObject({
        state: 'ru_short',
        amountMinor: 300,
      })
    })
    it('says who recorded that it was refunded, and still asks for the storno', () => {
      const row = stateOf({ answer: { value: 'refunded', ...at } })
      expect(row?.state).toMatch(
        /^ru_said_yes\{"amt":"EUR 300","who":".*Mira.*","time":"13:05"\} · nt_fix_storno$/,
      )
    })
    it('says who recorded that it was not', () => {
      const row = stateOf({ failed: true, answer: { value: 'not_refunded', ...at } })
      expect(row?.state).toMatch(/^ru_said_no\{"who":".*Mira.*","time":"13:05"\}$/)
    })
    it('asks for a storno only if a receipt was printed, until a person says none was', () => {
      expect(stateOf({ receiptUnknown: true })?.state).toBe('nt_fix_storno_if')
      expect(stateOf({ receiptUnknown: true, noReceiptSaid: at })?.state).toMatch(
        /^nr_said\{"who":".*Mira.*","time":"13:05"\}$/,
      )
      // The receipt turned up: what was said no longer hides the storno.
      expect(stateOf({ receiptUnknown: false, noReceiptSaid: at })?.state).toBe('nt_fix_storno')
    })
  })
  it('says a failed refund was seen, and who, in the state and the who column (#234)', () => {
    const seen: MoneySectionsView = {
      ...money,
      refunds: [
        {
          refundId: 'rf_3',
          paymentId: 'py_2',
          paymentNumber: 'XY9ZW',
          table: '4',
          numbered: true,
          amountMinor: 700,
          currency: 'EUR',
          receiptNumber: 'R-000124',
          serviceDate: '2026-10-28',
          earlier: false,
          failed: true,
          storno: { by: { who: { kind: 'person', name: 'Ivan' }, telegram: false }, time: '12:30' },
          seen: { by: { who: { kind: 'person', name: 'Mira' }, telegram: false }, time: '13:05' },
        },
      ],
    }
    expect(moneyCsvRows(seen, { say, provider: 'Stripe', amount })[0]).toMatchObject({
      state: expect.stringMatching(
        /^py_refund_failed\{"provider":"Stripe"\} · lg_pay_refund_seen · .+, 13:05$/,
      ),
      // The time and who columns stay the storno's, as for every refund.
      time: '12:30',
      who: expect.stringContaining('Ivan'),
      amountMinor: 700,
    })
  })
})
