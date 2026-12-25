import { describe, expect, it } from 'vitest'
import { cardRefundFailed, REFUND_CARD_TRIES, shareRefundsEnded } from './share-refund-state'

const card = (
  id: string,
  capturedMinor: number | null = 4_000,
  state = 'captured',
  refundedMinor = 0,
) => ({ id, state, capturedMinor, refundedMinor })
const sent = (holdId: string) => ({ holdId, failedAt: null, providerRefundRef: 're_1' })
const waiting = (holdId: string) => ({ holdId, failedAt: null, providerRefundRef: null })
const failed = (holdId: string) => ({ holdId, failedAt: new Date(), providerRefundRef: null })

describe('whether a share’s whole-card refunds have ended (D202, #1068)', () => {
  it('ends where no card was captured', () => {
    expect(shareRefundsEnded([card('h1', null, 'released'), card('h2', 0)], [])).toBe(true)
  })

  it('waits while a captured card’s refund is not yet sent', () => {
    expect(shareRefundsEnded([card('h1')], [])).toBe(false)
    expect(shareRefundsEnded([card('h1')], [waiting('h1')])).toBe(false)
  })

  it('ends once every captured card’s refund was sent', () => {
    expect(shareRefundsEnded([card('h1'), card('h2')], [sent('h1')])).toBe(false)
    expect(shareRefundsEnded([card('h1'), card('h2')], [sent('h1'), sent('h2')])).toBe(true)
  })

  it('waits on a failed try while tries are left, and ends once they ran out', () => {
    const tries = Array.from({ length: REFUND_CARD_TRIES }, () => failed('h1'))
    expect(shareRefundsEnded([card('h1')], tries.slice(0, -1))).toBe(false)
    expect(shareRefundsEnded([card('h1')], [...tries.slice(0, -1), waiting('h1')])).toBe(false)
    expect(shareRefundsEnded([card('h1')], tries)).toBe(true)
  })

  it('ends after a failed try where the venue gave everything back itself (#1290)', () => {
    const back = card('h1', 4_000, 'captured', 4_000)
    expect(shareRefundsEnded([back], [failed('h1')])).toBe(true)
    expect(shareRefundsEnded([back], [failed('h1'), waiting('h1')])).toBe(false)
    expect(shareRefundsEnded([card('h1', 4_000, 'captured', 3_999)], [failed('h1')])).toBe(false)
  })

  it('reads each card’s tries on their own', () => {
    const ranOut = Array.from({ length: REFUND_CARD_TRIES }, () => failed('h1'))
    expect(shareRefundsEnded([card('h1'), card('h2')], [...ranOut, failed('h2')])).toBe(false)
    expect(shareRefundsEnded([card('h1'), card('h2')], [...ranOut, sent('h2')])).toBe(true)
  })
})

describe('whether a card stays charged because its refund did not go through (#1290)', () => {
  const ranOut = Array.from({ length: REFUND_CARD_TRIES }, () => failed('h1'))

  it('is so once every try of that card failed', () => {
    expect(cardRefundFailed(card('h1'), ranOut)).toBe(true)
  })

  it('is not so while a try is left, waits, or was sent', () => {
    expect(cardRefundFailed(card('h1'), [])).toBe(false)
    expect(cardRefundFailed(card('h1'), ranOut.slice(0, -1))).toBe(false)
    expect(cardRefundFailed(card('h1'), [...ranOut, waiting('h1')])).toBe(false)
    expect(cardRefundFailed(card('h1'), [...ranOut, sent('h1')])).toBe(false)
  })

  it('is not so of another card, or of one that was not charged', () => {
    expect(cardRefundFailed(card('h2'), ranOut)).toBe(false)
    expect(cardRefundFailed(card('h1', null, 'released'), ranOut)).toBe(false)
    expect(cardRefundFailed(card('h1', 0), ranOut)).toBe(false)
  })

  it('ends once the venue gave the whole charge back itself, and not for a part of it', () => {
    expect(cardRefundFailed(card('h1', 4_000, 'captured', 3_999), ranOut)).toBe(true)
    expect(cardRefundFailed(card('h1', 4_000, 'captured', 4_000), ranOut)).toBe(false)
  })
})
