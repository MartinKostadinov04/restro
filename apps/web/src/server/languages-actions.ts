'use server'

// Settings › the venue › Menu languages (D218): one change at a time, for those who hold
// `venue.features` at the venue. It writes through core/apply (rule 1), which decides every change
// on the venue as it is at that moment and leaves a line in the Log. The answer carries the change
// that takes this one back. Guests see it with the next publish.
import { idSchema, LanguageChangeSchema } from '@restro/core'
import { changeVenueLanguages, LanguagesError } from '@restro/core/apply'
import { languageTrace } from '@restro/core/service'
import { z } from 'zod'

import { readNameFallbackNodeIds } from '@/connectors/sync-reads'
import { action, type Refusal } from '@/server/action'
import { getPool } from '@/server/db'
import { placeAuthorityOf, refusedPermission } from '@/server/menu-authority'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

const ChangeLanguagesInput = z.strictObject({
  venueId: idSchema('vn'),
  change: LanguageChangeSchema,
})

const FORBIDDEN = { ok: false, error: 'forbidden' } as const
/** Also a change the list no longer allows: the card never offers one, so somebody was faster. */
const INVALID = { ok: false, error: 'invalid' } as const
const FAILED = { ok: false, error: 'failed' } as const

/** A venue that isn't theirs is an input that doesn't fit, but only to somebody who holds the right. */
function refused(why: readonly Refusal[]) {
  if (why.includes('failed')) return FAILED
  if (why.every((reason) => reason === 'invalid' || reason === 'venue_missing')) return INVALID
  return FORBIDDEN
}

/** Lists or removes a language, lets guests see it or not, makes it the main one, or undoes that. */
export const changeLanguagesAction = action(
  {
    permission: 'venue.features',
    input: ChangeLanguagesInput,
    venue: (input) => input.venueId,
    refused,
    event: 'languages_action_failed',
  },
  async ({ input, person, actor }) => {
    try {
      const { undo, missing } = await changeVenueLanguages(
        getPool(),
        await placeAuthorityOf({
          tenantId: person.organization.id,
          userId: person.user.id,
          sessionId: person.sessionId,
          venueId: input.venueId,
          signedInAt: person.signedInAt,
        }),
        input,
        {
          tillOwnNames: readNameFallbackNodeIds,
          trace: languageTrace({ actor }),
        },
      )
      revalidateVenueScreens(input.venueId)
      return { ok: true, undo, missing } as const
    } catch (error) {
      if (refusedPermission(error)) return FORBIDDEN
      if (!(error instanceof LanguagesError)) throw error
      if (error.code !== 'names_missing') return INVALID
      return { ok: false, error: 'names_missing', missing: error.missing } as const
    }
  },
)
