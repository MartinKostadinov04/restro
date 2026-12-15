// The capture path (ticket #521's first acceptance line; D163, D203): **a hold can only be captured
// by a play-mark.** Nothing else in the feature may reach a capture - not the ninety minutes, not
// the night's sweep, not a withdrawal, not the door closing, not a settings change, and not a
// worker tick that arrives while the DJ can still undo their mark.
//
// It is proved three ways, because no one of them would hold alone:
//
// 1. **A property test** over every state a request and a `song_supports` row can be in:
//    `songPaymentStep`, the one function that says what a hold is owed, answers `capture` only for
//    a request marked played whose undo window has passed, and only while the `song_supports` row
//    stands.
// 2. **A static read of the feature's own source**: `'captured'` is written in exactly one file, by
//    exactly one function, and that function refuses unless `songPaymentStep` says `capture`. A
//    later ticket that writes a capture anywhere else fails this test rather than a review.
// 3. **The command table**: exactly one command captures, it is the worker's, and the DJ's own taps
//    reach no capture directly. Their tap marks the request; the money follows a minute later.
//
// Money is checked as integers throughout (rule 8). **A hold is taken whole or not at all**: a
// greeting is its own order with its own mark (D203), so no part of one order's hold is ever kept
// back for another's words, and there is no share to subtract.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SONG_REQUEST_STATUSES } from '@restro/db'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { SONG_COMMANDS } from './commands'
import { MARK_UNDO_MS, songPaymentStep } from './rows'

type Request = Parameters<typeof songPaymentStep>[0]
type Support = Parameters<typeof songPaymentStep>[1]

const NOW = new Date('2026-11-30T23:30:00.000Z')

/** A request as the step function reads it: its status and when it was marked. */
const requests: fc.Arbitrary<Request> = fc
  .record({
    status: fc.constantFrom(...SONG_REQUEST_STATUSES),
    markedAgoMs: fc.option(fc.integer({ min: 0, max: 10 * 60_000 }), { nil: null }),
  })
  .map(({ status, markedAgoMs }) => ({
    status,
    markedAt: markedAgoMs === null ? null : new Date(NOW.getTime() - markedAgoMs),
  }))

/** One guest's hold on one order: how much it is, and whether it still stands. */
const supports: fc.Arbitrary<Support> = fc
  .record({
    amountMinor: fc.integer({ min: 0, max: 1_000_000 }),
    withdrawn: fc.boolean(),
  })
  .map(({ amountMinor, withdrawn }) => ({
    amountMinor,
    withdrawnAt: withdrawn ? new Date('2026-11-30T23:00:00.000Z') : null,
  }))

const songsDir = fileURLToPath(new URL('.', import.meta.url))
const source = (file: string) => readFileSync(join(songsDir, file), 'utf8')

/** Every file of the feature, tests left out: the source a later ticket would add a capture to. */
const SONG_FILES = [
  'ask.ts',
  'commands.ts',
  'door.ts',
  'money.ts',
  'queue.ts',
  'rows.ts',
  'settings.ts',
] as const

