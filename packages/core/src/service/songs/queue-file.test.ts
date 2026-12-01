// The queue the guests read (#525, acceptance line 1): **the published file never carries a field
// rule 3 forbids.** A guest's name that nobody opted into, an amount, a POS id, a session hash, an
// internal column: none of them has a way into `q/<venue id>.json`.
//
// It is proved three ways, because no one of them would hold alone:
//
// 1. **The published shape is a list this test keeps** (`FILE_KEYS`, `ENTRY_KEYS`): a field added
//    to the file's schema fails this test rather than a review, so the decision to publish
//    something new is always taken here, in writing, beside the reasons.
// 2. **A property test over generated rows**, each carrying the backend values a real row carries —
//    a session hash, a price row, the music service's own id, an amount, a greeting's words — plus
//    generated junk fields of generated names. Whatever a row holds, the file the builder makes
//    holds only the fields of the list, and none of those values: the builder copies named fields,
//    and a row that grows a column cannot leak it.
// 3. **A property test over generated field names**: a field whose name is not in the list, put
//    into the file by any hand, is refused by the file's own schema (`z.strictObject`) — the
//    publisher parses what it writes (`songQueueFileBytes`), so such a file never reaches the CDN.
//
// Beside them, the rules the places follow (D165, decision log row 1.11): a place is a fact, a free
// request has none, a request with the DJ has none, and nothing in the file implies a clock.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  SONG_QUEUE_FILE_WAITING_MAX,
  SONG_QUEUE_FILE_WITH_DJ_MAX,
  SongQueueEntrySchema,
  type SongQueueFile,
  SongQueueFileSchema,
} from '../../guest-files'
import { forbiddenPaths } from '../bill'
import { type SongQueueFileRow, songQueueFileOf } from './queue-file'

/**
 * Everything `q/<venue id>.json` publishes, and nothing else. Adding a line here is publishing a
 * field to every phone in the room: it needs a reason in the file's own doc comment
 * (core/guest-files.ts) and it must be a public field (rule 3) — never an amount, a session hash, a
 * POS id, an internal column, or anything that implies a clock (row 1.11).
 */
const FILE_KEYS = ['venue_id', 'service_date', 'with_dj', 'waiting', 'waiting_total'] as const
const ENTRY_KEYS = ['id', 'title', 'artist', 'supporters', 'place', 'name'] as const
const PUBLISHED_KEYS: ReadonlySet<string> = new Set<string>([...FILE_KEYS, ...ENTRY_KEYS])

const BASE62 = [...'0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ']
const idOf = (kind: 'sq' | 'vn'): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...BASE62), { minLength: 22, maxLength: 22 })
    .map((body) => `${kind}_${body.join('')}`)

/** The backend values a real row carries beside the three the room may read. */
interface RowSecrets {
  readonly sessionHash: string
  readonly priceId: string
  readonly providerRef: string
  readonly amount: string
  readonly greetingText: string
}

/** A row as the read hands it over, with its secrets and junk columns of generated names. */
interface GeneratedRow {
  readonly row: SongQueueFileRow
  readonly secrets: RowSecrets
}

const secretsOf = (seed: string): RowSecrets => ({
  sessionHash: `hash-${seed}`,
  priceId: `sp_${seed}`,
  providerRef: `provider-${seed}`,
  amount: `${seed}00`,
  greetingText: `for my sister ${seed}`,
})

/**
 * One row, as the SQL read gives it: its public words, the backend values beside them, and junk
 * columns a later migration might add (generated names, backend values). The builder is handed the
 * whole row, exactly as a `select` would hand it over.
 */
