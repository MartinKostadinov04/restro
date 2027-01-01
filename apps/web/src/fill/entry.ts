// The way into "Fill in from a file" (D208): the button in the Studio's menu bar, for whoever may
// fill in from a file, on a menu that has items.
import { venuePath } from '@restro/core'

export function fillHrefOf(
  mayFill: boolean,
  venueId: string,
  menuId: string,
  items: number,
): string | undefined {
  return mayFill && items > 0 ? venuePath(venueId, 'studio-fill', { menu: menuId }) : undefined
}
