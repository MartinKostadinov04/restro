// What Settings › Song requests draws (ticket #529; D171, D162): the venue's song settings with
// their defaults where the venue has never saved any, and its current prices. Read-only, on
// `withTenant`; every write is a command through `applyService` (`settings.ts`). The row is created
// by the first command that needs it, so a venue that has never opened the page has none, and this
// read says what that venue gets: D171's stated defaults, which are the columns' own.

import { type DbPool, songPrices, songSettings, withTenant } from '@restro/db'
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm'

/** The venue's current prices, in the currency's minor units (rule 8). */
export interface SongPricesView {
  readonly requestMinor: number
  /** What D169 priced a greeting tied to a song at; nothing prices a greeting from it (D203). */
  readonly tiedGreetingMinor: number | null
  /** A greeting order, or null where the venue takes none (D203). */
  readonly freeGreetingMinor: number | null
  readonly currency: string
}

/** The venue's song settings, as the screen shows them. */
export interface SongSettingsView {
  readonly requestsOn: boolean
  readonly freeRequestsOn: boolean
  /** How many requests sit with the DJ at once (D164). */
  readonly awaitingSetSize: number
  /** Requests stop this many minutes before the planned end of the night (0: never, D168). */
  readonly autoStopMinutes: number
  readonly sameSongMinutes: number
  readonly releaseMinutes: number
  readonly tiedGreetingsOn: boolean
  readonly freeStandingGreetingsOn: boolean
  /** Whether a greeting of that kind may be given at no charge (D196); both off by default. */
  readonly freeTiedGreetingsOn: boolean
  readonly freeStandaloneGreetingsOn: boolean
  readonly showGuestNames: boolean
  /** How many free requests one guest may have waiting at once (D193). */
  readonly freeRequestsPerGuest: number
  /** The current prices, or null while the venue has set none. */
  readonly prices: SongPricesView | null
  /**
   * What the venue last charged for a greeting, where it has taken its price away (#999): the two
   * amounts off the **most recent** ended price row, so setting a price again offers them back
   * instead of asking the owner to remember what they charged. Clearing destroys nothing — a
   * `song_prices` row is only ended — which is why they can be offered at all.
   *
   * Null while a price stands, since `prices` carries them then, and null at a venue with no price
   * row at all. Either amount is null where that row had none, so a greeting price the owner took
   * away on purpose stays away: it is the row that stood at the clear that is read, never an
   * older one that still had a number on it.
   *
   * **This is what the screen is offered, not what the write path does.** `song_prices.set` goes on
   * writing exactly the three amounts it is given, so a caller that sets a price without going
   * through the owner's panel still sends nulls, by design. Nothing here restores anything.
   */
  readonly greetingPricesBefore: {
    readonly tiedGreetingMinor: number | null
    readonly freeGreetingMinor: number | null
  } | null
}

/** D171's defaults: what a venue that has never opened the page has (the columns' own). */
export const SONG_SETTINGS_DEFAULTS = {
  requestsOn: false,
  freeRequestsOn: false,
  awaitingSetSize: 3,
  autoStopMinutes: 30,
  sameSongMinutes: 30,
  releaseMinutes: 90,
  tiedGreetingsOn: false,
  freeStandingGreetingsOn: false,
  freeTiedGreetingsOn: false,
  freeStandaloneGreetingsOn: false,
  showGuestNames: true,
  freeRequestsPerGuest: 1,
} as const

/** The venue's song settings and current prices. */
export async function readSongSettings(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<SongSettingsView> {
  return withTenant(pool, tenantId, async (tx) => {
    const [row] = await tx.select().from(songSettings).where(eq(songSettings.venueId, venueId))
    const [price] = await tx
      .select()
      .from(songPrices)
      .where(and(eq(songPrices.venueId, venueId), isNull(songPrices.endedAt)))
    // What the venue last charged for a greeting, asked for only where it has taken its price
    // away. Ordered by `started_at` rather than `ended_at` because the rows form a chain with one
    // current at a time: the latest-started ended row is the last one that stood, which is the
    // question being asked. `song_prices_venue_started_idx` is on `(venue_id, started_at desc)`,
    // so this is a read of one row off an index and not a scan of the venue's history.
    const [previous] =
      price === undefined
        ? await tx
            .select({
              tiedGreetingMinor: songPrices.tiedGreetingMinor,
              freeGreetingMinor: songPrices.freeGreetingMinor,
            })
            .from(songPrices)
            .where(and(eq(songPrices.venueId, venueId), isNotNull(songPrices.endedAt)))
            .orderBy(desc(songPrices.startedAt))
            .limit(1)
        : []
    return {
      requestsOn: row?.requestsOn ?? SONG_SETTINGS_DEFAULTS.requestsOn,
      freeRequestsOn: row?.freeRequestsOn ?? SONG_SETTINGS_DEFAULTS.freeRequestsOn,
      awaitingSetSize: row?.awaitingSetSize ?? SONG_SETTINGS_DEFAULTS.awaitingSetSize,
      autoStopMinutes: row?.autoStopMinutes ?? SONG_SETTINGS_DEFAULTS.autoStopMinutes,
      sameSongMinutes: row?.sameSongMinutes ?? SONG_SETTINGS_DEFAULTS.sameSongMinutes,
      releaseMinutes: row?.releaseMinutes ?? SONG_SETTINGS_DEFAULTS.releaseMinutes,
      tiedGreetingsOn: row?.tiedGreetingsOn ?? SONG_SETTINGS_DEFAULTS.tiedGreetingsOn,
      freeStandingGreetingsOn:
        row?.freeStandingGreetingsOn ?? SONG_SETTINGS_DEFAULTS.freeStandingGreetingsOn,
      freeTiedGreetingsOn: row?.freeTiedGreetingsOn ?? SONG_SETTINGS_DEFAULTS.freeTiedGreetingsOn,
      freeStandaloneGreetingsOn:
        row?.freeStandaloneGreetingsOn ?? SONG_SETTINGS_DEFAULTS.freeStandaloneGreetingsOn,
      showGuestNames: row?.showGuestNames ?? SONG_SETTINGS_DEFAULTS.showGuestNames,
      freeRequestsPerGuest:
        row?.freeRequestsPerGuest ?? SONG_SETTINGS_DEFAULTS.freeRequestsPerGuest,
      prices:
        price === undefined
          ? null
          : {
              requestMinor: price.requestMinor,
              tiedGreetingMinor: price.tiedGreetingMinor,
              freeGreetingMinor: price.freeGreetingMinor,
              currency: price.currency,
            },
      greetingPricesBefore: previous ?? null,
    }
  })
}
