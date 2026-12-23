'use server'

// The Song requests section's server actions (#529): thin wrappers over `song_settings.set`,
// `song_prices.set` and the set size. Each is a person's settings change: `settings.songs` (the set
// size is the DJ's `songs.queue`, which the owner holds too) and a sign-in of the last 15 minutes,
// which the service write path checks and the screen words. The settings are made by the wrapper
// (`server/action`), which checks `songs.settings` first and refuses as the write path would. Every save queues the venue's song
// queue file in its own transaction (`songs-file.ts`): names and the switch decide its contents.
import { idSchema } from '@restro/core'
import { z } from 'zod'
import { action, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { INVALID, inSettingsScope, runSettingsCommand, type SettingsResult } from './scope'
import { queueSongSettingsFile } from './songs-file'

const venueId = idSchema('vn')

/** The settings the venue switches or sets: only the keys it changes (the command checks ranges). */
const Settings = z.strictObject({
  venueId,
  requestsOn: z.boolean().optional(),
  freeRequestsOn: z.boolean().optional(),
  autoStopMinutes: z.number().int().min(0).max(240).optional(),
  sameSongMinutes: z.number().int().min(0).max(1440).optional(),
  releaseMinutes: z.number().int().min(5).max(720).optional(),
  greetingsOn: z.boolean().optional(),
  freeGreetingsOn: z.boolean().optional(),
  showGuestNames: z.boolean().optional(),
  freeRequestsPerGuest: z.number().int().min(1).max(20).optional(),
})

/** Both prices at once, in minor units (rule 8); a greeting's is null where none is taken. */
const Prices = z.strictObject({
  venueId,
  requestMinor: z.number().int().min(1).max(1_000_000),
  greetingMinor: z.number().int().min(1).max(1_000_000).nullable(),
})

/** Taking the price away names only the venue: there is nothing to say but which one (D196). */
const Venue = z.strictObject({ venueId })

const SetSize = z.strictObject({ venueId, awaitingSetSize: z.number().int().min(1).max(20) })

async function runAt(venue: string, command: Record<string, unknown>): Promise<SettingsResult> {
  return inSettingsScope(venue, async (scope) => {
    const result = await runSettingsCommand(scope, command, {
      service: queueSongSettingsFile(scope),
    })
    if (result.ok) revalidateVenueScreens(scope.venueId)
    return result
  })
}

/** What a change answers when it may not run: the first of these, as the service path says it. */
function refused(why: readonly Refusal[]): SettingsResult {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return INVALID
  if (why.includes('venue_missing')) return { ok: false, error: 'venue_missing' }
  const said = (error: string): SettingsResult => ({ ok: false, error, details: {} })
  if (why.includes('sign_in_again')) return said('sign_in_again')
  if (why.includes('module_off')) return said('module_off')
  if (why.includes('actor_unknown')) return said('actor_unknown')
  if (why.includes('own_sign_in_required')) return said('pin_required')
  return said('permission_denied')
}

/** Sets one or more of the venue's song settings. */
export const saveSongSettingsAction = action(
  {
    permission: 'songs.settings',
    input: Settings,
    venue: (input) => input.venueId,
    refused,
    event: 'owner_settings_action_failed',
  },
  ({ input: { venueId: venue, ...settings } }) =>
    runAt(venue, { type: 'song_settings.set', ...settings }),
)

/** Sets the venue's prices; a request already waiting keeps the price it was taken at. */
export async function saveSongPricesAction(input: unknown): Promise<SettingsResult> {
  const parsed = Prices.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...prices } = parsed.data
  return runAt(venue, { type: 'song_prices.set', ...prices })
}

/**
 * Takes the venue's prices away, so every request it takes from now on is free (D196). A request
 * already waiting keeps the price it was asked at.
 */
export async function clearSongPricesAction(input: unknown): Promise<SettingsResult> {
  const parsed = Venue.safeParse(input)
  if (!parsed.success) return INVALID
  return runAt(parsed.data.venueId, { type: 'song_prices.clear' })
}

/** Sets how many requests sit with the DJ at once (the DJ's own screen sets it too). */
export async function saveSongSetSizeAction(input: unknown): Promise<SettingsResult> {
  const parsed = SetSize.safeParse(input)
  if (!parsed.success) return INVALID
  return runAt(parsed.data.venueId, {
    type: 'songs.set_awaiting_size',
    awaitingSetSize: parsed.data.awaitingSetSize,
  })
}
