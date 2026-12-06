// The song search, server-side (#522; D182 point 1: the browser never calls the provider).
//
// Four things in order, each one there to spend less of the ration (`budget.ts`) than the one
// before:
//
//   1. **Our own table first.** A club asks for the same hits all night, and those are exactly the
//      rows we keep (D174). When our own rows already answer well, the service is not called at
//      all — and when the ration is gone, this is the whole answer, which is what makes "with the
//      budget spent a guest can still find any song already in our table" true.
//   2. **One answer per query for a few hours.** The same typing from six phones in one evening is
//      one call, and two phones typing at the same moment share the call in flight.
//   3. **A unit of the ration, counted before the call** (`budget.ts`, which says why there is no
//      rollback). No unit, no call: the guest is told the search is narrower tonight, in plain
//      words, and never silently given less.
//   4. **The service**, through `@restro/youtube` — the one package that may speak to it, with
//      Zod at the boundary and the MVP's filter (spoken formats out, a recording's evidence in).
//
// Duplicates are collapsed before a guest sees them (the package's `collapseDuplicates`): the same
// recording under three releases is one song, and a remix is not a duplicate of its original.
//
// This module writes nothing. A song row is written when a guest *asks* for a song, through D173's
// one writer, which lives in `apps/web/src/server/songs/`; a search never writes (D174).

import { type DbPool, songs, withSystem } from '@restro/db'
import {
  collapseDuplicates,
  type FoundSong,
  MUSIC_PROVIDER_KIND,
  MusicServiceError,
  type SearchResult,
} from '@restro/youtube'
import { and, desc, eq, ilike, or } from 'drizzle-orm'

import { DAILY_SEARCH_RATION, quotaDate, type RationState } from './budget'

/** The shortest query we send anywhere: one letter matches half a catalogue and buys nothing. */
export const SHORTEST_QUERY = 2

/** The longest query we take; the rest is a paste, not a song's name. */
export const LONGEST_QUERY = 120

/**
 * How many of our own rows have to match before the service is not asked at all. Eight fills a
 * phone's screen, which is the point: a guest who can already see what he came for does not need
 * a unit of the ration spent on him. He can still ask for a wider search by hand (`wider`).
 */
export const OUR_OWN_IS_ENOUGH = 8

/** How many songs one answer carries, our own rows and the service's together. */
export const SONGS_PER_ANSWER = 25

/**
 * How long one query's answer is reused. Six hours covers a whole night from the first guest to
 * the last, which is the span over which the same hits are asked for; a day would outlive the
 * service's own thirty-day consistency duty by too far to be careless about (D174).
 */
export const ANSWER_FRESH_MS = 6 * 60 * 60 * 1_000

/** How many answers are remembered at once. Bounded, in this process only, never stored. */
export const ANSWERS_REMEMBERED = 64

/** Why an answer is narrower than usual. Null when it is not. */
export type Narrowed =
  /** The platform's ration for the service's day is spent; our own table answered. */
  | 'ration_spent'
  /** The service refused or could not be reached; our own table answered. */
  | 'service_unavailable'
  /** No key is set for this environment; our own table answered. */
  | 'not_configured'
  /** The query is too short or too long to send anywhere. */
  | 'query_too_short'
  /**
   * This network has made too many searches for the moment (#963); our own table answered. Its own
   * reason, and not `ration_spent`, because it lifts on its own rather than at the service's quota
   * day: the screen says so "for now", never "tonight", and promises no duration. A venue past its
   * share of the day is `ration_spent`, because that one does turn with the quota day.
   */
  | 'too_many_searches'

/** One song a guest may choose, by the service's own id of the recording. */
export interface SongHit extends FoundSong {
  /** True when we already hold this recording: it is requestable whatever the service does. */
  readonly ours: boolean
}

/** What a search answers. */
export interface SongSearchAnswer {
  readonly songs: readonly SongHit[]
  /** Why the answer is narrower than usual, for the screen to say so in words. */
  readonly narrowed: Narrowed | null
  /** What the ration looked like, so a screen can say "tonight" rather than "ever". */
  readonly ration: { readonly spent: number; readonly ration: number }
}

/**
 * What a spend answers: where the ration stands, and which limit stopped it when one did. A spend
 * that refuses without saying why is the platform's day being spent, which is what it was before
 * #963 added a second limit with a reason of its own.
 */
export interface SpendState extends RationState {
  readonly why?: Narrowed
}

