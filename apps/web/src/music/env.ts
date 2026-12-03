// The music service's key (D182 point 5): one server secret for the whole platform, read here and
// in the worker and nowhere else.
//
// It is never `NEXT_PUBLIC_`, so it never reaches a browser bundle; it is never written into a
// snapshot, a face, a published file or a log, and it is not in the repository — `.env.example`
// carries the name with a comment and no value, and Martin sets the value in Coolify himself.
// `env.test.ts` beside this file checks that no other file of the web app names the variable, the
// way the sealing private key is checked (D55).

/** The environment variable that carries the key. Named here once, used through `musicKey()`. */
export const MUSIC_KEY_VAR = 'MUSIC_SEARCH_API_KEY'

/**
 * The platform's key for the music service, or null when it is not set — a search then says the
 * service is unavailable, and every song already in our own table stays searchable (D174).
 * Trimmed, because a key pasted into a dashboard often carries a newline; empty counts as missing.
 * The value is never logged and never put in a message.
 */
export function musicKey(): string | null {
  const value = process.env[MUSIC_KEY_VAR]?.trim()
  return value === undefined || value === '' ? null : value
}
