'use server'

// Adding a venue to the organisation (CF-01, D64; two steps since D85): the first production path
// that creates one.
// Every action here is made with `action()`: Zod first, then the person's organisation (never the
// request's), then the one permission the action names, which a shared tablet never holds for
// these (RR-84), then core's writers (rule 1: no SQL here). The source is fixed here for good
// (D87): a connected POS instance and one of its venues, or by hand.
//   - From a POS nothing is typed: the name is the POS venue's, the address is made from it
//     (`addVenueFromTillVenue` makes the venue, its menu and the link in one transaction), the
//     main language is the instance's. The languages then follow the next reads (D77).
//   - By hand: name, address name and languages come from the form (`provisionVenue` and
//     `provisionMenu`). The address name is the venue part of `/m/<organisation>/<venue>` (D84).
// `renameVenueSlugAction` changes the address name later; the old one keeps redirecting.
import {
  type Can,
  idSchema,
  isVenueSlug,
  JOB_NAMES,
  LOCALES,
  LocaleSchema,
  MAX_RETIRED_TOKENS,
  menuPath,
  NEW_VENUE_MODULES,
  type TenantId,
  type VenueId,
} from '@restro/core'
import {
  type Authority,
  addVenueFromTillVenue,
  archiveVenue,
  CardPaymentOpenError,
  type ChangeTrace,
  MAX_VENUE_NAME_LENGTH,
  ProvisionError,
  provisionMenu,
  provisionVenue,
  renameVenue,
  renameVenueSlug,
  restoreVenue,
  unpublishVenue,
} from '@restro/core/apply'
import { openCardPayment } from '@restro/core/service'
import { withTenant } from '@restro/db'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { suggestSlug } from '@/lib/slug'
import { action, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { requireTenant } from '@/server/session'

import { getPool } from './db'
import {
  DrawnOrganizationId,
  OTHER_ORGANIZATION,
  type OtherOrganization,
} from './drawn-organization'
import { enqueueJob } from './jobs'
import { logError, logInfo } from './log'
import { organizationAuthorityOf, placeAuthorityOf, refusedPermission } from './menu-authority'
import { menuOfVenue } from './publish/load'
import { personRecord } from './restro-record'
import { getVenueInAnyState, listNewVenueSources, loadTillVenueToAdd } from './venues'
import {
  type CreateVenueResult,
  type DeleteVenueResult,
  NEW_VENUE_CURRENCY,
  NEW_VENUE_TIMEZONE,
  type NewVenueSourcesResult,
  type PurgeVenueResult,
  type RenameVenueResult,
  type RenameVenueSlugResult,
  type RestoreVenueResult,
  type UnpublishVenueResult,
} from './venues-result'

const CreateVenueSource = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('instance'),
    integrationId: idSchema('in'),
    bid: z.int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal('hand') }),
])

const CreateVenueLanguages = z
  .strictObject({
    main: LocaleSchema,
    enabled: z.array(LocaleSchema).min(1).max(LOCALES.length),
  })
  .refine(
    (languages) =>
      new Set(languages.enabled).size === languages.enabled.length &&
      languages.enabled.includes(languages.main),
    'the main language must be one of the chosen languages, each at most once',
  )

const CreateVenueInput = z
  .strictObject({
    organizationId: DrawnOrganizationId,
    source: CreateVenueSource,
    name: z.string().trim().min(1).max(MAX_VENUE_NAME_LENGTH).optional(),
    slug: z.string().refine(isVenueSlug).optional(),
    languages: CreateVenueLanguages.optional(),
  })
  .refine(
    (input) =>
      input.source.kind === 'hand'
        ? input.name !== undefined && input.slug !== undefined && input.languages !== undefined
        : input.name === undefined && input.slug === undefined && input.languages === undefined,
    'a hand-made venue needs a name, an address name and languages; one made from a POS takes none of them',
  )

type CreateVenueData = z.output<typeof CreateVenueInput>

/** What stands between a person and a change here, as the dialogs word it. */
const refusedFor = (why: readonly Refusal[]) => {
  if (why.includes('failed')) return { ok: false, error: 'failed' } as const
  if (why.includes('invalid') || why.includes('other_organization')) {
    return { ok: false, error: 'invalid' } as const
  }
  const permitted = !why.includes('not_allowed') && !why.includes('own_sign_in_required')
  if (permitted && why.includes('sign_in_again')) {
    return { ok: false, error: 'sign_in_again' } as const
  }
  // A venue that is not this organisation's looks like one that does not exist.
  if (permitted && why.includes('venue_missing')) return { ok: false, error: 'invalid' } as const
  return { ok: false, error: 'not_allowed' } as const
}

