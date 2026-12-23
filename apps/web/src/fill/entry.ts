// The way into "Fill in from a file" (D208): the button in the Studio's menu bar, for whoever may
// edit the menu, on a menu that has items.
import { venuePath } from '@restro/core'

import { canEditMenu } from '@/server/roles'

export function fillHrefOf(
  role: string | null | undefined,
  venueId: string,
  menuId: string,
  items: number,
): string | undefined {
  return canEditMenu(role) && items > 0
    ? venuePath(venueId, 'studio-fill', { menu: menuId })
    : undefined
}