/** What a search needs from the world; the real ones are wired in `songSearch` below. */
export interface SearchDeps {
  /** The songs our own table already holds for this query. */
  readonly ourOwn: (query: string, limit: number) => Promise<readonly FoundSong[]>
  /** Counts one unit of the ration and says whether the call may go ahead. */
  readonly spend: () => Promise<SpendState>
  /** The service's own search, or null when no key is set for this environment. */
  readonly service: ((query: string) => Promise<SearchResult>) | null
  /** Structured logging; never the key, never a guest's query at info level. */
  readonly log: (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void
}

/**
 * The query as everything here reads it: folded, with the service's own search operators taken
 * out, and its runs of space collapsed. The service documents `q` as taking the Boolean OR (`|`)
 * and NOT (`-`), and the exclusion terms are appended to this text, so a guest's `|` or leading
 * `-` could undo them. A hyphen inside a word (Jay-Z) stays. Folding comes first so a full-width
 * `|` is caught too.
 */
export function normaliseQuery(query: string): string {
  return query
    .normalize('NFKC')
    .replace(/\|+/gu, ' ')
    .replace(/(^|\s)-+/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
}

interface Remembered {
  readonly songs: readonly SongHit[]
  readonly until: number
}

const remembered = new Map<string, Remembered>()
// The call itself, answer and all: a second phone shares the first one's answer rather than spend
// a unit of its own. Registered before the spend, so nothing can slip between the two.
const inFlight = new Map<string, Promise<SongSearchAnswer>>()
// The service's day it refused us on, when it ever did. Our ration sits below the service's
// ceiling, so this should not happen; if it does (another key holder, a ceiling the service
// lowered), we stop asking for the rest of its day instead of knocking a hundred more times. In
// this process only, like the two maps above.
let refusedDay: string | null = null

/** Forgets every remembered answer (tests, and a deploy does it by starting a new process). */
export function forgetSearchAnswers(): void {
  remembered.clear()
  inFlight.clear()
  refusedDay = null
}

/** Our own rows and the service's, our own first, one entry per recording. */
function merge(ours: readonly FoundSong[], theirs: readonly FoundSong[]): readonly SongHit[] {
  const seen = new Set<string>()
  const hits: SongHit[] = []
  for (const [songs_, ours_] of [
    [ours, true],
    [theirs, false],
  ] as const) {
    for (const song of songs_) {
      if (seen.has(song.providerRef)) continue
      seen.add(song.providerRef)
      hits.push({ ...song, ours: ours_ })
    }
  }
  return collapseDuplicates(hits).slice(0, SONGS_PER_ANSWER)
}

/**
 * The songs a guest may choose for this query. Never throws for anything the service does: a
 * refusal, a spent ration or a missing key all end in an answer from our own table with a reason
 * the screen can put into words.
 */
export async function searchSongs(
  deps: SearchDeps,
  input: { readonly query: string; readonly wider?: boolean },
): Promise<SongSearchAnswer> {
  const query = normaliseQuery(input.query)
  const ration = { spent: 0, ration: DAILY_SEARCH_RATION }
  if (query.length < SHORTEST_QUERY || query.length > LONGEST_QUERY) {
    return { songs: [], narrowed: 'query_too_short', ration }
  }

  const ours = await deps.ourOwn(query, SONGS_PER_ANSWER)
  const key = query.toLocaleLowerCase('bg')
  const known = remembered.get(key)
  const now = Date.now()
  if (known !== undefined && known.until > now) {
    return { songs: known.songs, narrowed: null, ration }
  }
  if (input.wider !== true && ours.length >= OUR_OWN_IS_ENOUGH) {
    // Enough already: the service is not asked, and no unit is spent.
    return { songs: merge(ours, []), narrowed: null, ration }
  }
  if (deps.service === null) {
    return { songs: merge(ours, []), narrowed: 'not_configured', ration }
  }
  if (refusedDay === quotaDate(new Date(now))) {
    // The service already said the day was over. Asking again would cost a unit to be told twice.
    return { songs: merge(ours, []), narrowed: 'ration_spent', ration }
  }

  const flying = inFlight.get(key)
  // The same query is already on its way: share that answer rather than spend a second unit.
  if (flying !== undefined) return await flying

  const service = deps.service
  const call = (async (): Promise<SongSearchAnswer> => {
    const state = await deps.spend()
    const spent = { spent: state.spent, ration: state.ration }
    if (!state.ok) {
      const why = state.why ?? 'ration_spent'
      deps.log('warn', { ...spent, why }, 'music: the day is spent')
      return { songs: merge(ours, []), narrowed: why, ration: spent }
    }
    try {
      const answer = await service(query)
      const hits = merge(ours, answer.songs)
      if (remembered.size >= ANSWERS_REMEMBERED) remembered.clear()
      remembered.set(key, { songs: hits, until: now + ANSWER_FRESH_MS })
      return { songs: hits, narrowed: null, ration: spent }
    } catch (error) {
      // The unit is spent either way (`budget.ts`): say so, and answer from our own table.
      const failure = error instanceof MusicServiceError ? error.failure : 'unknown'
      deps.log('warn', { failure, spent: state.spent }, 'music: the service did not answer')
      // Its day, not ours: hold off until the service's quota date turns (`budget.ts`).
      if (failure === 'quota') refusedDay = quotaDate(new Date(now))
      return {
        songs: merge(ours, []),
        narrowed: failure === 'quota' ? 'ration_spent' : 'service_unavailable',
        ration: spent,
      }
    }
  })()
  // Set before the first `await` of the call above has a chance to yield: a second phone that is
  // one microtask behind finds it here instead of spending again.
  inFlight.set(key, call)
  try {
    return await call
  } finally {
    inFlight.delete(key)
  }
}

/**
 * The songs our own table holds whose title or artist contains the query (D174: these are the rows
 * something refers to, so they are the club's own repertoire). Read-only, platform-wide, no tenant:
 * the catalogue belongs to no venue.
 */
export async function catalogueMatches(
  pool: DbPool,
  input: { readonly query: string; readonly limit: number; readonly providerKind?: string },
): Promise<readonly FoundSong[]> {
  const like = `%${input.query.replace(/[%_\\]/g, (char) => `\\${char}`)}%`
  return withSystem(pool, async (tx) => {
    const rows = await tx
      .select({
        providerRef: songs.providerRef,
        title: songs.title,
        artist: songs.artist,
        durationMs: songs.durationMs,
        artworkUrl: songs.artworkUrl,
      })
      .from(songs)
      .where(
        and(
          eq(songs.providerKind, input.providerKind ?? MUSIC_PROVIDER_KIND),
          or(ilike(songs.title, like), ilike(songs.artist, like)),
        ),
      )
      .orderBy(desc(songs.refreshedAt))
      .limit(input.limit)
    return rows.map((row) => ({
      providerRef: row.providerRef,
      title: row.title,
      artist: row.artist,
      durationMs: row.durationMs ?? 0,
      artworkUrl: row.artworkUrl,
    }))
  })
}
