// The two calls Restro makes to the music service, and nothing else anywhere makes them (D182
// point 2). Ported from the MVP's `youtubeMusic` (`lib/dj-youtube.mjs`), which already stacked the
// service's Music category, the Music parent topic and the hand-written filters of `filter.ts`.
//
// What the service's own documentation states, read 2026-11-30, and what this file is built on:
//
//   - `search.list` has its own quota bucket: "The `search.list` and `videos.insert` methods have
//     their own quota buckets. Each of these methods has a default daily limit of 100 per day."
//     (https://developers.google.com/youtube/v3/determine_quota_cost)
//   - "All API requests, including invalid requests, incur a quota cost of at least one point."
//     (same page) — which is why the caller counts the point BEFORE the call and never gives it
//     back (`apps/web/src/music/`).
//   - "Daily quotas reset at midnight Pacific Time (PT)." (same page) — the ration's day.
//   - `videos.list` costs 1 unit out of the 10,000-unit bucket, and its `id` parameter
//     "specifies a comma-separated list of the YouTube video ID(s)". The page states **no**
//     maximum number of ids, so `DETAILS_REFS_PER_CALL` below is D174's cautious fifty and not a
//     limit read off the service; nothing here assumes more than the page says.
//   - `videoCategoryId` "filters video search results based on their category", and "If you
//     specify a value for this parameter, you must also set the `type` parameter's value to
//     `video`." — which is why `type=video` is sent with it.
//   - `q` may "use the Boolean NOT (`-`) and OR (`|`) operators to exclude videos".
//
// Nothing in this file writes anything: our own song rows are D173's one entry point's, and the
// thirty-day clock is D174's (see README.md).

import { type MusicFailure, MusicServiceError, safeReason } from './errors'
import { cleanText, durationMs, isRecording, isSongTitle, PROVIDER_REF } from './filter'
import {
  ErrorResponseSchema,
  SearchResponseSchema,
  type VideosResponse,
  VideosResponseSchema,
} from './schema'

/** This provider's kind, as `songs.provider_kind` records it. */
export const MUSIC_PROVIDER_KIND = 'youtube'

/**
 * The service's published daily limit on searches, for the whole key: "Each of these methods has
 * a default daily limit of 100 per day." It is the provider's number and lives in code with its
 * source cited, never in a row anyone could edit. What Restro actually allows itself is lower and
 * is the web app's ration (`apps/web/src/music/budget.ts`).
 */
export const SERVICE_SEARCH_CEILING = 100

/**
 * How many ids one details call carries. The service's page states no maximum for `id`, so this
 * is D174 point 3's figure ("the details call takes up to fifty ids at a time"), kept as the
 * cautious batch rather than claimed as the service's limit.
 */
export const DETAILS_REFS_PER_CALL = 50

/** The Music category of the service (`videoCategoryId`), and its Music parent topic. */
const MUSIC_CATEGORY = '10'
const MUSIC_TOPIC = '/m/04rlf'

/** The spoken formats excluded in the query itself, with the Boolean NOT the service documents. */
const EXCLUDED_IN_QUERY = '-podcast -подкаст -interview -интервю -audiobook'

/** Results asked for per search page (`maxResults`: "Acceptable values are `0` to `50`"). */
const RESULTS_PER_SEARCH = 25

/** Search, details and one transient retry share this budget, as the MVP's did. */
const CALL_BUDGET_MS = 10_000

/** How long the one transient retry waits. */
const RETRY_WAIT_MS = 250

/**
 * The most bytes of an answer we read. `fields` and `maxResults` keep a well-behaved answer to a
 * few kilobytes (fifty details entries with their thumbnails are well under a hundred); this is
 * the bound beyond which an answer is not the one we asked for, and it is refused unparsed.
 */
export const MAX_ANSWER_BYTES = 256 * 1024

const ENDPOINT = 'https://www.googleapis.com/youtube/v3/'

/**
 * The body of an answer as text, read with a byte limit. A declared length over the limit is
 * refused before a byte is read, and a stream that passes the limit is cancelled at once: the
 * rest is never read, and nothing is parsed. Past the limit the answer is `malformed`.
 */
