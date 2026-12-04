// Whether Settings › Paying asks the owner for the venue's public details at the provider (#883,
// D189 point 5a). The question is the server's, like every other item's on that screen, so this
// reads the one pure helper and needs no pool.
//
// It is a note and no part of readiness, so "card payments are on" has no say in it. What does have
// a say is whether there is an account at all: with no row `tickCheck` refuses the tick
// (`account_missing`), and in the two states where the row outlives the connection the reset at the
// next connect would wipe the owner's tick without telling him.
import { describe, expect, it } from 'vitest'

import { needsPublicDetails } from './paying-view'

const asked = (over: Partial<Parameters<typeof needsPublicDetails>[0]> = {}) =>
  needsPublicDetails({
    songRequests: true,
    publicDetailsTicked: false,
    state: 'connected',
    ...over,
  })

describe("asking for the venue's public details at the provider", () => {
  it('asks a connected venue that takes song requests', () => {
    expect(asked()).toBe(true)
  })

  it('asks while the owner is still in the provider’s own forms', () => {
    expect(asked({ state: 'connecting' })).toBe(true)
  })

  it('asks nothing of a venue that does not take song requests', () => {
    expect(asked({ songRequests: false })).toBe(false)
  })

  it('stops asking once the owner has said so', () => {
    expect(asked({ publicDetailsTicked: true })).toBe(false)
  })

  it('asks nothing where there is no account to complete', () => {
    expect(asked({ state: null })).toBe(false)
    expect(asked({ state: 'disconnected' })).toBe(false)
    expect(asked({ state: 'lost_access' })).toBe(false)
  })
})
