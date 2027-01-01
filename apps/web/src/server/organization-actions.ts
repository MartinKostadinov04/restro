'use server'

// The organisation's name and address name (Settings › General, D84, D91): the one action behind
// both fields. The organisation IS Better Auth's `auth_organization` row (its name, and its slug
// = the first part of every guest address `/m/<organisation>/<venue>`, unique platform-wide), and
// renaming it over HTTP is switched off (`DISABLED_HTTP_PATHS` in auth.ts), so this calls the
// plugin's server API directly, like `switchOrganization` does for the active organisation.
// For those who hold `owner.rename` (owners, in their own sign-in confirmed lately), in the
// organisation the screen was drawn in. Then:
//   1. the address name is checked free before anything is changed (`organizationSlugIsFree`:
//      not another organisation's current or earlier name);
//   2. name and slug are saved together on that row (`saveOrganization`); the database refuses a
//      slug another organisation took meanwhile;
//   3. core remembers the old address name, so `o/<old>.json` redirects, and keeps the tenant
//      row's copy of the name in step (`renameTenant`); each asks for the permission again in its
//      own transaction. If either fails, the row is put back as it was: no half-renamed
//      organisation, no printed link left without its redirect;
//   4. a new address name is carried to the guest files by the worker: the organisation's index
//      and the redirect (`publish-organization-index`), every venue's table files
//      (`publish-table-tokens`) and the index of every live menu (`publish-files`). Failing to
//      queue is not a failed save: the answer says `filesQueued: false`.

import {
  type Can,
  isOrganizationSlug,
  JOB_NAMES,
  type NodeId,
  type TenantId,
  type VenueId,
} from '@restro/core'
import {
  MAX_ORGANIZATION_NAME_LENGTH,
  type OrganizationAddress,
  organizationAddress,
  organizationSlugIsFree,
  ProvisionError,
  recordOrganizationSlug,
  renameTenant,
} from '@restro/core/apply'
import { postgresCode } from '@restro/core/service'
import { authOrganization } from '@restro/db'
import { eq } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'

import { action, type Person, type Refusal } from './action'
import { getAuthDb, getPool } from './db'
import {
  DrawnOrganizationId,
  OTHER_ORGANIZATION,
  type OtherOrganization,
} from './drawn-organization'
import { enqueueJob } from './jobs'
import { logError } from './log'
import { organizationAuthorityOf, refusedPermission } from './menu-authority'
import type { UpdateOrganizationResult } from './organization-actions-result'
import { personRecord } from './restro-record'
import { listVenues } from './venues'

const UpdateOrganizationInput = z
  .strictObject({
    organizationId: DrawnOrganizationId,
    name: z.string().trim().min(1).max(MAX_ORGANIZATION_NAME_LENGTH).optional(),
    slug: z.string().refine(isOrganizationSlug).optional(),
  })
  .refine((input) => input.name !== undefined || input.slug !== undefined)

/** The database's answer when another organisation took the slug (a race with the check). */
const UNIQUE_VIOLATION = '23505'

/** True when the change was refused because another organisation holds the slug. */
function isSlugTaken(error: unknown): boolean {
  return postgresCode(error) === UNIQUE_VIOLATION
}

/**
 * Writes the organisation's row. Better Auth's own update asks the word on the membership, which
 * decides nothing any more (D212) and which Restro's team does not have (D211): the action has
 * asked for `owner.rename` already.
 */
async function saveOrganization(
  organizationId: string,
  data: { readonly name?: string; readonly slug?: string },
): Promise<void> {
  await getAuthDb()
    .update(authOrganization)
    .set({ ...data })
    .where(eq(authOrganization.id, organizationId))
}

/**
 * Brings every guest file that carries the organisation's address name up to date. Every job is
 * tried even when one fails; false when any could not be queued.
 */
