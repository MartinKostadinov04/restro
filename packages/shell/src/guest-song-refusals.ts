// Why a song request could not be taken (#524): the codes the guest's screen words. A file of its
// own with no imports, so the screen's words (`strings.ts`) and the wire shapes (`songs.ts`) both
// read the one list without importing each other.

/** Why a song request could not be taken, as the screen words it. */
export const GUEST_SONG_REFUSALS = [
  'not_taking',
  'song_on_cooldown',
  'already_supporting',
  'free_limit_reached',
  'greetings_off',
  'free_not_allowed',
  'free_greeting_not_allowed',
  // A greeting order's own refusals (D203): the song it asked to be read with, and the cap on how
  // many greetings of theirs may wait at once.
  'attachment_settled',
  'attachment_not_yours',
  'attachment_not_a_song',
  'greeting_limit_reached',
  'no_price',
  // The page sent no amount to compare (D222): one opened before prices were confirmed.
  'page_outdated',
  'paying_unavailable',
  'unknown_song',
  'already_with_dj',
  'request_settled',
  'rate_limited',
  'invalid_request',
  'unavailable',
] as const

export type GuestSongRefusal = (typeof GUEST_SONG_REFUSALS)[number]
