// Input for check V11 (doc "Validation and quality gates"): which of the visible items one change
// hides or removes. An automatic publish that hides more than 30% of them (and at least 5) no
// longer waits for a person: it goes out and raises a notification (D191). The resolver cannot see
// the previous resolution, so the publisher and the publish dialog compare two of them with this.

import type { NodeId } from '../ids'

/** V11's share: hiding more of the visible items than this is a big change (D191: a notice). */
export const V11_MAX_HIDDEN_SHARE = 0.3

/** The part of a resolution V11 compares: which items are visible. */
export interface VisibilityView {
  readonly items: Readonly<Record<NodeId, { readonly visible: boolean }>>
}

/** How many of the previously visible items the next resolution hides or removes. */
export interface VisibilityChange {
  /** Hidden or removed ÷ previously visible; 0 when nothing was visible before. */
  readonly hiddenShare: number
  /** The items that were visible and no longer are (removed ones included), by id. */
  readonly hiddenItemIds: readonly NodeId[]
  /** How many items were visible before. */
  readonly previouslyVisible: number
}

/** Compares two resolutions of one menu for V11. */
export function compareVisibility(prev: VisibilityView, next: VisibilityView): VisibilityChange {
  const wasVisible = (Object.keys(prev.items) as NodeId[])
    .filter((id) => prev.items[id]?.visible === true)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const hiddenItemIds = wasVisible.filter((id) => next.items[id]?.visible !== true)
  return {
    hiddenShare: wasVisible.length === 0 ? 0 : hiddenItemIds.length / wasVisible.length,
    hiddenItemIds,
    previouslyVisible: wasVisible.length,
  }
}
