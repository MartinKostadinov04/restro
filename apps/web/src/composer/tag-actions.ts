'use server'

// The composer's tag writes (brief S3-06, D60). Like ./actions.ts: each is a server action
// made with `action()` and names its own permission,
// checks that the venue is theirs and
// hands it to core: the tag list through the writers in `@restro/core/apply` (a venue's side
// table), the assignment of tags to items through `setTagItems`, which builds one
// atomic change set for `apply()` (rule 1). Then it revalidates the venue page so the client gets the fresh
// view in the same round trip.

import { idSchema, TagColorSchema, TagLabelSchema } from '@restro/core'
import {
  ApplyError,
  type Authority,
  archiveTag,
  createTag,
  itemsOfVenue,
  moveTag,
  restoreTag,
  SetItemTagsError,
  setTagItems,
  type TagWriteResult,
  updateTag,
} from '@restro/core/apply'
import { z } from 'zod'
import { action, type Person } from '@/server/action'
import { getPool } from '@/server/db'
import { logError } from '@/server/log'
import { menuAuthorityOf, placeAuthorityOf, refusedPermission } from '@/server/menu-authority'
import { type PersonRecord, personRecord } from '@/server/restro-record'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getVenue } from '@/server/venues'

import { type ActionResult, refused } from './action-result'

const venueId = idSchema('vn')
const tagId = idSchema('tg')
const nodeId = idSchema('nd')

const CreateTagInput = z.strictObject({
  venueId,
  id: tagId,
  label: TagLabelSchema,
  color: TagColorSchema,
})
const UpdateTagInput = z.strictObject({
  venueId,
  id: tagId,
  label: TagLabelSchema.optional(),
  color: TagColorSchema.optional(),
})
const MoveTagInput = z.strictObject({
  venueId,
  id: tagId,
  /** The tag it goes before; `null` = to the end. */
  beforeId: tagId.nullable(),
})
const ArchiveTagInput = z.strictObject({ venueId, id: tagId, archived: z.boolean() })
const SetTagItemsInput = z.strictObject({
  venueId,
  tagId,
  add: z.array(nodeId).max(1000),
  remove: z.array(nodeId).max(1000),
})

const INVALID: ActionResult = { ok: false, error: 'invalid' }
const NOT_FOUND: ActionResult = { ok: false, error: 'not_found' }

/** What a tag writer's refusal means to the person. */
function answer(result: TagWriteResult): ActionResult {
  if (result.ok) return { ok: true }
  return result.error === 'unknown_venue' || result.error === 'unknown_tag' ? NOT_FOUND : INVALID
}

/** Runs one tag write for a venue of the signed-in person's organisation. */
async function perform(
  person: Person,
  venue: string,
  run: (
    context: PersonRecord & { authority: Authority<'edit'>; venueId: string },
  ) => Promise<ActionResult>,
): Promise<ActionResult> {
  const { organization, user, sessionId, signedInAt } = person
  const found = await getVenue(organization.id, venue)
  if (!found) return NOT_FOUND
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const record = await personRecord(signIn)
  const authority = await placeAuthorityOf({ ...signIn, venueId: found.id, signedInAt })
  try {
    const result = await run({ ...record, authority, venueId: found.id })
    if (result.ok) revalidateVenueScreens(found.id)
    return result
  } catch (error) {
    if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
    throw error
  }
}

/** Adds a tag to the venue's list, at the end. The caller names the id (a retry is harmless). */
export const createTagAction = action(
  {
    permission: 'menu.tags_edit',
    input: CreateTagInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_tag_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, ...tag } = input
    return perform(person, venue, async ({ authority, trace, venueId: id }) =>
      answer(await createTag(getPool(), authority, { venueId: id, ...tag }, trace)),
    )
  },
)

/** Renames and/or recolours a tag. */
export const updateTagAction = action(
  {
    permission: 'menu.tags_edit',
    input: UpdateTagInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_tag_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, ...change } = input
    return perform(person, venue, async ({ authority, trace, venueId: id }) =>
      answer(await updateTag(getPool(), authority, { venueId: id, ...change }, trace)),
    )
  },
)

/** Moves a tag before another tag, or to the end. */
export const moveTagAction = action(
  {
    permission: 'menu.tags_edit',
    input: MoveTagInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_tag_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, id: tag, beforeId } = input
    return perform(person, venue, async ({ authority, trace, venueId: id }) =>
      answer(
        await moveTag(
          getPool(),
          authority,
          {
            venueId: id,
            id: tag,
            position: beforeId === null ? 'end' : { before: beforeId },
          },
          trace,
        ),
      ),
    )
  },
)

/** Archives a tag (hidden from pickers and the next snapshots) or brings it back. */
export const setTagArchivedAction = action(
  {
    permission: 'menu.tags_edit',
    input: ArchiveTagInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_tag_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, id: tag, archived } = input
    return perform(person, venue, async ({ authority, trace, venueId: id }) =>
      answer(
        await (archived ? archiveTag : restoreTag)(
          getPool(),
          authority,
          { venueId: id, id: tag },
          trace,
        ),
      ),
    )
  },
)

/**
 * One tag given to some items and taken from others ("Add items", D217): one atomic change, for
 * who may put tags on an item.
 */
export const setTagItemsAction = action(
  {
    permission: 'menu.item_tags',
    input: SetTagItemsInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_tag_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const tenantId = person.organization.id
    const { venueId: id, ...change } = input
    const itemIds = [...change.add, ...change.remove]
    // Only this venue's items (RR-72; screen review 11-18, S29), as the sold-out action checks.
    const ours = await itemsOfVenue(getPool(), tenantId, id, itemIds)
    if (itemIds.some((itemId) => !ours.has(itemId))) return NOT_FOUND
    const signIn = {
      tenantId,
      userId: person.user.id,
      sessionId: person.sessionId,
      venueId: id,
    }
    const { actor } = await personRecord(signIn)
    try {
      await setTagItems(
        getPool(),
        tenantId,
        { venueId: id, ...change, actor },
        await menuAuthorityOf(signIn),
      )
    } catch (error) {
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      if (error instanceof ApplyError && error.code === 'change_set_rejected') {
        const codes = error.rejected.map((rejection) => rejection.code).join(',')
        logError('composer_tags_rejected', new Error(`rejected: ${codes}`))
        return { ok: false, error: 'rejected' }
      }
      if (error instanceof ApplyError || error instanceof SetItemTagsError) return INVALID
      throw error
    }
    revalidateVenueScreens(id)
    return { ok: true }
  },
)
