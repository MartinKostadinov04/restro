// What the page "Fill in from a file" reads for itself (D208): each item's names by language, for
// the example, and what the step before Save says about publishing. The list, the preview and Save
// are the actions (`./actions.ts`). Nothing here writes.
import type { Venue } from '@restro/db'

import type { FillNames } from '@/fill/draft'

import { readAutomation, readPaused } from '../publish/load'
import { type FillScope, readFillMenu } from './service'

export async function readFillPage(
  scope: FillScope,
  venue: Venue,
): Promise<{ names: FillNames; source: string; publishesItself: boolean } | null> {
  const { pool, tenantId, venueId } = scope
  const [menu, automation, paused] = await Promise.all([
    readFillMenu(scope),
    readAutomation(pool, tenantId, venue),
    readPaused(pool, tenantId, venueId),
  ])
  if (menu === null) return null
  return {
    names: Object.fromEntries(
      menu.items.map((item) => [item.id, (item.fields.name?.value ?? {}) as FillNames[string]]),
    ),
    source: automation?.source ?? '',
    publishesItself: automation?.afterSync === 'auto' && !paused,
  }
}
