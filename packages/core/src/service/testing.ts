// What the Send's own tests share. Tests only.

import { type SendMenu, unitPriceMinor } from './send-menu'

/**
 * Lines of a Send as a phone shows them: each with the price of one it stands at on `menu`, options
 * included (D222). Zero for a line the menu can't take, which the Send refuses by name.
 */
export function shownAt<
  T extends { readonly itemId: string; readonly optionIds: readonly string[] },
>(menu: SendMenu, lines: readonly T[]): (T & { readonly seenUnitMinor: number })[] {
  return lines.map((line) => ({ ...line, seenUnitMinor: unitPriceMinor(menu, line) ?? 0 }))
}
