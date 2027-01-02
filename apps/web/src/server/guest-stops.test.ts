import { GUEST_STOPS_HEADER, GUEST_STOPS_KNOWN } from '@restro/shell'
import { describe, expect, it } from 'vitest'

import { prepaymentFor, readableBy } from './guest-stops'

/** A phone's answer with everything a page may be too old to read. */
const ANSWER = {
  id: 'py_1',
  state: 'released',
  stopped: 'uncharged',
  refundedInFull: true,
  paidTwice: true,
  priceChanged: {
    changes: [{ itemId: 'nd_1', optionIds: [], oldMinor: 1000, newMinor: 1200 }],
    card: 'opened',
  },
} as const

const from = (version: string | null) =>
  new Request('https://restro.test/api/guest/payment', {
    headers: version === null ? {} : { [GUEST_STOPS_HEADER]: version },
  })

const keysFor = (version: string | null) => Object.keys(readableBy(from(version), ANSWER))

describe('what a page too old to read a fact is answered', () => {
  const base = ['id', 'state']
  it.each([
    [null, base],
    ['1', [...base, 'stopped']],
    ['2', [...base, 'stopped', 'refundedInFull']],
    ['3', [...base, 'stopped', 'refundedInFull', 'paidTwice']],
    ['4', [...base, 'stopped', 'refundedInFull', 'paidTwice', 'priceChanged']],
    [GUEST_STOPS_KNOWN, [...base, 'stopped', 'refundedInFull', 'paidTwice', 'priceChanged']],
  ])('a page that sends %s', (version, keys) => {
    expect(keysFor(version)).toEqual(keys)
  })

  // A page that doesn't know "charged" would read no state at all and go on asking for the card.
  it.each([
    [null, 'checking'],
    ['4', 'checking'],
    [GUEST_STOPS_KNOWN, 'charged'],
  ])(
    'a booking page that sends %s, once the card was charged after all (#1290)',
    (version, state) => {
      const charged = { state: 'charged', terms: null, form: null } as const
      expect(prepaymentFor(from(version), charged)).toEqual({ ...charged, state })
    },
  )

  it('a booking page of any age reads every other state as it is', () => {
    const taken = { state: 'taken', terms: null, form: null } as const
    expect(prepaymentFor(from(null), taken)).toEqual(taken)
  })
})