async function readCapped(response: Response): Promise<string> {
  const tooBig = () => new MusicServiceError('malformed', 'body_too_large')
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw tooBig()
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let received = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw tooBig()
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** The capped body as JSON; anything that is not JSON is `malformed` too. */
async function readJson(response: Response): Promise<unknown> {
  const text = await readCapped(response)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new MusicServiceError('malformed', 'not_json')
  }
}

/** One song as the service describes it: what D173's writer takes, and all a guest is shown. */
export interface FoundSong {
  /** The service's own id of the track (`songs.provider_ref`); never shown to a guest as an id. */
  readonly providerRef: string
  readonly title: string
  readonly artist: string
  /** The track's length in milliseconds, as the service gives it. */
  readonly durationMs: number
  /** The cover the service serves, as an absolute https address, or null. */
  readonly artworkUrl: string | null
}

/** What one search answered. */
export interface SearchResult {
  readonly songs: readonly FoundSong[]
  /** The token for the next page, or null when there is none (or it would repeat this one). */
  readonly nextPageToken: string | null
  /** How many results the filters dropped: a counter for the log, never for a guest. */
  readonly dropped: number
}

export interface CallDeps {
  /** Injected so every test runs on recorded responses; nothing here ever calls the service. */
  readonly fetcher?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
}

/**
 * A failure the service's own reason code names, mapped to what the caller can do about it.
 *
 * The service's errors page (https://developers.google.com/youtube/v3/docs/errors, read
 * 2026-11-30) documents `quotaExceeded` with HTTP 403, and `rateLimitExceeded` for some methods.
 * An underscored variant (`RATE_LIMIT_EXCEEDED`) is what Google's ErrorInfo detail carries in
 * practice; that shape is not documented on the page, so it is matched here rather than relied on
 * — and anything rate-limit shaped is read as `quota` on purpose. Reading a spent day as a
 * configuration problem would have us ask again in a minute, and the service charges a point for
 * every ask, so the cautious direction is to stop asking.
 */
function failureOf(status: number, reason: string): MusicFailure {
  // Rate-limit shaped comes first, and an HTTP 429 is one whatever reason it carries: it is never
  // `temporary`, because a retry is a deliberate second call that costs a second point out of a
  // bucket of about a hundred a day for the whole platform.
  if (status === 429 || /quota|daily_?limit|rate_?limit/i.test(reason)) return 'quota'
  if (status >= 500) return 'temporary'
  if (reason === 'invalidPageToken') return 'page'
  return 'configuration'
}

/**
 * One call to the service, with the MVP's single transient retry inside a bounded time budget.
 * The key goes in the query string, as the service's own API requires, and never anywhere else:
 * it is not logged, not returned and not put in an error.
 */
async function call(
  endpoint: 'search' | 'videos',
  params: Record<string, string>,
  apiKey: string,
  deps: CallDeps,
): Promise<unknown> {
  const fetcher = deps.fetcher ?? fetch
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const signal = AbortSignal.timeout(CALL_BUDGET_MS)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const url = new URL(endpoint, ENDPOINT)
      for (const [key, value] of Object.entries({ key: apiKey, ...params })) {
        url.searchParams.set(key, value)
      }
      const response = await fetcher(url, { signal })
      if (!response.ok) {
        const body = ErrorResponseSchema.safeParse(await readJson(response).catch(() => ({})))
        const error = body.success ? body.data.error : undefined
        // The service's ErrorInfo detail carries the specific restriction; the legacy errors[]
        // entry often says only "forbidden". Only that code is kept, and only as safe characters.
        const reason = safeReason(
          error?.details?.find((detail) => detail.reason !== undefined)?.reason ??
            error?.errors?.[0]?.reason ??
            `http_${response.status}`,
        )
        const failure = failureOf(response.status, reason)
        if (failure === 'temporary' && attempt === 0 && !signal.aborted) {
          await sleep(RETRY_WAIT_MS)
          continue
        }
        throw new MusicServiceError(failure, reason)
      }
      return await readJson(response)
    } catch (error) {
      if (error instanceof MusicServiceError) throw error
      if (attempt === 0 && !signal.aborted) {
        await sleep(RETRY_WAIT_MS)
        continue
      }
      throw new MusicServiceError('temporary', 'network_or_timeout')
    }
  }
  // Unreachable: the loop either returns or throws on its second attempt.
  throw new MusicServiceError('temporary', 'no_attempt_left')
}