const rows: fc.Arbitrary<GeneratedRow> = fc
  .record({
    id: idOf('sq'),
    kind: fc.constantFrom('song', 'greeting'),
    title: fc.option(fc.string({ minLength: 0, maxLength: 40 }), { nil: null }),
    artist: fc.option(fc.string({ minLength: 0, maxLength: 40 }), { nil: null }),
    supporters: fc.integer({ min: 1, max: 50 }),
    isFree: fc.boolean(),
    guestName: fc.option(fc.string({ minLength: 1, maxLength: 20 }), { nil: null }),
    seed: fc.integer({ min: 0, max: 0xffff_ffff }).map((number) => number.toString(16)),
    junk: fc.dictionary(
      fc.string({ minLength: 1, maxLength: 12 }).filter((key) => !PUBLISHED_KEYS.has(key)),
      fc.string({ minLength: 1, maxLength: 12 }),
      { maxKeys: 3 },
    ),
  })
  .map(({ seed, junk, ...fields }) => {
    const secrets = secretsOf(seed)
    return {
      // The junk and the secrets sit on the row the builder reads, as a wider `select` would put
      // them there; nothing of them may come out the other side.
      row: { ...fields, ...secrets, ...junk } as SongQueueFileRow,
      secrets,
    }
  })

const filesOf = (
  withDj: readonly GeneratedRow[],
  waiting: readonly GeneratedRow[],
  showNames: boolean,
): SongQueueFile =>
  songQueueFileOf({
    venueId: 'vn_0000000000000000000000',
    serviceDate: '2026-12-01',
    withDj: withDj.map((each) => each.row),
    waiting: waiting.map((each) => each.row),
    waitingTotal: waiting.length,
    showNames,
  })

/** Every key in the file, at every depth: what a phone can actually read. */
function keysOf(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, found)
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      found.add(key)
      keysOf(item, found)
    }
  }
  return found
}

const row = (fields: Partial<SongQueueFileRow> = {}): SongQueueFileRow => ({
  id: 'sq_0000000000000000000001',
  kind: 'song',
  title: 'Dancing Queen',
  artist: 'ABBA',
  supporters: 1,
  isFree: false,
  guestName: null,
  ...fields,
})

describe('the published shape of the song queue file (#525)', () => {
  it('publishes the fields of the list and no others', () => {
    expect(Object.keys(SongQueueFileSchema.shape).sort()).toEqual([...FILE_KEYS].sort())
    expect(Object.keys(SongQueueEntrySchema.shape).sort()).toEqual([...ENTRY_KEYS].sort())
  })

  it('never carries a field outside the list, whatever the rows hold', () => {
    fc.assert(
      fc.property(
        fc.array(rows, { maxLength: 6 }),
        fc.array(rows, { maxLength: 6 }),
        fc.boolean(),
        (withDj, waiting, showNames) => {
          const file = filesOf(withDj, waiting, showNames)
          // The file parses, so it is a file the publisher would write...
          expect(SongQueueFileSchema.safeParse(file).success).toBe(true)
          // ...and every key in it, at every depth, is one the list allows.
          for (const key of keysOf(file)) expect(PUBLISHED_KEYS.has(key)).toBe(true)
          // No backend value of any row is anywhere in it, as a value or as a key (rule 3).
          const backend = new Set(
            [...withDj, ...waiting].flatMap((each) => Object.values(each.secrets)),
          )
          expect(forbiddenPaths(file, backend)).toEqual([])
        },
      ),
    )
  })

  it('refuses a field of any other name, however it got in', () => {
    fc.assert(
      fc.property(
        fc
          .string({ minLength: 1, maxLength: 20 })
          .filter((name) => !PUBLISHED_KEYS.has(name) && name !== '__proto__'),
        fc.string({ minLength: 1, maxLength: 20 }),
        (name, value) => {
          const file = filesOf([], [{ row: row(), secrets: secretsOf('a1') }], true)
          expect(SongQueueFileSchema.safeParse({ ...file, [name]: value }).success).toBe(false)
          const entry = { ...file.waiting[0], [name]: value }
          expect(
            SongQueueFileSchema.safeParse({ ...file, waiting: [entry] }).success,
            `an entry with a ${name} field`,
          ).toBe(false)
        },
      ),
    )
  })
})

