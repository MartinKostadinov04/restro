// The venue's tags as the Structure offers them for ticked items. Pure.

import type { TagId } from '@restro/core'

import type { ComposerView } from './view-model'

/** The active (non-archived) tags in the venue's order. */
export function activeTagIds(view: ComposerView): TagId[] {
  return view.tagIds.filter((id) => view.tags[id]?.archived === false)
}
