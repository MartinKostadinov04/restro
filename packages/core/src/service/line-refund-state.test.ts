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
  confirmedAt: null,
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
    expect(lineRefundStanding(rows)).toMatchObject({ state: 'sending', amountMinor: 1_200 })
    // That card's tries ran out: the line still reads "being sent" for the card that got it back.
    const out = [...rows.slice(0, 2), { ...(rows[2] as LineRefundRow), failedAt: at }]
    expect(lineRefundStanding(out)).toMatchObject({ state: 'sending', amountMinor: 600 })
    // Every card's did not go through: failed, for the whole line.
    const none = out.map((card) => ({ ...card, confirmedAt: null, failedAt: at }))
    expect(lineRefundStanding(none)).toMatchObject({ state: 'failed', amountMinor: 1_200 })
  })
})