describe('what the room reads of a request (D165, D162, D164, D171)', () => {
  it('counts a place over every waiting request, and publishes none on a free one', () => {
    const file = filesOf(
      [],
      [
        { row: row({ id: 'sq_0000000000000000000001' }), secrets: secretsOf('a') },
        { row: row({ id: 'sq_0000000000000000000002', isFree: true }), secrets: secretsOf('b') },
        { row: row({ id: 'sq_0000000000000000000003' }), secrets: secretsOf('c') },
      ],
      false,
    )
    expect(file.waiting.map((entry) => [entry.id, entry.place])).toEqual([
      ['sq_0000000000000000000001', 1],
      ['sq_0000000000000000000002', null],
      // The third stands third whatever the free request before it does: the place is the
      // position in the queue the guest's own endpoint counts too, not a position among the paid.
      ['sq_0000000000000000000003', 3],
    ])
    expect(file.waiting_total).toBe(3)
  })

  it('publishes nothing of a free-standing greeting that reaches it (D167); the read hands it none (D169)', () => {
    const file = filesOf(
      [],
      [
        { row: row({ kind: 'greeting', title: null, artist: null }), secrets: secretsOf('a') },
        { row: row({ id: 'sq_0000000000000000000002' }), secrets: secretsOf('b') },
      ],
      true,
    )
    expect(file.waiting).toHaveLength(1)
    // The greeting costs no place: the song behind it is first, as its own endpoint says.
    expect(file.waiting[0]).toMatchObject({ id: 'sq_0000000000000000000002', place: 1 })
    expect(JSON.stringify(file)).not.toContain('for my sister')
  })

  it('gives a request with the DJ no place at all: that set has no order (D164)', () => {
    const file = filesOf([{ row: row(), secrets: secretsOf('a') }], [], false)
    expect(file.with_dj).toHaveLength(1)
    expect(file.with_dj[0]?.place).toBeNull()
  })

  it('publishes a name only when the venue shows names and the guest gave one', () => {
    const named = { row: row({ guestName: 'Мартин' }), secrets: secretsOf('a') }
    const anonymous = { row: row({ id: 'sq_0000000000000000000002' }), secrets: secretsOf('b') }
    expect(filesOf([], [named, anonymous], true).waiting.map((e) => e.name)).toEqual([
      'Мартин',
      null,
    ])
    // The venue's switch is off (D171): nobody's name is published, his included.
    expect(filesOf([], [named, anonymous], false).waiting.map((e) => e.name)).toEqual([null, null])
  })

  it('lists the front of the queue and no place a schema could not hold', () => {
    const many = Array.from({ length: SONG_QUEUE_FILE_WAITING_MAX + 5 }, (_, index) => ({
      row: row({ id: `sq_${String(index).padStart(22, '0')}` }),
      secrets: secretsOf(String(index)),
    }))
    const file = filesOf(many, many, false)
    expect(file.waiting).toHaveLength(SONG_QUEUE_FILE_WAITING_MAX)
    expect(file.with_dj).toHaveLength(SONG_QUEUE_FILE_WITH_DJ_MAX)
    // The count says how many wait; the list says who the room can see.
    expect(file.waiting_total).toBe(SONG_QUEUE_FILE_WAITING_MAX + 5)
    expect(file.waiting.at(-1)?.place).toBe(SONG_QUEUE_FILE_WAITING_MAX)
    expect(SongQueueFileSchema.safeParse(file).success).toBe(true)
  })

  it('holds nothing that implies a clock (row 1.11)', () => {
    const file = filesOf([{ row: row(), secrets: secretsOf('a') }], [], true)
    const keys = [...keysOf(file)]
    for (const word of ['at', 'time', 'eta', 'minutes', 'seconds', 'wait', 'until', 'asked']) {
      expect(
        keys.filter(
          (key) => key === word || key.endsWith(`_${word}`) || key.startsWith(`${word}_`),
        ),
        word,
      ).toEqual([])
    }
    // The one date in it is the service day, which is a fact and not a clock (D45).
    expect(file.service_date).toBe('2026-12-01')
  })
})
