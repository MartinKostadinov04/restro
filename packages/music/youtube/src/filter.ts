// The music-only filter, ported from the MVP (`lib/dj-youtube.mjs` in the pinned port at
// C:\Ports, read-only; `docs/platform-reference.md` on how a port is credited).
//
// The provider's Music category alone also contains conversations about music, so the MVP stacks
// three things: the API's Music category, the Music parent topic, and these two hand-written
// filters. Both of the MVP's deliberate fixes are ported with them:
//
//   1. **Whole-word matching.** The spoken-format words are bounded by non-letter/non-digit on
//      both sides, so Coldplay is not caught by "podcast" rules and "Podcasting" does not drop a
//      song that merely contains the word inside another one. The MVP's own comment says so, and
//      #522 names it as a fix to keep.
//   2. **Title-or-channel evidence that a result is a recording.** A music-category video is kept
//      only when something says it is a recording: an "Artist - Title" dash in the title, a
//      release marker (official video, lyrics, remix, karaoke, ...), or a channel the provider
//      itself marks as a music channel (` - Topic`, `VEVO`).
//
// Changed while porting: TypeScript with explicit types; the duration is returned in
// milliseconds, because that is what our own song row stores (`songs.duration_ms`); and the words
// are split into named constants so a reader can see the two mechanisms apart. The regular
// expressions themselves are the MVP's, character for character.

/** The spoken formats, in Bulgarian and English, matched as whole words only (fix 1). */
const SPOKEN_FORMAT =
  /(?:^|[^\p{L}\p{N}])(?:podcasts?|подкаст(?:и|ът|а)?|интервю(?:та)?|interviews?|audiobooks?|аудиокниг(?:а|и)|talk[ -]?show|ток[ -]?шоу|разговор(?:и)?|реакция|reaction|tutorial|урок(?:а|и)?)(?=$|[^\p{L}\p{N}])/iu

/** What a release is usually titled with: the evidence half of fix 2. */
const SONG_MARKER =
  /(?:official\s+(?:music\s+)?(?:video|audio|lyric)|lyrics?|visuali[sz]er|music\s+video|remix|remaster(?:ed)?|karaoke|караоке|официал(?:но|ен)\s+(?:видео|клип)|(?:^|[^\p{L}])(?:audio|cover)(?=$|[^\p{L}]))/iu

/** "Artist - Title", with any of the three dashes or a pipe between them. */
const ARTIST_TITLE = /^.{2,100}\s[-–—|]\s.{2,}/u

/** Channels the provider itself marks as a music channel. */
const MUSIC_CHANNEL = /(?: - Topic|VEVO)$/i

/** An ISO 8601 duration as the provider writes one: `PT3M21S`. */
const ISO_DURATION = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/

/** The provider's own video id: eleven characters of its alphabet. */
export const PROVIDER_REF = /^[\w-]{11}$/

/**
 * False for a title that names a spoken format (fix 1). Normalised to NFKC first, so a title
 * written with full-width or decomposed characters is read as the same word.
 */
export function isSongTitle(title: string): boolean {
  return !SPOKEN_FORMAT.test(title.normalize('NFKC'))
}

/**
 * True when the title or the channel says this is a recording (fix 2): an "Artist - Title" title,
 * a release marker in the title, or a music channel.
 */
export function isRecording(title: string, channel: string): boolean {
  return ARTIST_TITLE.test(title) || SONG_MARKER.test(title) || MUSIC_CHANNEL.test(channel)
}

/** Milliseconds of an ISO 8601 duration; 0 for anything this does not understand. */
export function durationMs(value: string | null | undefined): number {
  const match = ISO_DURATION.exec(value ?? '')
  if (match === null) return 0
  const [, hours, minutes, seconds] = match
  return (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000
}

/**
 * The MVP's `cleanText`: control characters and angle brackets out, trimmed, cut to `max`. Our
 * song row's checks refuse an empty title or artist, so an empty answer here drops the result.
 */
export function cleanText(value: string, max: number): string {
  return value.replace(UNWANTED_CHARACTERS, '').trim().slice(0, max)
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
const UNWANTED_CHARACTERS = /[\u0000-\u001f\u007f<>]/g