describe("a song request's capture path", () => {
  it('answers `capture` only for a standing `song_supports` row on a request marked played, past the undo', () => {
    fc.assert(
      fc.property(requests, supports, (request, support) => {
        if (songPaymentStep(request, support, NOW) !== 'capture') return true
        // Everything a capture implies, asserted rather than assumed.
        expect(support.withdrawnAt).toBeNull()
        expect(request.status).toBe('played')
        expect(request.markedAt).not.toBeNull()
        const since = NOW.getTime() - (request.markedAt as Date).getTime()
        expect(since).toBeGreaterThanOrEqual(MARK_UNDO_MS)
        expect(support.amountMinor).toBeGreaterThan(0)
        return true
      }),
      { numRuns: 2000 },
    )
  })

  it('never captures a request that was not played: every other status waits or releases', () => {
    fc.assert(
      fc.property(requests, supports, (request, support) => {
        if (request.status === 'played') return true
        expect(songPaymentStep(request, support, NOW)).not.toBe('capture')
        return true
      }),
      { numRuns: 2000 },
    )
  })

  it('never captures a withdrawn `song_supports` row, whatever the request did afterwards', () => {
    fc.assert(
      fc.property(requests, supports, (request, support) => {
        if (support.withdrawnAt === null) return true
        expect(songPaymentStep(request, support, NOW)).toBe('release')
        return true
      }),
      { numRuns: 1000 },
    )
  })

  it('waits while the DJ can still undo their mark, and only then captures', () => {
    const played = { status: 'played' } as const
    const hold: Support = { amountMinor: 500, withdrawnAt: null }
    const inside = new Date(NOW.getTime() - MARK_UNDO_MS + 1)
    expect(songPaymentStep({ ...played, markedAt: inside }, hold, NOW)).toBe('wait')
    const past = new Date(NOW.getTime() - MARK_UNDO_MS)
    expect(songPaymentStep({ ...played, markedAt: past }, hold, NOW)).toBe('capture')
    // A played request with no mark time cannot be reasoned about, so nothing is taken.
    expect(songPaymentStep({ ...played, markedAt: null }, hold, NOW)).toBe('wait')
  })

  it('releases rather than captures a hold with nothing in it to take', () => {
    const played = { status: 'played' as const, markedAt: new Date(NOW.getTime() - MARK_UNDO_MS) }
    // A request the venue gave away holds no money: there is nothing to ask the provider for, so
    // the payment is let go instead of captured for nothing.
    expect(songPaymentStep(played, { amountMinor: 0, withdrawnAt: null }, NOW)).toBe('release')
  })

  it('takes a hold whole or not at all: a capture is never a part of one (rule 8, integers)', () => {
    const played = { status: 'played' as const, markedAt: new Date(NOW.getTime() - MARK_UNDO_MS) }
    fc.assert(
      fc.property(supports, (support) => {
        // **A greeting is its own order** (D203), so nothing of this hold belongs to another
        // order's words and there is no share for the step to keep back. The mark on the order the
        // hold is on decides the whole of it: taken, or let go.
        const expected =
          support.withdrawnAt === null && support.amountMinor > 0 ? 'capture' : 'release'
        expect(songPaymentStep(played, support, NOW)).toBe(expected)
        expect(Number.isInteger(support.amountMinor)).toBe(true)
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // The money path D203 names as the one most likely to go wrong, as the pure function sees it: a
  // greeting and the song it was ordered with are two orders, each with its own mark and its own
  // hold, and neither mark says anything about the other's money.
  it('answers each order alone: a song’s mark reaches no greeting’s hold, and the reverse', () => {
    const pastUndo = new Date(NOW.getTime() - MARK_UNDO_MS)
    const songHold: Support = { amountMinor: 500, withdrawnAt: null }
    const greetingHold: Support = { amountMinor: 400, withdrawnAt: null }
    // The song marked played and the greeting still waiting for its own tap: one taken, one held.
    const songPlayed = { status: 'played' as const, markedAt: pastUndo }
    const greetingWaiting = { status: 'waiting' as const, markedAt: null }
    expect(songPaymentStep(songPlayed, songHold, NOW)).toBe('capture')
    expect(songPaymentStep(greetingWaiting, greetingHold, NOW)).toBe('wait')
    // And the other way: the greeting read out while the DJ has not played the song yet.
    const greetingPlayed = { status: 'played' as const, markedAt: pastUndo }
    const songWaiting = { status: 'waiting' as const, markedAt: null }
    expect(songPaymentStep(greetingPlayed, greetingHold, NOW)).toBe('capture')
    expect(songPaymentStep(songWaiting, songHold, NOW)).toBe('wait')
    // A greeting the DJ will not read is released, and the song it named is untouched by that.
    const greetingRefused = { status: 'not_played' as const, markedAt: pastUndo }
    expect(songPaymentStep(greetingRefused, greetingHold, NOW)).toBe('release')
    expect(songPaymentStep(songWaiting, songHold, NOW)).toBe('wait')
  })

  it("writes 'captured' in one file only, and that write asks the step function first", () => {
    const writers = SONG_FILES.filter((file) => /'captured'/.test(source(file)))
    expect(writers).toEqual(['money.ts'])
    const money = source('money.ts')
    // The capture's own guard, as the code reads it: no other path may set the state.
    expect(money).toContain('songPaymentStep(')
    expect(money).toContain("!== 'capture'")
    expect(money).toContain("refuse('capture_not_due')")
    // One write settles a payment as captured, and it is in that one guarded function.
    const settled = /settleSongPayment\(\s*stx,\s*[\w.]+,\s*'captured'/g
    expect(money.match(settled) ?? []).toHaveLength(1)
    for (const file of SONG_FILES) {
      if (file === 'money.ts') continue
      expect(source(file).match(settled) ?? [], file).toEqual([])
      // However the value is spelled (a constant, an index into one), a raw write of a payment is
      // `money.ts`'s alone: this backs up the literal check above, and is stronger than it (#747).
      expect(source(file), file).not.toContain('update(payments)')
    }
  })

  it('has one command that captures, the worker owns it, and no guest or DJ command does', () => {
    const names = Object.keys(SONG_COMMANDS)
    const capturing = names.filter((name) => /capture/.test(name))
    expect(capturing).toEqual(['songs.capture_hold'])
    const command = SONG_COMMANDS['songs.capture_hold']
    expect(command.origins).toEqual(['worker'])
    // No permission, because no person asks for it: the worker acts on what the DJ already marked.
    expect(command.permission).toBeNull()
    for (const name of names) {
      if (name === 'songs.capture_hold') continue
      const handler = SONG_COMMANDS[name as keyof typeof SONG_COMMANDS]
      expect(
        (handler.origins as readonly string[]).includes('worker') || !/capture/.test(name),
        name,
      ).toBe(true)
    }
  })
})
