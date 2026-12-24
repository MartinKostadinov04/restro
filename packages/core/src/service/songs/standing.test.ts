// A song payment's standing as the page reads it (#770): a hold being let go (`cancelling`) is its
// own answer and never folds into `released`, so the next screen to read it cannot be told a hold
// is gone while the provider still has it.
import { describe, expect, it } from 'vitest'
import { guestReasonOf, standingOf } from './guest'

describe('standingOf', () => {
  it.each([
    ['awaiting_guest', true, 'form'],
    ['awaiting_guest', false, 'preparing'],
    ['held', false, 'held'],
    ['captured', false, 'taken'],
    ['cancelling', false, 'releasing'],
    ['released', false, 'released'],
    ['priced', false, 'preparing'],
    // Restro lost access (#1290): both are endings, so the page stops asking and never waits on them.
    ['not_charged', false, 'not_charged'],
    ['outcome_unknown', false, 'outcome_unknown'],
  ] as const)('%s (form %s) is %s', (state, hasForm, standing) => {
    expect(standingOf(state, hasForm)).toBe(standing)
  })
})

describe('guestReasonOf', () => {
  const row = { withdrawn: false, moneyState: 'released', moneyReason: null, requestReason: null }

  it('reads the guest’s own act first, then the money’s word, then the request’s', () => {
    expect(guestReasonOf({ ...row, withdrawn: true, moneyReason: 'same_card' })).toBe(
      'guest_withdrew',
    )
    expect(
      guestReasonOf({ ...row, moneyReason: 'capture_refused', requestReason: 'night_ended' }),
    ).toBe('capture_refused')
    expect(guestReasonOf({ ...row, requestReason: 'night_ended' })).toBe('night_ended')
    expect(guestReasonOf(row)).toBeNull()
  })

  it('reads the request’s own word first where Restro lost access to the payment (#1290)', () => {
    const lost = { ...row, moneyState: 'not_charged', moneyReason: 'why_access_was_lost' }
    // The payment can only say why the access went; how the request ended is the request's to say.
    expect(guestReasonOf({ ...lost, requestReason: 'not_played_in_time' })).toBe(
      'not_played_in_time',
    )
    expect(guestReasonOf(lost)).toBe('why_access_was_lost')
  })

  it('keeps a refused same-card tap the guest’s own (#747)', () => {
    const lost = { ...row, moneyState: 'not_charged' }
    expect(guestReasonOf({ ...lost, moneyReason: 'same_card', requestReason: 'night_ended' })).toBe(
      'same_card',
    )
    // Another guest's refused tap may have been the last money the request ended by.
    expect(guestReasonOf({ ...lost, moneyReason: 'lost', requestReason: 'same_card' })).toBe('lost')
  })
})
