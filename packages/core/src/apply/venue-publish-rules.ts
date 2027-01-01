// The writers of what a venue does by itself after a sync (brief CF-09b, CF-04, D73, D82):
//
//   setVenuePublishRules        `settings.publish.after_sync`: a sync that changed the menu
//                               publishes it by itself (`auto`), or waits until a person presses
//                               Publish (`manual`);
//   setVenueSyncSettings        `settings.sync`: when the till is read;
//   setVenueAutoPublishPaused   `settings.publish.auto_paused`: the pause after a return (T76);
//   pauseAfterReturnIn          the same pause, inside the transaction of the return itself.
//
// Rule 1 keeps every write of the venue's data in core/apply. Before a venue saves its own it reads
// the integration's old ones (`venuePublishRules`, `venueSyncSettings`), so nothing changes until
// someone saves; a venue's own win from then on. The worker reads them for the venue its pull
// belongs to, so two venues on one catalogue each follow their own rule.
//
// Each writer takes the authority of whoever asks and checks its permission itself, at the venue
// whose row it locked: the publishing rules and the pause `publish.auto`, the sync mode
// `venue_pos.rules`. The return asks `publish.back` and hands that proof on for its pause.
//
// One atomic `UPDATE` merged inside Postgres: other keys of `settings` (the theme, the guest
// features) are neither read nor rewritten here, so a save that lands at the same time as a design
// change cannot undo it. The venue row is locked first and must be live (D76, `lockLiveVenue`).

import { isDeepStrictEqual } from 'node:util'

import { type DbPool, venues } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { eq, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority, Can } from '../access'
import { tillSettingsOf } from '../connectors/till-venues'
import { idSchema } from '../ids'
import {
  type VenuePublishRules,
  VenuePublishRulesSchema,
  type VenueSyncSettings,
  VenueSyncSettingsSchema,
  venueAutoPublishPaused,
} from '../sync-settings'
import type { ChangeTrace } from './change-trace'
import { requireAt, requireAutoPublishing, requireProof } from './place-check'
import { ProvisionError } from './provision'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

const InputSchema = z.strictObject({
  venueId: idSchema('vn'),
  rules: VenuePublishRulesSchema,
})

/** The rules as stored now, or undefined when there are none a save would keep. */
function storedRules(publish: unknown): VenuePublishRules | undefined {
  const after = (publish as { after_sync?: unknown } | null | undefined)?.after_sync
  return VenuePublishRulesSchema.safeParse({ after_sync: after }).data
}

/** What `setVenuePublishRules` needs. */
export type SetVenuePublishRulesInput = z.input<typeof InputSchema>

/**
 * Saves the venue's publishing rules and returns them. Refuses malformed input
 * (`invalid_input`) and a venue the tenant does not have (`venue_missing`) before or without
 * writing. Idempotent. The rules in `settings.publish` are replaced (an old `new_items` goes,
 * D96); the pause after a return (`auto_paused`, T76), which lives next to them, stays.
 */
export async function setVenuePublishRules(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: SetVenuePublishRulesInput,
  trace?: ChangeTrace,
): Promise<VenuePublishRules> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) throw new ProvisionError('invalid_input', z.prettifyError(parsed.error))
  const { venueId, rules } = parsed.data
  const value = JSON.stringify(rules)
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    // The row lock is taken for update at once (this writer updates the row, so a shared lock
    // would have to be upgraded and two saves could deadlock); a deleted venue is refused.
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new ProvisionError(locked.refused, venueRefusalText(venueId, locked.refused))
    }
    await requireAt(tx, authority, 'publish.auto', venueId)
    const rows = await tx
      .update(venues)
      .set({
        settings: sql`${venues.settings} || jsonb_build_object('publish', (coalesce(${venues.settings}->'publish', '{}'::jsonb) - 'after_sync' - 'new_items') || ${value}::jsonb)`,
      })
      .where(eq(venues.id, venueId))
      .returning({ id: venues.id })
    if (rows.length === 0) {
      throw new ProvisionError('venue_missing', `this tenant has no venue ${venueId}`)
    }
    // The Automation card saves both its parts together: only the one that changed is recorded.
    if (!isDeepStrictEqual(storedRules(locked.venue.settings.publish), rules)) {
      await trace?.(tx, { venueId, what: 'publish' })
    }
    return rules
  })
}

