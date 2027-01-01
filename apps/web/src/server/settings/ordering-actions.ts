'use server'

// The Hours and Ordering sections' server actions (#87): thin wrappers over `settings.ordering_set`,
// one for each permission (`venue.order_rules`, `venue.hours`).
// The change names only the keys it changes; the service write path merges them into the saved
// settings, checks the hours against the venue's service day, asks the permission of each key
// it names and a sign-in of the last 15 minutes, and writes one `settings.changed` `record` Log entry. The hours are what
// the booking page offers, so a save queues the venue's booking file with it (#577).
import { idSchema } from '@restro/core'
import { z } from 'zod'
import { action } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { queueBookingFile } from './booking-file'
import { inSettingsScope, refusedSettings, runSettingsCommand, type SettingsResult } from './scope'

const Save = z.strictObject({
  venueId: idSchema('vn'),
  /** The keys to change; the service path checks each (strict, with its ranges). */
  changes: z.record(z.string(), z.unknown()),
})

/** Saves some of the venue's ordering rules. */
export const saveOrderingAction = action(
  {
    permission: 'venue.order_rules',
    input: Save,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(
        scope,
        { type: 'settings.ordering_set', changes: input.changes },
        {
          service: queueBookingFile(scope),
        },
      )
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** Saves some of the opening hours. */
export const saveHoursAction = action(
  {
    permission: 'venue.hours',
    input: Save,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(
        scope,
        { type: 'settings.ordering_set', changes: input.changes },
        {
          service: queueBookingFile(scope),
        },
      )
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)
