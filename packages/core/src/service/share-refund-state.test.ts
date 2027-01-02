import { describe, expect, it } from 'vitest'
import {
  cardRefundFailed,
  cardRefundNotKnown,
  REFUND_CARD_TRIES,
  shareRefundsEnded,
} from './share-refund-state'

const card = (
  id: string,
  capturedMinor: number | null = 4_000,
  state = 'captured',
  refundedMinor = 0,
) => ({ id, state, capturedMinor, refundedMinor })
/** A refund's row that says nothing beyond what each case below adds. */
const blank = {
  failedAt: null,
  providerRefundRef: null,
  pendingAt: null,
  confirmedAt: null,
  unknownAt: null,
  answer: null,
}
const sent = (holdId: string) => ({ ...blank, holdId, providerRefundRef: 're_1' })
const waiting = (holdId: string) => ({ ...blank, holdId })
const failed = (holdId: string) => ({ ...blank, holdId, failedAt: new Date() })
/** Nobody knows whether it went through, or what a person recorded since (#1290). */
const unknown = (holdId: string, answer: 'refunded' | 'not_refunded' | null = null) => ({
  ...blank,
  holdId,
  unknownAt: new Date(),
  answer,
  failedAt: answer === 'not_refunded' ? new Date() : null,
})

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

describe('a card’s refund nobody knows the end of (#1290)', () => {
  it('has ended, whatever a person records: Restro sends that card nothing more', () => {
    for (const answer of [null, 'refunded', 'not_refunded'] as const) {
      expect(shareRefundsEnded([card('h1')], [unknown('h1', answer)])).toBe(true)
      expect(shareRefundsEnded([card('h1')], [failed('h1'), unknown('h1', answer)])).toBe(true)
    }
    expect(shareRefundsEnded([card('h1'), card('h2')], [unknown('h1')])).toBe(false)
  })

  it('is told to the guest as not known, and never as failed, until a person says so', () => {
    const told = (answer: 'refunded' | 'not_refunded' | null) => [
      cardRefundNotKnown(card('h1'), [unknown('h1', answer)]),
      cardRefundFailed(card('h1'), [unknown('h1', answer)]),
    ]
    expect(told(null)).toEqual([true, false])
    expect(told('refunded')).toEqual([false, false])
    expect(told('not_refunded')).toEqual([false, true])
  })

  it('is told too where the provider had the refund, whose amount the card still counts (#1412)', () => {
    const had = {
      ...unknown('h1'),
      providerRefundRef: 're_1',
      pendingAt: new Date('2026-12-01T20:00:00Z'),
      unknownAt: new Date('2026-12-02T20:00:00Z'),
    }
    const counted = card('h1', 4_000, 'captured', 4_000)
    expect(cardRefundNotKnown(counted, [had])).toBe(true)
    expect(cardRefundNotKnown(counted, [{ ...had, answer: 'refunded' }])).toBe(false)
  })

  it('is over once the provider named it, or the venue gave the whole charge back', () => {
    const named = { ...unknown('h1'), providerRefundRef: 're_1' }
    expect(cardRefundNotKnown(card('h1'), [named])).toBe(false)
    expect(cardRefundNotKnown(card('h1', 4_000, 'captured', 4_000), [unknown('h1')])).toBe(false)
    expect(cardRefundNotKnown(card('h2'), [unknown('h1')])).toBe(false)
  })
})
