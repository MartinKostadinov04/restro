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
  'no_price',
  'paying_unavailable',
  'unknown_song',
  'already_with_dj',
  'greeting_with_dj',
  'song_left_dj',
  'greeting_resend_used',
  'request_settled',
  'rate_limited',
  'invalid_request',
  'unavailable',
] as const

export type GuestSongRefusal = (typeof GUEST_SONG_REFUSALS)[number]