const SyncInputSchema = z.strictObject({
  venueId: idSchema('vn'),
  sync: VenueSyncSettingsSchema,
})

/** What `setVenueSyncSettings` needs. */
export type SetVenueSyncSettingsInput = z.input<typeof SyncInputSchema>

/**
 * Saves the venue's sync mode (D82, D96: Settings › Publish, "Automation settings"): `auto` with
 * the change-check interval and the daily full-read time in the venue's own time zone, or
 * `manual`. `settings.sync` is replaced by exactly these keys (the time only when one was set,
 * D222). Refuses malformed input (`invalid_input`), a venue the tenant does not have
 * (`venue_missing`) and a deleted one (`venue_archived`). The worker's tick reads it on its next
 * minute.
 */
export async function setVenueSyncSettings(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: SetVenueSyncSettingsInput,
  trace?: ChangeTrace,
): Promise<VenueSyncSettings> {
  const parsed = SyncInputSchema.safeParse(input)
  if (!parsed.success) throw new ProvisionError('invalid_input', z.prettifyError(parsed.error))
  const { venueId, sync } = parsed.data
  const value = JSON.stringify(sync)
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new ProvisionError(locked.refused, venueRefusalText(venueId, locked.refused))
    }
    await requireAt(tx, authority, 'venue_pos.rules', venueId)
    await tx
      .update(venues)
      .set({ settings: sql`${venues.settings} || jsonb_build_object('sync', ${value}::jsonb)` })
      .where(eq(venues.id, venueId))
    if (!isDeepStrictEqual(locked.venue.settings.sync, sync)) {
      await trace?.(tx, { venueId, what: 'sync' })
    }
    return sync
  })
}

/**
 * The venue's settings with the pause written into `publish`, next to `after_sync`, which it never
 * touches.
 */
const settingsWithPause = (
  paused: boolean,
): SQL => sql`${venues.settings} || jsonb_build_object('publish',
  (case when jsonb_typeof(${venues.settings} -> 'publish') = 'object'
    then ${venues.settings} -> 'publish' else '{}'::jsonb end)
  || jsonb_build_object('auto_paused', ${paused}::boolean))`

/**
 * Sets or clears the venue's pause of automatic publishing by itself (T76, brief S3-05): `false`
 * when somebody resumes it, or once their publish went through (the publish job, which may only
 * resume). Going back to an earlier version pauses it in its own transaction (`rollbackTo`). A
 * deleted venue is refused (`venue_archived`); the flag is written on the venue even when it
 * inherited the integration's old one, so from then on only the venue's own counts.
 */
export async function setVenueAutoPublishPaused(
  pool: DbPool,
  authority: Authority<'edit' | 'publish'>,
  venueId: string,
  paused: boolean,
  trace?: ChangeTrace,
): Promise<boolean> {
  if (!idSchema('vn').safeParse(venueId).success) {
    throw new ProvisionError('invalid_input', 'venueId must be a vn_ id')
  }
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new ProvisionError(locked.refused, venueRefusalText(venueId, locked.refused))
    }
    await requireAutoPublishing(tx, authority, venueId, paused)
    const rows = await tx
      .update(venues)
      .set({ settings: settingsWithPause(paused) })
      .where(eq(venues.id, venueId))
      .returning({ id: venues.id })
    if (rows.length > 0) await trace?.(tx, { venueId, what: 'publish' })
    return rows.length > 0
  })
}

/**
 * Pauses automatic publishing of a venue whose menu goes back to an earlier version (T76), in the
 * transaction that moves it back (`rollbackTo`): otherwise the next sync would publish the document
 * again and undo it. A venue with no till has no automatic publishing to pause, and one that is
 * paused already keeps what it has.
 */
export async function pauseAfterReturnIn(
  tx: WriteTx,
  can: Can<'publish.back'>,
  venueId: string,
): Promise<void> {
  const locked = await lockLiveVenue(tx, venueId, 'update')
  if (locked.refused !== null) {
    throw new ProvisionError(locked.refused, venueRefusalText(venueId, locked.refused))
  }
  const { venue } = locked
  requireProof(can, 'publish.back', { tenantId: venue.tenantId, venueId })
  const till = await tillSettingsOf(tx, venueId)
  if (till === null || venueAutoPublishPaused(venue.settings, till.config)) return
  await tx
    .update(venues)
    .set({ settings: settingsWithPause(true) })
    .where(eq(venues.id, venueId))
}
