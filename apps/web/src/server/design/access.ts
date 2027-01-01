// What the Design page's controls ask of the signed-in person (D212). Hiding is a convenience: each
// write asks again (`actions.ts`).
import { cache } from 'react'

import { accessToShow } from '../composer/access'

/** Styles are the organisation's, so they are asked of it and not of the venue. */
const STYLE_KEYS = ['styles.save', 'styles.delete'] as const

export const designRightsToShow = cache(async (venueId: string) => {
  const access = await accessToShow()
  return {
    edit: access.check('design.edit', { venueId }) !== null,
    styleKeys: STYLE_KEYS.filter((key) => access.check(key, { venueId: null }) !== null),
  }
})