/**
 * As `refusedFor`, for an action that asks at a venue and has its own answer for a deleted one: a
 * deleted venue gives nobody a permission, so the door refuses before the writer can say so.
 */
const refusedAtVenue = <Deleted extends 'venue_archived' | 'failed'>(
  deleted: Deleted,
  why: readonly Refusal[],
  venueId: string | undefined,
) => {
  const answer = refusedFor(why)
  const unknown = answer.error === 'invalid' && why.includes('venue_missing')
  // Only this case needs a read, so every other refusal is answered at once.
  if (!unknown || venueId === undefined) return answer
  return requireTenant().then(async ({ organization }) => {
    const venue = await getVenueInAnyState(organization.id, venueId)
    if (venue === null || venue.archivedAt === null) return answer
    return { ok: false, error: deleted } as const
  })
}

/** The dialog's list is the person's organisation's; it says which one it was opened in. */
const NewVenueSourcesInput = z.strictObject({ organizationId: DrawnOrganizationId })

/** Another address name to try when the one made from a POS venue's name is taken (-2, -3, …). */
const MAX_ADDRESS_ATTEMPTS = 20

/** A hand-made venue and its empty menu; the address name is the person's. */
async function createByHand(
  authority: Authority<'edit'>,
  data: CreateVenueData,
  trace: ChangeTrace | undefined,
): Promise<CreateVenueResult> {
  const { name, slug, languages } = data
  if (name === undefined || slug === undefined || languages === undefined) {
    return { ok: false, error: 'invalid' }
  }
  const pool = getPool()
  const venue = await provisionVenue(
    pool,
    authority,
    {
      name,
      slug,
      timezone: NEW_VENUE_TIMEZONE,
      currency: NEW_VENUE_CURRENCY,
      defaultLocale: languages.main,
      enabledLocales: languages.enabled,
      // A new venue starts with the menu only (D155); its modules are switched on in Settings.
      modules: NEW_VENUE_MODULES,
    },
    trace,
  )
  try {
    await provisionMenu(pool, authority, venue.id)
  } catch (error) {
    // The venue exists and a retry would make a second one. The composer offers "Create the
    // menu" on a venue without one, so send the person there.
    logError('venue_menu_create_failed', error)
  }
  return { ok: true, venueId: venue.id }
}

/** The proof of a read for adding a venue, or null for somebody who may not add one. */
function toAddVenues(authority: Authority<'edit'>): Promise<Can<'venues.create'> | null> {
  return withTenant(getPool(), authority.tenantId, (tx) =>
    authority.can(tx, 'venues.create', { venueId: null }),
  )
}

/**
 * A venue made from a venue of a connected POS instance (D85): its name, its address name made
 * from that name (the next free one when it is taken: nothing is typed), its main language the
 * instance's; the languages the POS offers join it after the next read. The venue, its menu and
 * the link are one transaction, so a POS venue that got linked meanwhile (`link_taken`) leaves
 * nothing behind.
 */
async function createFromTillVenue(
  authority: Authority<'edit'>,
  source: { readonly integrationId: string; readonly bid: number },
  trace: ChangeTrace | undefined,
): Promise<CreateVenueResult> {
  const pool = getPool()
  const can = await toAddVenues(authority)
  if (can === null) return { ok: false, error: 'not_allowed' }
  const till = await loadTillVenueToAdd(pool, can, source.integrationId, source.bid)
  if (till === null) return { ok: false, error: 'invalid' }
  if (till.linked) return { ok: false, error: 'link_taken' }
  const name = Array.from(till.name.trim()).slice(0, MAX_VENUE_NAME_LENGTH).join('').trim()
  const base = suggestSlug(name) || 'venue'
  for (let attempt = 1; attempt <= MAX_ADDRESS_ATTEMPTS; attempt += 1) {
    try {
      const added = await addVenueFromTillVenue(
        pool,
        authority,
        source.integrationId,
        source.bid,
        {
          name,
          slug: attempt === 1 ? base : `${base}-${attempt}`,
          timezone: NEW_VENUE_TIMEZONE,
          currency: NEW_VENUE_CURRENCY,
          defaultLocale: till.defaultLocale,
          enabledLocales: [till.defaultLocale],
          modules: NEW_VENUE_MODULES,
        },
        trace,
      )
      if (!added.ok) {
        return { ok: false, error: added.error === 'link_taken' ? 'link_taken' : 'invalid' }
      }
      return { ok: true, venueId: added.venue.id }
    } catch (error) {
      // The transaction was rolled back: try the next name.
      if (error instanceof ProvisionError && error.code === 'slug_taken') continue
      throw error
    }
  }
  return { ok: false, error: 'taken' }
}

