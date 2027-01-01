'use server'

// The Song requests section's server actions (#529): thin wrappers over `song_settings.set`,
// `song_prices.set` and the set size. Each asks for its own permission (D212): the settings, the
// prices, the set size. The settings and the prices also ask for a sign-in of the last 15 minutes
// (not the set size, a tap of the night), which the service write path checks and the screen words. Every save queues the venue's song queue file in its own
// transaction (`songs-file.ts`): names and the switch decide its contents.
import { idSchema } from '@restro/core'
import { z } from 'zod'
import { action } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { inSettingsScope, refusedSettings, runSettingsCommand, type SettingsResult } from './scope'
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

/** Sets one or more of the venue's song settings. */
export const saveSongSettingsAction = action(
  {
    permission: 'songs.settings',
    input: Settings,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  ({ input: { venueId: venue, ...settings } }) =>
    runAt(venue, { type: 'song_settings.set', ...settings }),
)

/** Sets the venue's prices; a request already waiting keeps the price it was taken at. */
export const saveSongPricesAction = action(
  {
    permission: 'songs.prices',
    input: Prices,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...prices } = input
    return runAt(venue, { type: 'song_prices.set', ...prices })
  },
)

/**
 * Takes the venue's prices away, so every request it takes from now on is free (D196). A request
 * already waiting keeps the price it was asked at.
 */
export const clearSongPricesAction = action(
  {
    permission: 'songs.prices',
    input: Venue,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(input.venueId, { type: 'song_prices.clear' })
  },
)

/** Sets how many requests sit with the DJ at once (the DJ's own screen sets it too). */
export const saveSongSetSizeAction = action(
  {
    permission: 'songs.waiting_size',
    input: SetSize,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(input.venueId, {
      type: 'songs.set_awaiting_size',
      awaitingSetSize: input.awaitingSetSize,
    })
  },
)
