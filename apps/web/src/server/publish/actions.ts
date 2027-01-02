'use server'

// The publish server actions (briefs S3-01b and S3-05): thin wrappers over service.ts. Each names
// the permission it needs (D212); the venue page's Publish bar, its warnings and Settings › Publish
// and › Versioning are built on them.
import { AFTER_SYNC_MODES, idSchema, VenueSyncSettingsSchema } from '@restro/core'
import { z } from 'zod'
import { action, type Person, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { getPool } from '../db'
import { enqueueJob, enqueueJobIn } from '../jobs'
import { placeAuthorityOf, type SignInAt } from '../menu-authority'
import { personRecord } from '../restro-record'
import { mayOpenVenueScreen, venuePersonOf } from '../venue-viewer'
import {
  approveHeld,
  type PreviewResult,
  type PublishActionResult,
  type PublishScope,
  type PublishServices,
  previewDraft,
  publishNow,
  rejectHeldPublish,
  resumeAutoPublish,
  rollback,
  saveAutomation,
} from './service'

const venueIdSchema = idSchema('vn')
const OfMenu = z.strictObject({ venueId: venueIdSchema, menuId: z.string().optional() })
const OfSnapshot = z.strictObject({ venueId: venueIdSchema, snapshotId: z.string() })
const AutomationSchema = z.strictObject({
  venueId: venueIdSchema,
  sync: VenueSyncSettingsSchema,
  afterSync: z.enum(AFTER_SYNC_MODES),
})

const venueOf = (input: { readonly venueId: string }) => input.venueId

function refused(why: readonly Refusal[]): PublishActionResult {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  if (why.every((reason) => reason === 'venue_missing')) return { ok: false, error: 'not_found' }
  return { ok: false, error: 'not_allowed' }
}

const EVENT = 'publish_action_failed'

async function scopeOf(
  venueId: `vn_${string}`,
  person: Person,
): Promise<{ scope: PublishScope; services: PublishServices }> {
  const { organization, user, sessionId, signedInAt, facts } = person
  const signIn: SignInAt = {
    tenantId: organization.id,
    userId: user.id,
    sessionId,
    facts,
    venueId,
  }
  return {
    scope: {
      pool: getPool(),
      tenantId: organization.id,
      venueId,
      trace: (await personRecord(signIn)).trace,
      // The action's own permission has been asked; core asks it again where it writes.
      canPublish: true,
      authority: await placeAuthorityOf({ ...signIn, signedInAt }),
    },
    services: { enqueue: enqueueJob, enqueueIn: enqueueJobIn },
  }
}

/** Runs one action that changes something; the tab is refreshed when it worked. */
async function perform(
  venueId: `vn_${string}`,
  person: Person,
  run: (scope: PublishScope, services: PublishServices) => Promise<PublishActionResult>,
): Promise<PublishActionResult> {
  const { scope, services } = await scopeOf(venueId, person)
  const result = await run(scope, services)
  if (result.ok) revalidateVenueScreens(venueId)
  return result
}

/**
 * Queues a manual publish of one of this venue's menus: `menuId`, else the live one. A menu that
 * is not live is published as that menu; it does not become live.
 */
export const publishNowAction = action(
  { permission: 'publish.now', input: OfMenu, venue: venueOf, refused, event: EVENT },
  async ({ input, person }) =>
    perform(input.venueId, person, (scope, services) => publishNow(scope, services, input.menuId)),
)

/** Queues the approval of the publish V11 held. */
export const approveHeldAction = action(
  { permission: 'publish.held', input: OfSnapshot, venue: venueOf, refused, event: EVENT },
  async ({ input, person }) =>
    perform(input.venueId, person, (scope, services) =>
      approveHeld(scope, services, input.snapshotId),
    ),
)

/** Turns down the held publish. */
export const rejectHeldAction = action(
  { permission: 'publish.held', input: OfSnapshot, venue: venueOf, refused, event: EVENT },
  async ({ input, person, access }) => {
    const state = access.check('publish.see', { venueId: input.venueId })
    if (state === null) return refused(['not_allowed'])
    return perform(input.venueId, person, (scope) =>
      rejectHeldPublish(scope, state, input.snapshotId),
    )
  },
)

/** Moves this venue's menu back to an earlier published snapshot. */
export const rollbackAction = action(
  { permission: 'publish.back', input: OfSnapshot, venue: venueOf, refused, event: EVENT },
  async ({ input, person }) =>
    perform(input.venueId, person, (scope, services) =>
      rollback(scope, services, input.snapshotId),
    ),
)

/**
 * Saves the venue's Automation settings (Settings › Publish, D82, D96): the sync mode with its
 * schedule, and whether a sync publishes by itself.
 */
export const saveAutomationAction = action(
  { permission: 'publish.auto', input: AutomationSchema, venue: venueOf, refused, event: EVENT },
  async ({ input: { venueId, sync, afterSync }, person }) =>
    perform(venueId, person, (scope) => saveAutomation(scope, { sync, afterSync })),
)

/** "Resume automatic publishing" after a return, without publishing. */
export const resumeAutoPublishAction = action(
  {
    permission: 'publish.auto',
    input: venueIdSchema,
    venue: (input: string) => input,
    refused,
    event: EVENT,
  },
  async ({ input: venueId, person }) =>
    perform(venueId, person, (scope) => resumeAutoPublish(scope)),
)

/**
 * The draft snapshot of a menu (`menuId`, else the live one) for the preview (whoever opens the
 * venue's Studio, D157): built in memory, nothing written.
 */
export const previewDraftAction = action(
  {
    permission: 'menu.see',
    input: OfMenu,
    venue: venueOf,
    refused: (): PreviewResult => ({ ok: false, error: 'failed' }),
    event: EVENT,
  },
  async ({ input, person, can }): Promise<PreviewResult> => {
    if (!(await mayOpenVenueScreen(venuePersonOf(person), input.venueId, 'studio'))) {
      return { ok: false, error: 'failed' }
    }
    const { scope } = await scopeOf(input.venueId, person)
    return previewDraft(scope, can, input.menuId)
  },
)
