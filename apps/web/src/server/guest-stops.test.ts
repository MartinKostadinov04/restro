import { GUEST_STOPS_HEADER, GUEST_STOPS_KNOWN } from '@restro/shell'
import { describe, expect, it } from 'vitest'

import { readableBy } from './guest-stops'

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

const keysFor = (version: string | null) =>
  Object.keys(
    readableBy(
      new Request('https://restro.test/api/guest/payment', {
        headers: version === null ? {} : { [GUEST_STOPS_HEADER]: version },
      }),
      ANSWER,
    ),
  )

describe('what a page too old to read a fact is answered', () => {
  const base = ['id', 'state']
  it.each([
    [null, base],
    ['1', [...base, 'stopped']],
    ['2', [...base, 'stopped', 'refundedInFull']],
    ['3', [...base, 'stopped', 'refundedInFull', 'paidTwice']],
    [GUEST_STOPS_KNOWN, [...base, 'stopped', 'refundedInFull', 'paidTwice', 'priceChanged']],
  ])('a page that sends %s', (version, keys) => {
    expect(keysFor(version)).toEqual(keys)
  })
})
