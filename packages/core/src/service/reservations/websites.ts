// The club's own websites (#609, story 31): up to three sites that may show the venue's booking page
// in a frame, kept in `reservation_settings.online.websites` (`OnlineSettingsSchema`). A list of
// records on Settings › Reservations: "Add your website" adds one, and removing one is one tap
// with Undo, which is the screen sending the other command back. Settings-class like the rest of
// the online settings: `booking_settings.online`, the person's own sign-in, the password again after
// a stale one; and locked, because `online` is written back whole (C7).
//
// The address is checked by the command's schema (`WebsiteOriginSchema`): an `https://` origin with
// no path, stored as the browser writes it. Adding a site already listed, or removing one that is
// not, is accepted and writes nothing, so a double tap and an Undo settle on the same list. A
// fourth site is refused `websites_full`. The caller queues the venue's booking file with an
// accepted change, so the page's framing rule follows once the file is published (rule 4).

import { reservationSettings } from '@restro/db'
import { eq, sql } from 'drizzle-orm'

import { VENUE_WEBSITES_MAX } from '../../website-origin'
import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import { type OnlineSettings, readOnlineSettings } from './online-settings'
import { lockSettings, refuse } from './rows'

/** What both commands name: one website, already an origin (the schema made it one). */
export interface WebsiteCommand {
  readonly origin: string
}

/** Writes the venue's websites back into `online`, with the provenance that goes with it. */
async function writeWebsites(
  stx: ServiceTx,
  online: OnlineSettings,
  websites: readonly string[],
): Promise<void> {
  await stx.tx
    .update(reservationSettings)
    .set({
      online: { ...online, websites: [...websites] },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservationSettings.venueId, stx.venueId))
}

/** Adds a website the venue's booking page may be framed by. */
export async function addWebsite(stx: ServiceTx, command: WebsiteCommand): Promise<ServiceResult> {
  const existing = await lockSettings(stx)
  if (existing === null) return refuse('settings_missing')
  const online = readOnlineSettings(existing.online)
  const details = { website: command.origin }
  if (online.websites.includes(command.origin)) return accepted(null, { details })
  if (online.websites.length >= VENUE_WEBSITES_MAX) return refuse('websites_full')
  await writeWebsites(stx, online, [...online.websites, command.origin])
  await stx.log({ kind: 'reservation_settings.changed', toState: 'website_added', details })
  return accepted(null, { details })
}

/** Removes a website: the booking page no longer shows in its frames once the file is published. */
export async function removeWebsite(
  stx: ServiceTx,
  command: WebsiteCommand,
): Promise<ServiceResult> {
  const existing = await lockSettings(stx)
  if (existing === null) return refuse('settings_missing')
  const online = readOnlineSettings(existing.online)
  const details = { website: command.origin }
  if (!online.websites.includes(command.origin)) return accepted(null, { details })
  await writeWebsites(
    stx,
    online,
    online.websites.filter((website) => website !== command.origin),
  )
  await stx.log({ kind: 'reservation_settings.changed', toState: 'website_removed', details })
  return accepted(null, { details })
}
