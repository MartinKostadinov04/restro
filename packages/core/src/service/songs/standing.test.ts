// A song payment's standing as the page reads it (#770): a hold being let go (`cancelling`) is its
// own answer and never folds into `released`, so the next screen to read it cannot be told a hold
// is gone while the provider still has it.
import { describe, expect, it } from 'vitest'
import { standingOf } from './guest'

describe('standingOf', () => {
  it.each([
    ['awaiting_guest', true, 'form'],
    ['awaiting_guest', false, 'preparing'],
    ['held', false, 'held'],
    ['captured', false, 'taken'],
    ['cancelling', false, 'releasing'],
    ['released', false, 'released'],
    ['priced', false, 'preparing'],
  ] as const)('%s (form %s) is %s', (state, hasForm, standing) => {
    expect(standingOf(state, hasForm)).toBe(standing)
  })
})
