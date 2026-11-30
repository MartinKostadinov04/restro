// The sent orders of the table bill as the face draws them: exactly the host's `state.bill`, with one
// guard. A guest sent order that the host's state lists twice (its own record, and the echo of the
// `order.send` the guest made) is drawn once, matched by the `actionId` of the command (and a
// sent order id that repeats is drawn once as well). The face never adds a sent order of its own.

import type { BillSentOrderView, BillView, ViewText } from '@restro/shell'

/** The sent orders of the bill, each once, in the host's order. */
export function distinctSentOrders(bill: BillView | null): readonly BillSentOrderView[] {
  if (bill === null) return []
  const ids = new Set<string>()
  const actions = new Set<string>()
  const sentOrders: BillSentOrderView[] = []
  for (const sentOrder of bill.sentOrders) {
    if (ids.has(sentOrder.id)) continue
    if (sentOrder.actionId !== null && actions.has(sentOrder.actionId)) continue
    ids.add(sentOrder.id)
    if (sentOrder.actionId !== null) actions.add(sentOrder.actionId)
    sentOrders.push(sentOrder)
  }
  return sentOrders
}

/** Texts with a key each: the texts themselves, numbered when the same text comes twice. */
export function keyed(
  texts: readonly ViewText[],
): { readonly key: string; readonly text: ViewText }[] {
  const seen = new Map<string, number>()
  return texts.map((text) => {
    const count = (seen.get(text.text) ?? 0) + 1
    seen.set(text.text, count)
    return { key: `${text.text}#${count}`, text }
  })
}
