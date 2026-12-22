'use server'

// "Fill in from a file" (D208), the server actions: who may ask, what they may send, then the
// service. The item sheet's own checks (../item-sheet/actions), for a whole menu instead of one
// item: an owner or admin on their own sign-in who may open this venue's Studio.
import { idSchema } from '@restro/core'
import { z } from 'zod'

import { FILL_LIMITS, type FillList, FillRowSchema } from '@/fill/rows'
import { getPool } from '../db'
import { logError } from '../log'
import { canEditMenu } from '../roles'
import { requireTenant } from '../session'
import { onSharedDevice } from '../staff/shared-device'
import { mayOpenVenueScreen, venuePersonOf } from '../venue-viewer'
import {
  type FillMenu,
  type FillRowPreview,
  fillListOf,
  previewRows,
  readFillMenu,
} from './service'

const Scope = z.strictObject({ venueId: idSchema('vn'), menuId: idSchema('nd') })
const PreviewInput = Scope.extend({
  rows: z
    .array(
      z.strictObject({
        cells: FillRowSchema,
        /** The picture the row names, once it is uploaded; `pending` while it goes up. */
        asset: z.union([idSchema('as'), z.literal('pending')]).optional(),
        /** "Also replace what is already there", for this row. */
        replace: z.boolean(),
      }),
    )
    .min(1)
    .max(FILL_LIMITS.previewRows),
})

type FillError = 'invalid' | 'not_allowed' | 'not_found' | 'failed'
type Refused = { readonly ok: false; readonly error: FillError }

/** Checks the person and reads the menu once, then answers from it. */
async function withMenu<T extends { readonly ok: true }>(
  { venueId, menuId }: z.output<typeof Scope>,
  answer: (menu: FillMenu) => T,
): Promise<T | Refused> {
  try {
    const { user, organization, sessionId } = await requireTenant()
    if (!canEditMenu(organization.role)) return { ok: false, error: 'not_allowed' }
    const tenantId = organization.id
    if (await onSharedDevice({ tenantId, sessionId })) return { ok: false, error: 'not_allowed' }
    const person = venuePersonOf({ organization, user, sessionId })
    if (!(await mayOpenVenueScreen(person, venueId, 'studio'))) {
      return { ok: false, error: 'not_allowed' }
    }
    const menu = await readFillMenu({ pool: getPool(), tenantId, venueId, menuId })
    return menu === null ? { ok: false, error: 'not_found' } : answer(menu)
  } catch (error) {
    // A redirect (not signed in) must reach Next.js; anything else is logged without its values.
    if (error instanceof Error && 'digest' in error) throw error
    logError('fill_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/** The list of the open menu: every item once, with what it has now. */
export async function loadFillListAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly list: FillList } | Refused> {
  const parsed = Scope.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  return withMenu(parsed.data, (menu) => ({ ok: true, list: fillListOf(menu) }))
}

/** What up to 100 rows of a list given back would change, in their order. Nothing is written. */
export async function previewFillAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly rows: readonly FillRowPreview[] } | Refused> {
  const parsed = PreviewInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { rows, ...scope } = parsed.data
  return withMenu(scope, (menu) => ({ ok: true, rows: previewRows(menu, rows) }))
}
