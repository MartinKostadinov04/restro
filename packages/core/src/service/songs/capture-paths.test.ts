// The capture path (ticket #521's first acceptance line; D163, D169): **a hold can only be captured
// by a play-mark.** Nothing else in the feature may reach a capture - not the ninety minutes, not
// the night's sweep, not a withdrawal, not a refused greeting, not the door closing, not a settings
// change, and not a worker tick that arrives while the DJ can still undo his mark.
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
//    reach no capture directly. His tap marks the request; the money follows a minute later.
//
// Money is checked as integers throughout (rule 8): a capture is never more than the hold it is
// taken from, and a refused greeting takes the greeting's part off and nothing else.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SONG_GREETING_STATES, SONG_REQUEST_STATUSES } from '@restro/db'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { SONG_COMMANDS } from './commands'
import { MARK_UNDO_MS, songCaptureMinor, songPaymentStep } from './rows'

type Request = Parameters<typeof songPaymentStep>[0]
type Support = Parameters<typeof songPaymentStep>[1]

const NOW = new Date('2026-11-30T23:30:00.000Z')

const GREETING_STATES = [null, ...SONG_GREETING_STATES] as const

/** A request as the step function reads it: its status, when it was marked, its greeting's state. */
const requests: fc.Arbitrary<Request> = fc
  .record({
    status: fc.constantFrom(...SONG_REQUEST_STATUSES),
    markedAgoMs: fc.option(fc.integer({ min: 0, max: 10 * 60_000 }), { nil: null }),
    greetingState: fc.constantFrom(...GREETING_STATES),
  })
  .map(({ status, markedAgoMs, greetingState }) => ({
    status,
    markedAt: markedAgoMs === null ? null : new Date(NOW.getTime() - markedAgoMs),
    greetingState,
  }))

/**
 * One guest's hold: its amount, the part of it that is a greeting, whether it stands, and the state
 * of a greeting of **this row's own** — null on every row but one, a guest who bought words on a
 * song the DJ already has (D200).
 */
const supports: fc.Arbitrary<Support> = fc
  .record({
    amountMinor: fc.integer({ min: 0, max: 1_000_000 }),
    greetingShare: fc.integer({ min: 0, max: 1_000_000 }),
    withdrawn: fc.boolean(),
    greetingState: fc.constantFrom(...GREETING_STATES),
  })
  .map(({ amountMinor, greetingShare, withdrawn, greetingState }) => ({
    amountMinor,
    // The table's own check: a greeting's part is never more than the hold it is part of.
    greetingMinor: Math.min(greetingShare, amountMinor),
    withdrawnAt: withdrawn ? new Date('2026-11-30T23:00:00.000Z') : null,
    greetingState,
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
        expect(songCaptureMinor(request, support)).toBeGreaterThan(0)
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

  it('waits while the DJ can still undo his mark, and only then captures', () => {
    const played = { status: 'played', greetingState: null } as const
    const hold: Support = {
      amountMinor: 500,
      greetingMinor: 0,
      withdrawnAt: null,
      greetingState: null,
    }
    const inside = new Date(NOW.getTime() - MARK_UNDO_MS + 1)
    expect(songPaymentStep({ ...played, markedAt: inside }, hold, NOW)).toBe('wait')
    const past = new Date(NOW.getTime() - MARK_UNDO_MS)
    expect(songPaymentStep({ ...played, markedAt: past }, hold, NOW)).toBe('capture')
    // A played request with no mark time cannot be reasoned about, so nothing is taken.
    expect(songPaymentStep({ ...played, markedAt: null }, hold, NOW)).toBe('wait')
  })

  it('releases rather than captures when a refused greeting leaves nothing to take', () => {
    const request = { status: 'played', greetingState: 'refused' } as const
    const marked = new Date(NOW.getTime() - MARK_UNDO_MS - 1)
    const greetingOnly: Support = {
      amountMinor: 300,
      greetingMinor: 300,
      withdrawnAt: null,
      greetingState: null,
    }
    expect(songPaymentStep({ ...request, markedAt: marked }, greetingOnly, NOW)).toBe('release')
    expect(songCaptureMinor(request, greetingOnly)).toBe(0)
  })

  it("takes the greeting's part off a greeting nobody heard and nothing else (rule 8, integers)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...GREETING_STATES), supports, (greetingState, support) => {
        const taken = songCaptureMinor({ greetingState }, support)
        expect(Number.isInteger(taken)).toBe(true)
        expect(taken).toBeGreaterThanOrEqual(0)
        expect(taken).toBeLessThanOrEqual(support.amountMinor)
        // **Each greeting decides its own hold and no other** (D200). A row with no greeting of its
        // own is the asker's, where the request's greeting decides and only a refusal leaves
        // anything behind — their words are answered before the song can be played at all. A row
        // with one of its own is a guest who bought words on a song the DJ already has, where
        // nothing is taken until the DJ has approved them: words nobody heard are never sold.
        const whole =
          support.greetingState === null
            ? greetingState !== 'refused'
            : support.greetingState === 'approved'
        expect(taken).toBe(
          whole ? support.amountMinor : support.amountMinor - support.greetingMinor,
        )
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // The two directions of the money path D200 names as the one most likely to go wrong, as the
  // pure functions see them: two greetings on one song, each with its own answer.
  it("reads a backer's own greeting state and the asker's for each other's hold, never crossed", () => {
    const played = { status: 'played' as const, markedAt: new Date(NOW.getTime() - MARK_UNDO_MS) }
    // The asker: the song's price and their greeting's, their state on the request.
    const asker = { amountMinor: 800, greetingMinor: 300, withdrawnAt: null, greetingState: null }
    // The backer: nothing for the song, the greeting's price alone, their state on their own row.
    const backer = {
      amountMinor: 300,
      greetingMinor: 300,
      withdrawnAt: null,
      greetingState: 'approved' as const,
    }
    // The asker's greeting refused takes 300 off the asker's hold and nothing off the backer's.
    const askerRefused = { ...played, greetingState: 'refused' as const }
    expect(songCaptureMinor(askerRefused, asker)).toBe(500)
    expect(songCaptureMinor(askerRefused, backer)).toBe(300)
    // And the backer's refused leaves the asker's whole hold where it was.
    const approved = { ...played, greetingState: 'approved' as const }
    expect(songCaptureMinor(approved, { ...backer, greetingState: 'refused' })).toBe(0)
    expect(songPaymentStep(approved, { ...backer, greetingState: 'refused' }, NOW)).toBe('release')
    expect(songCaptureMinor(approved, asker)).toBe(800)
    expect(songPaymentStep(approved, asker, NOW)).toBe('capture')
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
