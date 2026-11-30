// The provider's own deadline, and the reason a release is written with (ticket #523; D163, rows
// 1.18 and 1.22). Pure, so it is proved over every clock rather than one: an authorisation expires,
// and Restro must read it back **before** it does, never after.
//
// Two things this file holds down:
//
// 1. **The reconciliation is always early.** A hold with a deadline is due to be read back a whole
//    `SONG_RECONCILE_BEFORE_MS` before it, the moment it becomes due is strictly before the
//    deadline, and once due it stays due. A hold the provider named no deadline for is never due by
//    the clock - Restro invents no deadline it was not told (rule: never invent provider behaviour),
//    and the night's sweep is what ends those.
// 2. **A release is never a refund** (row 1.18), down to the vocabulary: not one reason code in the
//    money vocabulary says refund, and the hold's own endings are kept apart from the eight reasons
//    the DJ's screen and the guest's message read.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  SONG_RECONCILE_BEFORE_MS,
  songHoldReconcileAt,
  songHoldReconcileDue,
  songReleaseReason,
} from './money'
import { SONG_HOLD_REASONS, SONG_MONEY_REASONS, SONG_REASONS } from './rows'

/** Any instant a provider might name as a deadline, from an hour away to a fortnight. */
const deadlines = fc
  .integer({ min: 1, max: 14 * 24 * 60 })
  .map((minutes) => new Date(Date.UTC(2026, 10, 30, 23, 0, 0) + minutes * 60_000))

describe("a song hold's reconciliation (the provider's deadline)", () => {
  it('is due a whole hour before the deadline, and that moment is before it', () => {
    fc.assert(
      fc.property(deadlines, (captureBefore) => {
        const at = songHoldReconcileAt({ captureBefore })
        expect(at).not.toBeNull()
        expect((at as Date).getTime()).toBe(captureBefore.getTime() - SONG_RECONCILE_BEFORE_MS)
        // The point of the whole exercise: the read-back happens while the hold still stands.
        expect((at as Date).getTime()).toBeLessThan(captureBefore.getTime())
        expect(songHoldReconcileDue({ captureBefore }, at as Date)).toBe(true)
        return true
      }),
      { numRuns: 500 },
    )
  })

  it('is not due earlier, is due once the moment comes, and stays due', () => {
    fc.assert(
      fc.property(deadlines, fc.integer({ min: 1, max: 60 * 60_000 }), (captureBefore, offset) => {
        const at = songHoldReconcileAt({ captureBefore }) as Date
        expect(songHoldReconcileDue({ captureBefore }, new Date(at.getTime() - offset))).toBe(false)
        expect(songHoldReconcileDue({ captureBefore }, new Date(at.getTime() + offset))).toBe(true)
        // Past the deadline it is still due: a hold the provider has dropped must be read, not left.
        expect(
          songHoldReconcileDue({ captureBefore }, new Date(captureBefore.getTime() + offset)),
        ).toBe(true)
        return true
      }),
      { numRuns: 500 },
    )
  })

  it('never invents a deadline the provider did not name', () => {
    expect(songHoldReconcileAt({ captureBefore: null })).toBeNull()
    fc.assert(
      fc.property(deadlines, (now) => {
        expect(songHoldReconcileDue({ captureBefore: null }, now)).toBe(false)
        return true
      }),
      { numRuns: 100 },
    )
  })
})

describe("the reason a song hold's release is written with", () => {
  const open = { reason: null }
  const standing = { withdrawnAt: null }
  const withdrawn = { withdrawnAt: new Date('2026-11-30T23:00:00.000Z') }

  it("takes the hold's own ending first: it knows something the request does not", () => {
    expect(
      songReleaseReason(
        { reason: 'hold_unknown' },
        { reason: 'night_ended' },
        withdrawn,
        'night_ended',
      ),
    ).toBe('hold_unknown')
  })

  it("then the guest's own withdrawal, then the request's reason, then the fallback", () => {
    expect(songReleaseReason(open, { reason: 'night_ended' }, withdrawn, 'hold_expired')).toBe(
      'guest_withdrew',
    )
    expect(songReleaseReason(open, { reason: 'not_played_in_time' }, standing, 'night_ended')).toBe(
      'not_played_in_time',
    )
    expect(songReleaseReason(open, { reason: null }, standing, 'night_ended')).toBe('night_ended')
  })

  it('ignores a code it does not know rather than writing it down', () => {
    expect(
      songReleaseReason(
        { reason: 'made_up' },
        { reason: 'also_made_up' },
        standing,
        'hold_expired',
      ),
    ).toBe('hold_expired')
    fc.assert(
      fc.property(fc.string(), (code) => {
        const written = songReleaseReason(
          { reason: code },
          { reason: null },
          standing,
          'night_ended',
        )
        expect(SONG_MONEY_REASONS).toContain(written)
        return true
      }),
      { numRuns: 300 },
    )
  })
})

describe('the money vocabulary of a song request', () => {
  it('says refund nowhere: a release is a release (row 1.18)', () => {
    for (const reason of SONG_MONEY_REASONS) {
      expect(reason, reason).not.toMatch(/refund/i)
    }
  })

  it("keeps the hold's own endings apart from the reasons a song did not play", () => {
    const played = new Set<string>(SONG_REASONS)
    for (const reason of SONG_HOLD_REASONS) expect(played.has(reason), reason).toBe(false)
    expect(SONG_MONEY_REASONS).toHaveLength(SONG_REASONS.length + SONG_HOLD_REASONS.length)
  })
})
