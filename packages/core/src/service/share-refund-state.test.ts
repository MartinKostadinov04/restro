import { describe, expect, it } from 'vitest'
import { REFUND_CARD_TRIES, shareRefundsEnded } from './share-refund-state'

const card = (id: string, capturedMinor: number | null = 4_000, state = 'captured') => ({
  id,
  state,
  capturedMinor,
})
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

  it('reads each card’s tries on their own', () => {
    const ranOut = Array.from({ length: REFUND_CARD_TRIES }, () => failed('h1'))
    expect(shareRefundsEnded([card('h1'), card('h2')], [...ranOut, failed('h2')])).toBe(false)
    expect(shareRefundsEnded([card('h1'), card('h2')], [...ranOut, sent('h2')])).toBe(true)
  })
})
