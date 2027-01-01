// What Settings › Song requests draws (#529): the venue's song settings with D171's defaults where
// it has never saved any, and its current prices, as plain data safe for the browser. Reads only;
// the writes are the server actions in `songs-actions.ts`, which the service write path checks again.
import { readSongSettings, type SongSettingsView } from '@restro/core/service'
import type { Venue } from '@restro/db'

import { getPool } from '../db'

/** The parts of the section, each changed with its own permission. */
export interface SongSettingsMay {
  readonly settings: boolean
  readonly prices: boolean
  readonly waitingSize: boolean
}

/** Everything the section draws. */
export interface SongsSettingsView {
  readonly venueId: string
  readonly settings: SongSettingsView
  /** The venue's currency, for a price typed before any is saved. */
  readonly currency: string
  /** Which parts the person may change, each by its own permission (D212). */
  readonly may: SongSettingsMay
  /** The signed-in person's email, for the password again. */
  readonly email: string
}

/** Reads the section's data. */
export async function loadSongsSettingsView(input: {
  readonly tenantId: string
  readonly venue: Venue
  readonly may: SongSettingsMay
  readonly email: string
}): Promise<SongsSettingsView> {
  const settings = await readSongSettings(getPool(), input.tenantId, input.venue.id)
  return {
    venueId: input.venue.id,
    settings,
    currency: settings.prices?.currency ?? input.venue.currency,
    may: input.may,
    email: input.email,
  }
}