function parse<T>(
  schema: { safeParse: (value: unknown) => { success: boolean; data?: T } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success || parsed.data === undefined) {
    throw new MusicServiceError('malformed', 'unexpected_shape')
  }
  return parsed.data
}

/** The release words that make the same recording look like several results. */
const RELEASE_NOISE =
  /\(?\[?\b(?:official(?:\s+music)?\s*(?:video|audio|lyric(?:s)?)?|lyric(?:s)?(?:\s+video)?|visuali[sz]er|hd|4k|hq|remaster(?:ed)?(?:\s+\d{4})?|audio|video|mv|full\s+album\s+version)\b\)?\]?/giu

/**
 * The key two results are the same recording under. Release words out, punctuation out, case and
 * spacing flattened, the artist and the title together. #522: "the same recording arrives several
 * times under different releases and edits" — and a guest must never see it twice.
 *
 * Deliberately not clever: a remix or a live version keeps its own words (`remix` is a release
 * marker the filter looks for, but it is **not** in RELEASE_NOISE), so a remix stays a separate
 * song. Only the packaging of the same recording collapses.
 */
export function recordingKey(song: Pick<FoundSong, 'title' | 'artist'>): string {
  const flatten = (value: string) =>
    value
      .normalize('NFKC')
      .toLowerCase()
      .replace(RELEASE_NOISE, ' ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
  return `${flatten(song.artist)}|${flatten(song.title)}`
}

/**
 * Keeps the first of each recording, in the order given (the service's relevance order). Generic in
 * the song, so a caller that carries more on each entry (the web app marks the rows we already
 * hold) gets its own type back and not this one.
 */
export function collapseDuplicates<T extends FoundSong>(songs: readonly T[]): T[] {
  const seen = new Set<string>()
  const kept: T[] = []
  for (const song of songs) {
    const key = recordingKey(song)
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(song)
  }
  return kept
}

/** One entry of the parsed details answer: the schema's own shape, never a second hand-written one. */
type DetailsItem = VideosResponse['items'][number]

/** The first https thumbnail of the set the service sent, or null. */
function artworkOf(thumbnails: NonNullable<DetailsItem['snippet']>['thumbnails']): string | null {
  for (const size of ['high', 'medium', 'default'] as const) {
    const url = thumbnails?.[size]?.url
    if (typeof url === 'string' && /^https:\/\/[^\s]{3,2000}$/.test(url)) return url
  }
  return null
}

/** One entry of the details answer, turned into a song or dropped (the MVP's drops, ported). */
function songOf(item: DetailsItem, country: string | null): FoundSong | null {
  const snippet = item.snippet
  if (snippet === undefined) return null
  // The MVP's drops: not the Music category, live or upcoming, no length at all.
  if (snippet.categoryId !== MUSIC_CATEGORY) return null
  if (snippet.liveBroadcastContent !== 'none') return null
  const ms = durationMs(item.contentDetails?.duration)
  if (ms <= 0) return null
  // Blocked where the guest is. A refresh passes no country: the row exists because a guest
  // somewhere chose the song, and a country's block is not a reason to forget it.
  if (country !== null) {
    const region = item.contentDetails?.regionRestriction
    if (region?.blocked?.includes(country) === true) return null
    if (region?.allowed !== undefined && !region.allowed.includes(country)) return null
  }
  const title = cleanText(snippet.title ?? '', 180)
  const artist = cleanText(snippet.channelTitle ?? '', 100)
  if (title === '' || artist === '') return null
  if (!isSongTitle(title) || !isRecording(title, artist)) return null
  return {
    providerRef: item.id,
    title,
    artist,
    durationMs: ms,
    artworkUrl: artworkOf(snippet.thumbnails),
  }
}

/** The details of up to `DETAILS_REFS_PER_CALL` refs, in the order asked for; drops apply. */
async function detailsOf(
  refs: readonly string[],
  apiKey: string,
  country: string | null,
  deps: CallDeps,
): Promise<{ songs: FoundSong[]; dropped: number; returned: Set<string> }> {
  const answer = parse(
    VideosResponseSchema,
    await call(
      'videos',
      {
        part: 'snippet,contentDetails',
        id: refs.join(','),
        fields:
          'items(id,snippet(title,channelTitle,categoryId,liveBroadcastContent,thumbnails),contentDetails(duration,regionRestriction))',
      },
      apiKey,
      deps,
    ),
  )
  const byRef = new Map(answer.items.map((item) => [item.id, item]))
  const songs: FoundSong[] = []
  let dropped = 0
  for (const ref of refs) {
    const item = byRef.get(ref)
    const song = item === undefined ? null : songOf(item, country)
    if (song === null) dropped += 1
    else songs.push(song)
  }
  return { songs, dropped, returned: new Set(byRef.keys()) }
}

/**
 * One guest's search: one `search.list` out of the scarce bucket, then one `videos.list` out of
 * the abundant one, the MVP's filters, and duplicates collapsed before anyone sees them.
 *
 * The caller has already counted the search against the day's ration and will not give the point
 * back if this throws (the service charges for invalid requests too).
 */
export async function searchMusic(
  input: {
    readonly query: string
    readonly apiKey: string
    /** The two-letter country the guest is in: a recording blocked there is dropped. */
    readonly country: string
    readonly pageToken?: string | null
  },
  deps: CallDeps = {},
): Promise<SearchResult> {
  const pageToken = input.pageToken ?? ''
  const found = parse(
    SearchResponseSchema,
    await call(
      'search',
      {
        part: 'snippet',
        q: `${input.query} ${EXCLUDED_IN_QUERY}`,
        type: 'video',
        videoCategoryId: MUSIC_CATEGORY,
        topicId: MUSIC_TOPIC,
        order: 'relevance',
        maxResults: String(RESULTS_PER_SEARCH),
        safeSearch: 'moderate',
        fields: 'nextPageToken,items(id/videoId)',
        ...(pageToken === '' ? {} : { pageToken }),
      },
      input.apiKey,
      deps,
    ),
  )
  const refs = [
    ...new Set(
      found.items.flatMap((item) => {
        const ref = item.id?.videoId
        return typeof ref === 'string' && PROVIDER_REF.test(ref) ? [ref] : []
      }),
    ),
  ]
  const next =
    typeof found.nextPageToken === 'string' &&
    found.nextPageToken !== '' &&
    found.nextPageToken !== pageToken
      ? found.nextPageToken
      : null
  if (refs.length === 0) return { songs: [], nextPageToken: next, dropped: 0 }
  const details = await detailsOf(
    refs.slice(0, DETAILS_REFS_PER_CALL),
    input.apiKey,
    input.country,
    deps,
  )
  const songs = collapseDuplicates(details.songs)
  return {
    songs,
    nextPageToken: next,
    dropped: details.dropped + (details.songs.length - songs.length),
  }
}

/** What a refresh of one batch found (D174 point 3). */
export interface RefreshResult {
  /** The songs the service still returns, with the details it gives now. */
  readonly songs: readonly FoundSong[]
  /**
   * The refs the service did not return at all: taken down, made private, or never ours. Nothing
   * is deleted here — a row the service stopped returning simply stops being refreshed, and the
   * purge job drops it once its thirty days are up (D174 points 4 and 5, D83).
   */
  readonly gone: readonly string[]
}

/**
 * The details of songs we already hold, by their ids: D174 point 3's refresh, out of the abundant
 * bucket and never out of the search's. No country is applied: the row exists because a guest
 * chose the song, and where it may be played is the guest screen's question, not the clock's.
 */
export async function refreshSongs(
  input: { readonly refs: readonly string[]; readonly apiKey: string },
  deps: CallDeps = {},
): Promise<RefreshResult> {
  const refs = [...new Set(input.refs.filter((ref) => PROVIDER_REF.test(ref)))]
  if (refs.length === 0) return { songs: [], gone: [] }
  if (refs.length > DETAILS_REFS_PER_CALL) {
    throw new TypeError(`a refresh takes at most ${DETAILS_REFS_PER_CALL} ids at a time`)
  }
  const details = await detailsOf(refs, input.apiKey, null, deps)
  return { songs: details.songs, gone: refs.filter((ref) => !details.returned.has(ref)) }
}
