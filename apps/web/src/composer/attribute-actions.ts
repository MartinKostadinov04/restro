'use server'

// The Studio's writes of a venue's attributes (#1447): the name in every language, who sees it,
// and the order. Like ./tag-actions.ts: each names its permission, and core asks for it again
// inside its own transaction. An attribute's text on an item is the item panel's to save.
import { AttributeKeySchema, idSchema, LocaleSchema, MAX_ATTRIBUTE_NAME_LENGTH } from '@restro/core'
import { type AttributeWriteResult, moveAttribute, updateAttribute } from '@restro/core/apply'
import { z } from 'zod'

import { action } from '@/server/action'
import { writeAtVenue } from '@/server/composer/venue-write'
import { getPool } from '@/server/db'

import { type ActionResult, refused } from './action-result'

const venueId = idSchema('vn')

const UpdateAttributeInput = z.strictObject({
  venueId,
  key: AttributeKeySchema,
  /** Only the languages that change; an empty text takes the name in its language away. */
  label: z.partialRecord(LocaleSchema, z.string().trim().max(MAX_ATTRIBUTE_NAME_LENGTH)).optional(),
  guestsSee: z.boolean().optional(),
})
const MoveAttributeInput = z.strictObject({
  venueId,
  key: AttributeKeySchema,
  /** The attribute it goes before; `null` = to the end. */
  beforeKey: AttributeKeySchema.nullable(),
})

/** What a writer's refusal means to the person. */
function answer(result: AttributeWriteResult): ActionResult {
  if (result.ok) return { ok: true }
  if (result.error === 'name_taken') return { ok: false, error: 'attribute_name_taken' }
  const gone = result.error === 'unknown_venue' || result.error === 'unknown_attribute'
  return { ok: false, error: gone ? 'not_found' : 'invalid' }
}

/** Renames or translates an attribute, and/or says who sees it. */
export const updateAttributeAction = action(
  {
    permission: 'menu.attributes_edit',
    input: UpdateAttributeInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_attribute_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, ...change } = input
    return writeAtVenue(person, venue, async ({ authority, trace, venueId: id }) =>
      answer(await updateAttribute(getPool(), authority, { venueId: id, ...change }, trace)),
    )
  },
)

/** Moves an attribute before another one, or to the end. */
export const moveAttributeAction = action(
  {
    permission: 'menu.attributes_edit',
    input: MoveAttributeInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_attribute_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, key, beforeKey } = input
    const position = beforeKey === null ? 'end' : { before: beforeKey }
    return writeAtVenue(person, venue, async ({ authority, trace, venueId: id }) =>
      answer(await moveAttribute(getPool(), authority, { venueId: id, key, position }, trace)),
    )
  },
)