/**
 * Creates a venue and its (empty) menu for the signed-in person's organisation, from a connected
 * POS instance's venue or by hand (D85), and answers with the venue's id; the dialog then opens
 * it. Asks `venues.create`. A venue made from a POS takes no name, address name or languages:
 * sending them is refused.
 */
export const createVenueAction = action(
  {
    permission: 'venues.create',
    input: CreateVenueInput,
    organization: (input) => input.organizationId,
    refused: (why) =>
      why.includes('other_organization')
        ? OTHER_ORGANIZATION
        : (refusedFor(why) as CreateVenueResult),
    event: 'venue_create_failed',
  },
  async ({
    input: data,
    person: { organization, user, sessionId, signedInAt },
  }): Promise<CreateVenueResult | OtherOrganization> => {
    try {
      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { trace } = await personRecord(signIn)
      const authority = await organizationAuthorityOf({ ...signIn, signedInAt })
      const { source } = data
      const created =
        source.kind === 'instance'
          ? await createFromTillVenue(authority, source, trace)
          : await createByHand(authority, data, trace)
      if (created.ok) revalidatePath('/venues')
      return created
    } catch (error) {
      // redirect() and notFound() are control flow, not failures.
      if (error instanceof Error && 'digest' in error) throw error
      if (error instanceof ProvisionError) {
        if (error.code === 'invalid_input') return { ok: false, error: 'invalid' }
        if (error.code === 'slug_taken') return { ok: false, error: 'taken' }
      }
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      logError('venue_create_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

/**
 * What the New venue dialog lists when it opens (D85): the organisation's active POS instances
 * with their venues, and the organisation's address name for the preview. Asks
 * `venues.create`, as creating one does.
 */
export const loadNewVenueSourcesAction = action(
  {
    permission: 'venues.create',
    input: NewVenueSourcesInput,
    organization: (input) => input.organizationId,
    refused: (why) =>
      why.includes('other_organization')
        ? OTHER_ORGANIZATION
        : (refusedFor(why) as NewVenueSourcesResult),
    event: 'venue_sources_failed',
  },
  async ({
    person: { organization, user, sessionId, signedInAt },
  }): Promise<NewVenueSourcesResult> => {
    try {
      const signIn = { tenantId: organization.id, userId: user.id, sessionId, signedInAt }
      const can = await toAddVenues(await organizationAuthorityOf(signIn))
      if (can === null) return { ok: false, error: 'not_allowed' }
      return { ok: true, sources: await listNewVenueSources(getPool(), can) }
    } catch (error) {
      // redirect() and notFound() are control flow, not failures.
      if (error instanceof Error && 'digest' in error) throw error
      logError('venue_sources_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

const RenameVenueSlugInput = z.strictObject({
  venueId: idSchema('vn'),
  slug: z.string().refine(isVenueSlug),
})

/**
 * Changes the readable part of a venue's public address (D68). Asks `venue.name`. The public
 * code stays, so old links, printed codes and shared addresses keep opening the menu; the guest
 * page shows the new slug once the published files carry it. The files are brought up to date by
 * the worker: the venue index `v/<code>.json` (`publish-files`, only if something is published)
 * and the table files `t/<token>.json` (`publish-table-tokens`). Failing to queue them is not a
 * failed rename: it is saved, the answer says `filesQueued: false`, and the next publish repairs
 * the index.
 */
export const renameVenueSlugAction = action(
  {
    permission: 'venue.name',
    input: RenameVenueSlugInput,
    venue: (input) => input.venueId,
    // The dialog has no words for a deleted venue: it says the address could not be changed.
    refused: (why, _detail, venueId) =>
      refusedAtVenue('failed', why, venueId) as RenameVenueSlugResult,
    event: 'venue_slug_rename_failed',
  },
  async ({
    input: { venueId, slug },
    person: { organization, user, sessionId, signedInAt },
  }): Promise<RenameVenueSlugResult> => {
    try {
      const pool = getPool()
      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { trace } = await personRecord(signIn)
      const renamed = await renameVenueSlug(
        pool,
        await placeAuthorityOf({ ...signIn, venueId, signedInAt }),
        venueId,
        slug,
        trace,
      )

      let filesQueued = true
      try {
        const tenantId = organization.id as TenantId
        const menuId = await menuOfVenue(pool, organization.id, venueId)
        if (menuId !== null) {
          await enqueueJob(JOB_NAMES.publishFiles, { tenantId, menuId, venueId })
        }
        await enqueueJob(JOB_NAMES.publishTableTokens, {
          tenantId,
          venueId: venueId as VenueId,
          retired: [],
        })
      } catch (error) {
        logError('venue_slug_files_not_queued', error)
        filesQueued = false
      }

      revalidatePath('/venues')
      revalidateVenueScreens(venueId)
      return {
        ok: true,
        slug: renamed.slug,
        path: menuPath({ slug: renamed.slug, publicId: renamed.publicId }),
        filesQueued,
      }
    } catch (error) {
      // redirect() and notFound() are control flow, not failures.
      if (error instanceof Error && 'digest' in error) throw error
      if (error instanceof ProvisionError) {
        // Not one of this organisation's venues looks the same as one that does not exist.
        if (error.code === 'invalid_input' || error.code === 'venue_missing') {
          return { ok: false, error: 'invalid' }
        }
        if (error.code === 'slug_taken') return { ok: false, error: 'taken' }
      }
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      logError('venue_slug_rename_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

// --- rename, delete, restore (CF-18, D76) ----------------------------------------------------
//
// Made as the actions above are: Zod first, then the person's organisation (never the request's),
// then the action's permission, then core's writer. The venue checks live in core (`lockLiveVenue`) and in the worker's jobs; the sign-in gate (`proxy.ts`) stays a
// cookie check. All three revalidate the layout, so the sidebar follows at once.

const RenameVenueInput = z.strictObject({
  venueId: idSchema('vn'),
  name: z.string().trim().min(1).max(MAX_VENUE_NAME_LENGTH),
})

/**
 * Changes a venue's name (`venue.name`). The name reaches guests with the next publish, so
 * nothing is queued here.
 */
export const renameVenueAction = action(
  {
    permission: 'venue.name',
    input: RenameVenueInput,
    venue: (input) => input.venueId,
    refused: (why, _detail, venueId) =>
      refusedAtVenue('venue_archived', why, venueId) as RenameVenueResult,
    event: 'venue_rename_failed',
  },
  async ({
    input: { venueId, name },
    person: { organization, user, sessionId, signedInAt },
  }): Promise<RenameVenueResult> => {
    try {
      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { trace } = await personRecord(signIn)
      const renamed = await renameVenue(
        getPool(),
        await placeAuthorityOf({ ...signIn, venueId, signedInAt }),
        venueId,
        name,
        trace,
      )
      revalidatePath('/', 'layout')
      return { ok: true, name: renamed.name, changed: renamed.changed }
    } catch (error) {
      // redirect() and notFound() are control flow, not failures.
      if (error instanceof Error && 'digest' in error) throw error
      if (error instanceof ProvisionError) {
        if (error.code === 'venue_archived') return { ok: false, error: 'venue_archived' }
        // Not one of this organisation's venues looks the same as one that does not exist.
        if (error.code === 'invalid_input' || error.code === 'venue_missing') {
          return { ok: false, error: 'invalid' }
        }
      }
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      logError('venue_rename_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

const DeleteVenueInput = z.strictObject({
  venueId: idSchema('vn'),
  /** The venue's name as the person typed it; checked here against the stored name. */
  confirmName: z.string().max(400),
})

/**
 * Deletes a venue: it is archived, nothing is erased (D76). Asks `owner.venue_delete`, and the server itself
 * checks that `confirmName` (trimmed) is the venue's name, whatever the dialog did. After the
 * commit the worker is asked to take the venue's guest files out: the venue index (publish-files),
 * the table files (publish-table-tokens, with the codes the deletion reported, since the till
 * link that found them is gone) and the song queue file, which holds guests' names
 * (publish-song-queue, #1111). Failing to queue is logged and said (`filesQueued: false`): the
 * venue is deleted all the same, and the worker's withdraw run (publish-withdraw-tick, at its
 * start and every hour) takes the files out instead (#819).
 */
export const deleteVenueAction = action(
  {
    permission: 'owner.venue_delete',
    input: DeleteVenueInput,
    refused: (why) => refusedFor(why) as DeleteVenueResult,
    event: 'venue_delete_failed',
  },
  async ({
    input: { venueId, confirmName },
    person: { organization, user, sessionId, signedInAt },
  }): Promise<DeleteVenueResult> => {
    try {
      const pool = getPool()
      const venue = await getVenueInAnyState(organization.id, venueId)
      if (venue === null) return { ok: false, error: 'invalid' }
      if (venue.archivedAt !== null) return { ok: false, error: 'venue_archived' }
      if (confirmName.trim() !== venue.name) return { ok: false, error: 'name_mismatch' }

      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { actor, trace } = await personRecord(signIn)
      const archived = await archiveVenue(
        pool,
        await organizationAuthorityOf({ ...signIn, signedInAt }),
        venueId,
        { openCardPayment },
        trace,
      )
      // A deleted venue's Log can no longer be opened, so the server's log says who did it too.
      if (actor.startsWith('operator:')) {
        logInfo('venue_delete_by_restro_team', { actor, tenantId: organization.id, venueId })
      }

      let filesQueued = true
      try {
        const tenantId = organization.id as TenantId
        const menuId = await menuOfVenue(pool, organization.id, venueId)
        if (menuId !== null) {
          await enqueueJob(JOB_NAMES.publishFiles, {
            tenantId,
            menuId,
            venueId: venueId as VenueId,
          })
        }
        // The codes go in batches the job accepts; at least one job, so the venue's own state is
        // looked at even when it had no table codes.
        const tokens = [...archived.tableTokens]
        do {
          await enqueueJob(JOB_NAMES.publishTableTokens, {
            tenantId,
            venueId: venueId as VenueId,
            retired: tokens.splice(0, MAX_RETIRED_TOKENS),
          })
        } while (tokens.length > 0)
        await enqueueJob(JOB_NAMES.publishSongQueue, { tenantId, venueId: venueId as VenueId })
      } catch (error) {
        logError('venue_delete_files_not_queued', error)
        filesQueued = false
      }

      revalidatePath('/', 'layout')
      return { ok: true, filesQueued }
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      if (error instanceof CardPaymentOpenError) {
        return { ok: false, error: 'card_payment_open', open: error.open }
      }
      if (error instanceof ProvisionError) {
        if (error.code === 'venue_archived') return { ok: false, error: 'venue_archived' }
        if (error.code === 'invalid_input' || error.code === 'venue_missing') {
          return { ok: false, error: 'invalid' }
        }
      }
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      logError('venue_delete_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

const RestoreVenueInput = z.strictObject({ venueId: idSchema('vn') })

/**
 * Brings a deleted venue back (`owner.venue_delete`). It comes back unpublished (D86), with the till venue
 * it served linked again when that is still free (adjustments V1; `till_taken` names the venue
 * that holds it now, and nothing changes); its public code and table codes are the ones it had,
 * and the publish brings them back to guests, so no file job is queued here.
 */
export const restoreVenueAction = action(
  {
    permission: 'owner.venue_delete',
    // Asks less than deleting: nothing is lost by it.
    act: 'venue.restore',
    input: RestoreVenueInput,
    refused: (why) => refusedFor(why) as RestoreVenueResult,
    event: 'venue_restore_failed',
  },
  async ({
    input: { venueId },
    person: { organization, user, sessionId, signedInAt },
  }): Promise<RestoreVenueResult> => {
    try {
      const venue = await getVenueInAnyState(organization.id, venueId)
      if (venue === null) return { ok: false, error: 'invalid' }
      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { trace } = await personRecord(signIn)
      const restored = await restoreVenue(
        getPool(),
        await organizationAuthorityOf({ ...signIn, signedInAt }),
        venueId,
        trace,
      )

      revalidatePath('/', 'layout')
      return { ok: true, name: venue.name, relinked: restored.relinked }
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      if (error instanceof ProvisionError) {
        if (error.code === 'invalid_input' || error.code === 'venue_missing') {
          return { ok: false, error: 'invalid' }
        }
        if (error.code === 'till_taken') {
          return { ok: false, error: 'till_taken', holder: error.details.holder ?? '' }
        }
      }
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      logError('venue_restore_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

const UnpublishVenueInput = z.strictObject({ venueId: idSchema('vn') })

/**
 * Takes a venue off guests' phones (D86: back to Draft). Asks `venue.offline`. Nothing is
 * deleted: the next publish of any of its menus brings it back. The worker withdraws its guest
 * files: the venue index and its place in the organisation's index (`publish-files`, for its
 * live menu) and the table files (`publish-table-tokens`).
 */
export const unpublishVenueAction = action(
  {
    permission: 'venue.offline',
    input: UnpublishVenueInput,
    venue: (input) => input.venueId,
    refused: (why, _detail, venueId) =>
      refusedAtVenue('venue_archived', why, venueId) as UnpublishVenueResult,
    event: 'venue_unpublish_failed',
  },
  async ({
    input: { venueId },
    person: { organization, user, sessionId, signedInAt },
  }): Promise<UnpublishVenueResult> => {
    try {
      const pool = getPool()
      const venue = await getVenueInAnyState(organization.id, venueId)
      if (venue === null) return { ok: false, error: 'invalid' }
      if (venue.archivedAt !== null) return { ok: false, error: 'venue_archived' }
      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { trace } = await personRecord(signIn)
      const unpublished = await unpublishVenue(
        pool,
        await placeAuthorityOf({ ...signIn, venueId, signedInAt }),
        venueId,
        trace,
      )

      let filesQueued = true
      try {
        const tenantId = organization.id as TenantId
        const menuId = await menuOfVenue(pool, organization.id, venueId)
        if (menuId !== null) {
          await enqueueJob(JOB_NAMES.publishFiles, {
            tenantId,
            menuId,
            venueId: venueId as VenueId,
          })
        } else {
          await enqueueJob(JOB_NAMES.publishOrganizationIndex, { tenantId })
        }
        // The table files go too (D86): the job withdraws the codes the writer reported.
        await enqueueJob(JOB_NAMES.publishTableTokens, {
          tenantId,
          venueId: venueId as VenueId,
          retired: [...unpublished.tableTokens],
        })
      } catch (error) {
        logError('venue_unpublish_files_not_queued', error)
        filesQueued = false
      }

      revalidatePath('/', 'layout')
      return { ok: true, name: venue.name, filesQueued }
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      if (error instanceof ProvisionError) {
        if (error.code === 'venue_archived') return { ok: false, error: 'venue_archived' }
        if (error.code === 'invalid_input' || error.code === 'venue_missing') {
          return { ok: false, error: 'invalid' }
        }
      }
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      logError('venue_unpublish_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)

const PurgeVenueInput = z.strictObject({
  venueId: idSchema('vn'),
  confirmName: z.string().max(MAX_VENUE_NAME_LENGTH + 10),
})

/**
 * "Delete permanently" (D83): queues the purge of a venue that is in the bin, for somebody who
 * holds `owner.venue_delete` and typed its name. The web app erases nothing itself (the app role cannot delete venue data);
 * the worker's purge job does, through its own role, and tombstones the public code and the
 * table tokens. Without this, the daily purge erases the venue 30 days after its deletion.
 *
 * A purge takes the venue's Log with it, so a line there would say nothing. When Restro's team asks
 * for one (D211), the server's own log keeps who, which organisation and which venue, as ids.
 */
export const purgeVenueAction = action(
  {
    permission: 'owner.venue_delete',
    input: PurgeVenueInput,
    refused: (why) => refusedFor(why) as PurgeVenueResult,
    event: 'venue_purge_failed',
  },
  async ({
    input: { venueId, confirmName },
    person: { organization, user, sessionId },
  }): Promise<PurgeVenueResult> => {
    try {
      const venue = await getVenueInAnyState(organization.id, venueId)
      if (venue === null) return { ok: false, error: 'invalid' }
      if (venue.archivedAt === null) return { ok: false, error: 'not_deleted' }
      if (confirmName.trim() !== venue.name) return { ok: false, error: 'name_mismatch' }
      const { actor } = await personRecord({
        tenantId: organization.id,
        userId: user.id,
        sessionId,
      })
      let queued = true
      try {
        await enqueueJob(JOB_NAMES.purgeVenue, {
          tenantId: organization.id as TenantId,
          venueId: venueId as VenueId,
        })
        if (actor.startsWith('operator:')) {
          logInfo('venue_purge_by_restro_team', { actor, tenantId: organization.id, venueId })
        }
      } catch (error) {
        logError('venue_purge_not_queued', error)
        queued = false
      }
      revalidatePath('/', 'layout')
      return { ok: true, name: venue.name, queued }
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      logError('venue_purge_failed', error)
      return { ok: false, error: 'failed' }
    }
  },
)
