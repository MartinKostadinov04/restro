'use server'

// The Design page's server actions (D129): thin wrappers over service.ts and styles.ts. Each names
// the permission it needs (D212), checks the input with Zod and calls the service, which writes
// through core/apply with the person as the actor. A change reaches guests with the next publish,
// like any hand edit.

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
import { action, type Person, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getAssetStore } from '../assets'
import { getPool } from '../db'
import {
  DrawnOrganizationId,
  OTHER_ORGANIZATION,
  type OtherOrganization,
} from '../drawn-organization'
import { menuAuthorityOf, refusedPermission, stylesAuthorityOf } from '../menu-authority'
import { personRecord } from '../restro-record'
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
export const saveDesignAction = action(
  {
    permission: 'design.edit',
    input: DesignInput,
    venue: (input) => input.venueId,
    refused: (why: readonly Refusal[]): DesignSaveResult => {
      if (why.includes('failed')) return { ok: false, error: 'failed' }
      if (why.includes('invalid')) return { ok: false, error: 'invalid' }
      if (why.every((reason) => reason === 'venue_missing')) {
        return { ok: false, error: 'not_found' }
      }
      return { ok: false, error: 'forbidden' }
    },
    event: 'design_save_action_failed',
  },
  async ({ input, person }): Promise<DesignSaveResult> => {
    const { organization, sessionId, user } = person
    const signIn = {
      tenantId: organization.id,
      userId: user.id,
      sessionId,
      venueId: input.venueId,
    }
    try {
      const { actor } = await personRecord(signIn)
      const result = await saveDesign(
        getPool(),
        organization.id,
        { ...input, actor },
        await menuAuthorityOf(signIn),
        { store: getAssetStore },
      )
      if (result.ok) {
        // The venue's address and every screen under it, the Design page too.
        revalidateVenueScreens(input.venueId)
      }
      return result
    } catch (error) {
      if (refusedPermission(error)) return { ok: false, error: 'forbidden' }
      throw error
    }
  },
)

/**
 * The organisation's saved Styles (D129, My styles). They belong to the organisation, not to a
 * venue, so these take no venue; the screen says which organisation it was drawn in.
 */
const StyleFields = {
  organizationId: DrawnOrganizationId,
  name: SavedStyleNameSchema,
  /** The premade Style the values came from. */
  style: PremadeStyleIdSchema,
  values: StyleValuesSchema,
}
const NewStyleInput = z.strictObject({ ...StyleFields, styleId: z.null() })
const ChangedStyleInput = z.strictObject({ ...StyleFields, styleId: idSchema('ds') })

const StyleStatusInput = z.strictObject({
  organizationId: DrawnOrganizationId,
  styleId: idSchema('ds'),
  status: StyleStatusSchema,
})

function styleRefused(why: readonly Refusal[]): StyleSaveResult {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  return { ok: false, error: 'forbidden' }
}

/** As `styleRefused`, for a write the screen drew in an organisation. */
const drawnRefused = (why: readonly Refusal[]): StyleSaveResult | OtherOrganization =>
  why.includes('other_organization') ? OTHER_ORGANIZATION : styleRefused(why)

type StyleWrite = (
  tenantId: string,
  actor: PersonActor,
  authority: Authority<'edit'>,
) => Promise<StyleSaveResult>

/**
 * What the Style writes share. Nothing is revalidated: the list is read by the Design page itself,
 * which refreshes after a write, and the Styles of the organisation's other venues are only read
 * when one of their pages is opened.
 */
async function runStyleWrite(person: Person, write: StyleWrite): Promise<StyleSaveResult> {
  const { organization, sessionId, user } = person
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  try {
    const { actor } = await personRecord(signIn)
    return await write(organization.id, actor, await stylesAuthorityOf(signIn))
  } catch (error) {
    if (refusedPermission(error)) return { ok: false, error: 'forbidden' }
    throw error
  }
}

const writeStyle = (
  person: Person,
  { organizationId: _, ...style }: z.output<typeof NewStyleInput | typeof ChangedStyleInput>,
) =>
  runStyleWrite(person, (tenantId, actor, authority) =>
    saveStyle(getPool(), tenantId, { ...style, actor }, authority),
  )

/** Saves a new Style of the organisation: "Save this look as a style". */
export const saveStyleAction = action(
  {
    permission: 'styles.save',
    input: NewStyleInput,
    organization: (input) => input.organizationId,
    refused: drawnRefused,
    event: 'design_style_action_failed',
  },
  async ({ input, person }) => writeStyle(person, input),
)

/** Replaces the name and values of a saved Style: "Update with this design". */
export const updateStyleAction = action(
  {
    permission: 'styles.delete',
    input: ChangedStyleInput,
    organization: (input) => input.organizationId,
    refused: drawnRefused,
    event: 'design_style_action_failed',
  },
  async ({ input, person }) => writeStyle(person, input),
)

/** Removes a Style of the organisation ("Delete style"), or puts it back (the toast's Undo). */
export const setStyleStatusAction = action(
  {
    permission: 'styles.delete',
    input: StyleStatusInput,
    organization: (input) => input.organizationId,
    refused: drawnRefused,
    event: 'design_style_action_failed',
  },
  async ({ input, person }) => {
    const { organizationId: _, ...change } = input
    return runStyleWrite(person, (tenantId, actor, authority) =>
      setStyleStatus(getPool(), tenantId, { ...change, actor }, authority),
    )
  },
)
