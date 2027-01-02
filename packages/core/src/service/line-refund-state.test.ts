// Where one line's refund stands from its rows (#546): one card as before; a group payment's line
// "refunded" only once every card is confirmed (D72), "being sent" while any card is on its way.
import { describe, expect, it } from 'vitest'

import { type LineRefundRow, lineRefundStanding } from './line-refund-state'

const at = new Date('2026-11-28T22:00:00Z')
const row = (over: Partial<LineRefundRow>): LineRefundRow => ({
  refundId: 'rf_1',
  holdId: null,
  amountMinor: 1_200,
  failedAt: null,
  pendingAt: null,
  confirmedAt: null,
  unknownAt: null,
  answer: null,
  actor: 'user:waiter',
  ...over,
})

describe('lineRefundStanding', () => {
  it('reads nothing for a line with no refund', () => {
    expect(lineRefundStanding([])).toBeNull()
  })

  it('reads one card as before: sending, refunded, failed', () => {
    expect(lineRefundStanding([row({})])).toMatchObject({ state: 'sending', amountMinor: 1_200 })
    expect(lineRefundStanding([row({ confirmedAt: at })])?.state).toBe('refunded')
    expect(lineRefundStanding([row({ failedAt: at })])).toMatchObject({
      state: 'failed',
      amountMinor: 1_200,
    })
    // A refund tapped again after one that did not go through: the new one stands.
    const again = lineRefundStanding([row({ failedAt: at }), row({ refundId: 'rf_2' })])
    expect(again).toMatchObject({ state: 'sending', first: { refundId: 'rf_2' } })
  })

  it('reads a group payment’s line refunded only once every card is confirmed', () => {
    const cards = [
      row({ refundId: 'rf_a', holdId: 'ph_a', amountMinor: 480 }),
      row({ refundId: 'rf_b', holdId: 'ph_b', amountMinor: 360 }),
      row({ refundId: 'rf_c', holdId: 'ph_c', amountMinor: 360 }),
    ]
    expect(lineRefundStanding(cards)).toMatchObject({
      state: 'sending',
      amountMinor: 1_200,
      first: { refundId: 'rf_a' },
    })
    const two = cards.map((card, index) => (index < 2 ? { ...card, confirmedAt: at } : card))
    expect(lineRefundStanding(two)?.state).toBe('sending')
    const all = cards.map((card) => ({ ...card, confirmedAt: at }))
    expect(lineRefundStanding(all)?.state).toBe('refunded')
  })

  it('keeps a line "being sent" while one card is retried, and counts what still goes back', () => {
    const rows = [
      row({ refundId: 'rf_a', holdId: 'ph_a', amountMinor: 600, confirmedAt: at }),
      row({ refundId: 'rf_b', holdId: 'ph_b', amountMinor: 600, failedAt: at }),
      row({ refundId: 'rf_b2', holdId: 'ph_b', amountMinor: 600, actor: 'system' }),
    ]
    expect(lineRefundStanding(rows)).toMatchObject({
      state: 'sending',
      amountMinor: 1_200,
      refundedMinor: 600,
    })
    // That card's tries ran out while the other card got its part back: the line is final, "did
    // not go through" for the €6 of that card, beside the €6 that went back. This replaces the
    // pinned "being sent" for good (#987 item 2).
    const out = [...rows.slice(0, 2), { ...(rows[2] as LineRefundRow), failedAt: at }]
    expect(lineRefundStanding(out)).toMatchObject({
      state: 'failed',
      amountMinor: 600,
      refundedMinor: 600,
    })
    // While the other card is still on its way, the line still reads "being sent".
    const onItsWay = out.map((card, index) => (index === 0 ? { ...card, confirmedAt: null } : card))
    expect(lineRefundStanding(onItsWay)).toMatchObject({
      state: 'sending',
      amountMinor: 600,
      refundedMinor: 0,
    })
    // Every card's did not go through: failed, for the whole line.
    const none = out.map((card) => ({ ...card, confirmedAt: null, failedAt: at }))
    expect(lineRefundStanding(none)).toMatchObject({
      state: 'failed',
      amountMinor: 1_200,
      refundedMinor: 0,
    })
    // Sent again by staff: the new row of that card stands, and the line is on its way again.
    const again = [...out, row({ refundId: 'rf_b3', holdId: 'ph_b', amountMinor: 600 })]
    expect(lineRefundStanding(again)).toMatchObject({ state: 'sending', amountMinor: 1_200 })
    const back = again.map((card) =>
      card.refundId === 'rf_b3' ? { ...card, confirmedAt: at } : card,
    )
    expect(lineRefundStanding(back)).toMatchObject({
      state: 'refunded',
      amountMinor: 1_200,
      refundedMinor: 1_200,
    })
  })

  it('reads a refund nobody knows the end of, and what a person recorded about it (#1290)', () => {
    const lost = row({ unknownAt: at })
    expect(lineRefundStanding([lost])).toMatchObject({
      state: 'unknown',
      amountMinor: 1_200,
      refundedMinor: 0,
    })
    expect(lineRefundStanding([{ ...lost, answer: 'refunded' }])).toMatchObject({
      state: 'refunded',
      refundedMinor: 1_200,
    })
    expect(lineRefundStanding([{ ...lost, answer: 'not_refunded', failedAt: at }])).toMatchObject({
      state: 'failed',
      amountMinor: 1_200,
      refundedMinor: 0,
    })
    // The provider's word comes over it.
    expect(lineRefundStanding([{ ...lost, confirmedAt: at }])?.state).toBe('refunded')
  })

  it('reads a group payment’s line "not known" for the one card, once no other is on its way (#1290)', () => {
    const lost = row({ refundId: 'rf_a', holdId: 'ph_a', amountMinor: 480, unknownAt: at })
    const other = row({ refundId: 'rf_b', holdId: 'ph_b', amountMinor: 720 })
    expect(lineRefundStanding([lost, other])?.state).toBe('sending')
    expect(lineRefundStanding([lost, { ...other, confirmedAt: at }])).toMatchObject({
      state: 'unknown',
      amountMinor: 480,
      refundedMinor: 720,
    })
    // Never "failed" beside it: that would offer to send the whole line again.
    expect(lineRefundStanding([lost, { ...other, failedAt: at }])).toMatchObject({
      state: 'unknown',
      amountMinor: 480,
    })
  })

  it('reads a line of a bill that used the prepayment refunded only once the card and the booking are', () => {
    // Ivan's €30 bottle: €10 to his card on the bill, €20 to the booking's prepayment (D181).
    const parts = [
      row({ refundId: 'rf_card', paymentId: 'py_bill', amountMinor: 1_000 }),
      row({ refundId: 'rf_booking', paymentId: 'py_prepay', amountMinor: 2_000 }),
    ]
    expect(lineRefundStanding(parts)).toMatchObject({
      state: 'sending',
      amountMinor: 3_000,
      first: { refundId: 'rf_card' },
    })
    const card = [{ ...(parts[0] as LineRefundRow), confirmedAt: at }, parts[1] as LineRefundRow]
    expect(lineRefundStanding(card)?.state).toBe('sending')
    expect(lineRefundStanding(parts.map((part) => ({ ...part, confirmedAt: at })))?.state).toBe(
      'refunded',
    )
    // The booking's part retried: its new row stands over the failed one, the line still €30.
    const retried = [
      { ...(parts[0] as LineRefundRow), confirmedAt: at },
      { ...(parts[1] as LineRefundRow), failedAt: at },
      row({ refundId: 'rf_booking2', paymentId: 'py_prepay', amountMinor: 2_000, actor: 'system' }),
    ]
    expect(lineRefundStanding(retried)).toMatchObject({ state: 'sending', amountMinor: 3_000 })
  })
})