async function queueAddressFiles(tenantId: string): Promise<boolean> {
  let allQueued = true
  const tenant = tenantId as TenantId
  const attempt = async (what: string, queue: () => Promise<unknown>) => {
    try {
      await queue()
    } catch (error) {
      logError(`organization_${what}_not_queued`, error)
      allQueued = false
    }
  }
  await attempt('index', () => enqueueJob(JOB_NAMES.publishOrganizationIndex, { tenantId: tenant }))
  let live: Awaited<ReturnType<typeof listVenues>> = []
  try {
    live = await listVenues(tenantId)
  } catch (error) {
    // The change is saved: not reading the venues is a late file, not a failed save.
    logError('organization_venues_not_read', error)
    allQueued = false
  }
  for (const venue of live) {
    const venueId = venue.id as VenueId
    // The table files carry the organisation's name; the venue's index and menu files do too.
    await attempt('table_files', () =>
      enqueueJob(JOB_NAMES.publishTableTokens, { tenantId: tenant, venueId, retired: [] }),
    )
    if (venue.liveMenuId !== null) {
      const menuId = venue.liveMenuId as NodeId
      await attempt('venue_files', () =>
        enqueueJob(JOB_NAMES.publishFiles, { tenantId: tenant, menuId, venueId }),
      )
    }
  }
  return allQueued
}

function refused(why: readonly Refusal[]): UpdateOrganizationResult | OtherOrganization {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  if (why.includes('other_organization')) return OTHER_ORGANIZATION
  // Signing in again is asked only of somebody it would help.
  if (why.every((reason) => reason === 'sign_in_again'))
    return { ok: false, error: 'sign_in_again' }
  return { ok: false, error: 'not_allowed' }
}

/**
 * Changes the organisation's name and/or its address name. Owners only. Either field may be sent
 * alone; sending the values it has now saves nothing. The old address name keeps working: guests
 * who open it are sent to the new one once the worker has written the redirect.
 */
export const updateOrganizationAction = action(
  {
    permission: 'owner.rename',
    input: UpdateOrganizationInput,
    organization: (input) => input.organizationId,
    refused,
    event: 'organization_update_failed',
  },
  async ({ input, can, person }) => {
    try {
      return await updateOrganization(input, can, person)
    } catch (error) {
      if (refusedPermission(error)) return refused(['not_allowed'])
      if (error instanceof ProvisionError && error.code === 'invalid_input') {
        return refused(['invalid'])
      }
      throw error
    }
  },
)

async function updateOrganization(
  { name, slug }: z.output<typeof UpdateOrganizationInput>,
  can: Can<'owner.rename'>,
  { organization, user, sessionId, signedInAt }: Person,
): Promise<UpdateOrganizationResult> {
  const pool = getPool()
  const tenantId = organization.id
  const before: OrganizationAddress | null = await organizationAddress(pool, tenantId)
  if (before === null) return { ok: false, error: 'invalid' }

  const slugChanged = slug !== undefined && slug !== before.slug
  if (slugChanged && !(await organizationSlugIsFree(pool, can, slug))) {
    return { ok: false, error: 'taken' }
  }
  const nameChanged = name !== undefined && name !== before.name
  if (nameChanged || slugChanged) {
    try {
      await saveOrganization(tenantId, {
        ...(nameChanged ? { name } : {}),
        ...(slugChanged ? { slug } : {}),
      })
    } catch (error) {
      if (isSlugTaken(error)) return { ok: false, error: 'taken' }
      throw error
    }
  }

  // One line in the Log for the save, whichever of the two changed.
  const signIn = { tenantId, userId: user.id, sessionId }
  const { trace } = await personRecord(signIn)
  try {
    const authority = await organizationAuthorityOf({ ...signIn, signedInAt })
    if (slugChanged) {
      const recorded = await recordOrganizationSlug(pool, authority, before.slug, trace)
      if (!recorded.ok) throw new Error(`the old address name was not recorded: ${recorded.reason}`)
    }
    // The tenant row's copy follows the name (also repairs one that fell behind).
    if (name !== undefined) {
      await renameTenant(pool, authority, name, nameChanged && !slugChanged ? trace : undefined)
    }
  } catch (error) {
    // The row is saved already: put it back, so no address changes without its redirect.
    if (nameChanged || slugChanged) {
      await saveOrganization(tenantId, { name: before.name, slug: before.slug }).catch(
        (revertError: unknown) => logError('organization_update_not_reverted', revertError),
      )
    }
    throw error
  }

  const filesQueued = slugChanged ? await queueAddressFiles(tenantId) : true
  revalidatePath('/', 'layout')
  return {
    ok: true,
    name: name ?? before.name,
    slug: slug ?? before.slug,
    filesQueued,
  }
}
