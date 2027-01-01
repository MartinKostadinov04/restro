// Which item's panel is open. The URL says so (item-param.ts), and this keeps its own copy, set at
// the tap or the close: Next.js takes a new address into `useSearchParams` only with its next
// drawing of the page, and while a `router.refresh()` is unanswered that drawing waits for the
// server. On the URL alone the panel neither opened nor closed until the answer came (#1460). An
// address changed from elsewhere (the menu's switch, a link, Back) is followed as it arrives.
import type { NodeId } from '@restro/core'
import { useState } from 'react'

import { ITEM_PARAM, itemIdFromParam, replaceSearchParams } from './item-param'

export function useOpenItem(
  param: string | null,
): readonly [NodeId | null, (itemId: NodeId | null) => void] {
  const inUrl = itemIdFromParam(param)
  const [state, setState] = useState({ inUrl, open: inUrl })
  if (state.inUrl !== inUrl) setState({ inUrl, open: inUrl })
  const show = (itemId: NodeId | null) => {
    setState((current) => ({ ...current, open: itemId }))
    replaceSearchParams({ [ITEM_PARAM]: itemId })
  }
  return [state.inUrl === inUrl ? state.open : inUrl, show]
}
