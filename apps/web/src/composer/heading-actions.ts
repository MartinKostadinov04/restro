'use server'

// The Studio's one write of a heading the POS sends (#1447). It names the permission to see the
// menu, as the item panel's Save does: which one it needs hangs on the language, and core asks for
// that inside its own transaction.
import { HeadingTextsSchema, HeadingWordsSchema, idSchema } from '@restro/core'
import { translateHeading } from '@restro/core/apply'
import { z } from 'zod'

import { action } from '@/server/action'
import { writeAtVenue } from '@/server/composer/venue-write'
import { getPool } from '@/server/db'

import { type ActionResult, refused } from './action-result'

const TranslateHeadingInput = z.strictObject({
  venueId: idSchema('vn'),
  words: HeadingWordsSchema,
  /** The languages that change; an empty text takes the translation away. */
  texts: HeadingTextsSchema,
})

/** Translates a heading for every item that has it. */
export const translateHeadingAction = action(
  {
    permission: 'menu.see',
    input: TranslateHeadingInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_heading_action_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { venueId: venue, words, texts } = input
    return writeAtVenue(person, venue, async ({ authority, trace, venueId }) => {
      const result = await translateHeading(getPool(), authority, { venueId, words, texts }, trace)
      if (result.ok) return { ok: true }
      const gone = result.error === 'unknown_venue' || result.error === 'unknown_heading'
      return { ok: false, error: gone ? 'not_found' : 'invalid' }
    })
  },
)
