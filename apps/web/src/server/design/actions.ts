'use server'

// The Design page's server action (D129): a thin wrapper over service.ts. It checks who is asking
// (`requireTenant`: the tenant is the person's organisation, never the request's), that their role
// may change the design (owners and admins), that the device is their own, that the venue is theirs,
// checks the input with Zod and calls the service, which writes through `setDesign` in core/apply
// with the person as the actor. A change reaches guests with the next publish, like any hand edit.

import {
  DesignContentSchema,
  idSchema,
  type PersonActor,
  PremadeStyleIdSchema,
  SavedStyleNameSchema,
  StyleStatusSchema,
  StyleValuesSchema,
} from '@restro/core'
import type { Authority } from '@restro/core/apply'
import { z } from 'zod'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getAssetStore } from '../assets'
import { getPool } from '../db'
import {
  DrawnOrganizationId,
  OTHER_ORGANIZATION,
  type OtherOrganization,
} from '../drawn-organization'
import { logError } from '../log'
import { menuAuthorityOf, refusedPermission, stylesAuthorityOf } from '../menu-authority'
import { personRecord } from '../restro-record'
import { canManageIntegration } from '../roles'
import { requireTenant } from '../session'
import { onSharedDevice } from '../staff/shared-device'
import { getVenue } from '../venues'
import { type DesignSaveResult, saveDesign } from './service'
import { type StyleSaveResult, saveStyle, setStyleStatus } from './styles'

const DesignInput = z.strictObject({
  venueId: idSchema('vn'),
  /** The revision the page loaded; another save since then refuses this one. */
  expectedRevision: z.int().min(0),
  /** The WHOLE design: Done never saves a part of one. */
  design: DesignContentSchema,
})

/** Saves the venue's whole design (Done on the Design page). */
export async function saveDesignAction(input: unknown): Promise<DesignSaveResult> {
  const parsed = DesignInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  try {
    const { organization, sessionId, user } = await requireTenant()
    if (!canManageIntegration(organization.role)) return { ok: false, error: 'forbidden' }
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) {
      return { ok: false, error: 'forbidden' }
    }
    const venue = await getVenue(organization.id, parsed.data.venueId)
    if (!venue) return { ok: false, error: 'not_found' }
    const signIn = { tenantId: organization.id, userId: user.id, sessionId, venueId: venue.id }
    const { actor } = await personRecord(signIn)
    const result = await saveDesign(
      getPool(),
      organization.id,
      { ...parsed.data, actor },
      await menuAuthorityOf(signIn),
      { store: getAssetStore, role: organization.role },
    )
    if (result.ok) {
      // The venue's address and every screen under it, the Design page too.
      revalidateVenueScreens(venue.id)
    }
    return result
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return { ok: false, error: 'forbidden' }
    logError('design_save_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/**
 * The organisation's saved Styles (D129, My styles). They belong to the organisation, not to a
 * venue, so these two take no venue; the checks are the design save's: the person's organisation,
 * a role that may change the design, and their own device, never a shared tablet.
 */
const StyleInput = z.strictObject({
  organizationId: DrawnOrganizationId,
  /** Null saves a new Style; an id replaces the name and values of that one. */
  styleId: idSchema('ds').nullable(),
  name: SavedStyleNameSchema,
  /** The premade Style the values came from. */
  style: PremadeStyleIdSchema,
  values: StyleValuesSchema,
})

const StyleStatusInput = z.strictObject({
  styleId: idSchema('ds'),
  status: StyleStatusSchema,
})

/** Saves a Style of the organisation: "Save this look as a style", or "Update with this design". */
export async function saveStyleAction(
  input: unknown,
): Promise<StyleSaveResult | OtherOrganization> {
  const parsed = StyleInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { organizationId, ...style } = parsed.data
  return runStyleWrite(
    (tenantId, actor, authority) => saveStyle(getPool(), tenantId, { ...style, actor }, authority),
    organizationId,
  )
}

/** Removes a Style of the organisation ("Delete style"), or puts it back (the toast's Undo). */
export async function setStyleStatusAction(input: unknown): Promise<StyleSaveResult> {
  const parsed = StyleStatusInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  return runStyleWrite((tenantId, actor, authority) =>
    setStyleStatus(getPool(), tenantId, { ...parsed.data, actor }, authority),
  )
}

type StyleWrite = (
  tenantId: string,
  actor: PersonActor,
  authority: Authority<'edit'>,
) => Promise<StyleSaveResult>

/**
 * The checks both Style writes share; a new or updated Style also says which organisation it was
 * drawn in. Nothing is revalidated: the list is read by the Design page
 * itself, which refreshes after a write, and the Styles of the organisation's other venues are only
 * read when one of their pages is opened.
 */
async function runStyleWrite(write: StyleWrite): Promise<StyleSaveResult>
async function runStyleWrite(
  write: StyleWrite,
  drawnIn: string,
): Promise<StyleSaveResult | OtherOrganization>
async function runStyleWrite(
  write: StyleWrite,
  drawnIn?: string,
): Promise<StyleSaveResult | OtherOrganization> {
  try {
    const { organization, sessionId, user } = await requireTenant()
    if (drawnIn !== undefined && drawnIn !== organization.id) return OTHER_ORGANIZATION
    if (!canManageIntegration(organization.role)) return { ok: false, error: 'forbidden' }
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) {
      return { ok: false, error: 'forbidden' }
    }
    const signIn = { tenantId: organization.id, userId: user.id, sessionId }
    const { actor } = await personRecord(signIn)
    return await write(organization.id, actor, await stylesAuthorityOf(signIn))
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return { ok: false, error: 'forbidden' }
    logError('design_style_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}
