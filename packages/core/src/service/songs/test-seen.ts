// For tests only: sends a song command as a page that has just read the venue's price would, with
// the amount its button shows (D222 point 6, #1480). Most tests of this folder are about something
// other than a changed price, and every command of theirs comes from an up-to-date page; the ones
// about a changed price send their own `seenMinor`, which is left alone here.
import type { ServiceWorld } from '../../testing/service-world'

/** The command with the amount the guest's button shows now, as the face works it out. */
export async function seenNow(
  world: Pick<ServiceWorld, 'owner' | 'venueId'>,
  command: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sends = ['song_request.ask', 'song_request.support', 'song_request.order_greeting']
  if (!sends.includes(String(command.type)) || 'seenMinor' in command) return command
  const [price] = (
    await world.owner.query<{ request: number; greeting: number | null }>(
      `select request_minor::int as request, greeting_minor::int as greeting
         from restro.song_prices where venue_id = $1 and ended_at is null`,
      [world.venueId],
    )
  ).rows
  if (command.type === 'song_request.order_greeting') {
    return { ...command, seenMinor: price?.greeting ?? 0 }
  }
  const asked = price?.request ?? 0
  if (command.type === 'song_request.ask') {
    return { ...command, seenMinor: command.free === true ? 0 : asked }
  }
  // Joining from the queue shows no choice: a free row is joined free (D196).
  const [row] = (
    await world.owner.query<{ free: boolean }>(
      'select is_free as free from restro.song_requests where id = $1',
      [command.songRequestId],
    )
  ).rows
  return { ...command, seenMinor: row?.free === true ? 0 : asked }
}
