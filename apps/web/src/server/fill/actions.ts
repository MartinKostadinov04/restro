'use server'

// "Fill in from a file" (D208), the server actions: who may ask, what they may send, then the
// service. The item sheet's own checks (../item-sheet/actions), for a whole menu instead of one
// item: an owner or admin on their own sign-in who may open this venue's Studio.
//
// Pictures go up through the upload route; here the browser only asks which are stored already, and
// which have their phone sizes.
//
// A Save is a start, its rows in batches, and a finish. After a lost answer the same batch is sent
// again under the same run: what it wrote answers as saved. An Undo is called until `next` is null.

import {
  type Actor,
  type AssetId,
  type Can,
  idSchema,
  JOB_NAMES,
  type TenantId,
} from '@restro/core'
import {
  type EnrichmentError,
  type EnrichmentLeft,
  finishEnrichmentRun,
  listEnrichmentRuns,
  MAX_ENRICHMENT_ITEMS,
  undoEnrichmentRun,
} from '@restro/core/apply'
import { z } from 'zod'
import { FILL_LIMITS, type FillList, FillRowSchema, type FillStoredPicture } from '@/fill/rows'
import { getAssetStore } from '../assets'
import { menuReadsOf } from '../composer/access'
import { getPool } from '../db'
import { enqueueJob } from '../jobs'
import { logError } from '../log'
import {
  fillAuthorityOf,
  fillUndoAuthorityOf,
  refusedPermission,
  type SignInAt,
} from '../menu-authority'
import { authPersonNames } from '../publish/load'
import { personRecord } from '../restro-record'
import { revalidateVenueScreens } from '../revalidate-venue'
import { canEditMenu } from '../roles'
import { requireTenant } from '../session'
import { onSharedDevice } from '../staff/shared-device'
import { mayOpenVenueScreen, venuePersonOf } from '../venue-viewer'
import { type FillRowResult, saveFillRows, startFillRun } from './save'
import {
  type FillMenu,
  type FillRowPreview,
  type FillScope,
  fillListOf,
  previewRows,
  readFillMenu,
  storedPictures,
  withPictures,
} from './service'

const Scope = z.strictObject({ venueId: idSchema('vn'), menuId: idSchema('nd') })
const PreviewInput = Scope.extend({
  rows: z
    .array(
      z.strictObject({
        cells: FillRowSchema,
        /** The item the person chose for the row; absent = the one its cells name. */
        itemId: idSchema('nd').optional(),
        /** The picture the row names, once it is uploaded; `pending` while it goes up. */
        asset: z.union([idSchema('as'), z.literal('pending')]).optional(),
        /** "Also replace what is already there", for this row. */
        replace: z.boolean(),
      }),
    )
    .min(1)
    .max(FILL_LIMITS.previewRows),
})

/** A field's layers as the preview showed them (`FillRowPreview.loaded`). */
const Loaded = z.strictObject({ manual: z.json(), override: z.json(), till: z.json() })
const StartInput = Scope.extend({
  itemIds: z.array(idSchema('nd')).min(1).max(MAX_ENRICHMENT_ITEMS),
})
const RunInput = Scope.extend({ runId: idSchema('jb') })
const SaveInput = RunInput.extend({
  rows: z
    .array(
      z.strictObject({
        cells: FillRowSchema,
        itemId: idSchema('nd').optional(),
        /** The picture the row names: Save waits until it is up. */
        asset: idSchema('as').optional(),
        replace: z.boolean(),
        loaded: z.strictObject({ description: Loaded, portion: Loaded, image: Loaded }),
      }),
    )
    .min(1)
    .max(FILL_LIMITS.saveRows),
})
const PicturesInput = z.strictObject({
  venueId: idSchema('vn'),
  /** The SHA-256 of each file, as the browser worked it out. */
  checksums: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .min(1)
    .max(FILL_LIMITS.pictures),
  /** Ask the worker again for the phone sizes of a stored picture without them. */
  queue: z.boolean(),
})
const UndoInput = RunInput.extend({
  /** `next` of the batch before; absent = from the start. */
  from: z.int().min(0).optional(),
})

type FillError = 'invalid' | 'not_allowed' | 'not_found' | 'too_old' | 'already_undone' | 'failed'
type Refused = { readonly ok: false; readonly error: FillError }

const REFUSALS: Readonly<Record<EnrichmentError, FillError>> = {
  invalid_input: 'invalid',
  unknown_venue: 'not_found',
  venue_archived: 'not_found',
  unknown_run: 'not_found',
  too_old: 'too_old',
  already_undone: 'already_undone',
}

/** Whose menu, and who asks. */
interface Asked {
  readonly scope: FillScope
  readonly actor: Actor
  readonly signIn: SignInAt
  /** That they may fill in from a file here: what the list of uploads asks for. */
  readonly fill: Can<'menu.fill_from_file'>
}

/** A signed-in person who may edit the menu of the venue they ask about. */
interface Editor {
  readonly tenantId: string
  readonly userId: string
  readonly sessionId: string
  readonly facts: SignInAt['facts']
}

/** Checks the person, then answers them. */
async function asEditor<T extends { readonly ok: boolean }>(
  venueId: string,
  answer: (editor: Editor) => Promise<T>,
): Promise<T | Refused> {
  try {
    const tenant = await requireTenant()
    const { user, organization, sessionId } = tenant
    if (!canEditMenu(organization.role)) return { ok: false, error: 'not_allowed' }
    const tenantId = organization.id
    if (await onSharedDevice({ tenantId, sessionId })) return { ok: false, error: 'not_allowed' }
    if (!(await mayOpenVenueScreen(venuePersonOf(tenant), venueId, 'studio'))) {
      return { ok: false, error: 'not_allowed' }
    }
    return await answer({ tenantId, userId: user.id, sessionId, facts: tenant.facts })
  } catch (error) {
    // A redirect (not signed in) must reach Next.js; anything else is logged without its values.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
    logError('fill_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/** Checks the person and reads the menu once, then answers from it. */
function withMenu<T extends { readonly ok: true }>(
  { venueId, menuId }: z.output<typeof Scope>,
  answer: (
    menu: FillMenu,
    asked: Asked,
  ) => T | Promise<T | { readonly ok: false; readonly error: EnrichmentError }>,
): Promise<T | Refused> {
  return asEditor<T | Refused>(venueId, async ({ tenantId, userId, sessionId, facts }) => {
    const signIn = { tenantId, userId, sessionId, venueId }
    const { see, fill } = await menuReadsOf({ ...signIn, facts })
    if (see === null || fill === null) return { ok: false, error: 'not_allowed' }
    const scope = { pool: getPool(), tenantId, venueId, menuId, see }
    const menu = await readFillMenu(scope)
    if (menu === null) return { ok: false, error: 'not_found' }
    const { actor } = await personRecord(signIn)
    const answered = await answer(menu, { scope, actor, signIn, fill })
    return answered.ok ? answered : { ok: false, error: REFUSALS[answered.error] }
  })
}

/**
 * Which pictures of up to 500 checksums are stored uploads of this organisation, and whether each
 * has its phone sizes. A checksum that is not listed is not stored.
 */
export async function storedFillPicturesAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly stored: readonly FillStoredPicture[] } | Refused> {
  const parsed = PicturesInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { venueId, checksums, queue } = parsed.data
  return asEditor(venueId, async (editor) => {
    const { tenantId } = editor
    const signIn = { ...editor, venueId }
    const { actor } = await personRecord(signIn)
    const authority = await fillAuthorityOf(signIn)
    const stored = await storedPictures(getPool(), authority, { checksums, actor })
    for (const { assetId, ready } of queue ? stored : []) {
      if (ready) continue
      try {
        await enqueueJob(JOB_NAMES.assetVariants, {
          tenantId: tenantId as TenantId,
          assetId: assetId as AssetId,
        })
      } catch (error) {
        logError('asset_variants_not_queued', error)
      }
    }
    return { ok: true as const, stored }
  })
}

/** The list of the open menu: every item once, with what it has now and its picture's address. */
export async function loadFillListAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly list: FillList } | Refused> {
  const parsed = Scope.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  return withMenu(parsed.data, async (menu, { scope }) => ({
    ok: true,
    list: await withPictures(scope, menu, fillListOf(menu), getAssetStore),
  }))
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

/** Opens the run of a Save, over the items it means to change; those not on the menu are left out. */
export async function startFillRunAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly runId: string } | Refused> {
  const parsed = StartInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { itemIds, ...target } = parsed.data
  return withMenu(target, async (menu, { scope, actor, signIn }) =>
    startFillRun(scope, menu, { itemIds, actor }, await fillAuthorityOf(signIn)),
  )
}

/**
 * Saves up to 25 rows of an open run and says, in their order, what was really written of each. A
 * row left out does not stop the others.
 */
export async function saveFillRowsAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly rows: readonly FillRowResult[] } | Refused> {
  const parsed = SaveInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { rows, runId, ...target } = parsed.data
  const answer = await withMenu(target, async (menu, { scope, actor, signIn }) =>
    saveFillRows(scope, menu, { runId, actor, rows }, await fillAuthorityOf(signIn)),
  )
  if (answer.ok && answer.rows.some((row) => row.kind === 'saved')) {
    revalidateVenueScreens(target.venueId)
  }
  return answer
}

/** Closes the run of a Save: nothing more is written under it. */
export async function finishFillRunAction(
  input: unknown,
): Promise<{ readonly ok: true } | Refused> {
  const parsed = RunInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { runId, ...target } = parsed.data
  return withMenu(target, async (_menu, { scope: { pool, tenantId }, actor, signIn }) =>
    finishEnrichmentRun(pool, tenantId, { ...target, runId, actor }, await fillAuthorityOf(signIn)),
  )
}

/** A batch of an Undo: what it left as it is, with the item's name if it is still on the menu. */
export interface FillUndoBatch {
  readonly ok: true
  /** How many items of this batch have something put back. */
  readonly restored: number
  readonly left: readonly (EnrichmentLeft & { readonly name: string | undefined })[]
  /** Send it as `from` for the next batch; null = the Undo has finished. */
  readonly next: number | null
}

/** Takes an upload back, 25 items a call; closes its run first. */
export async function undoFillRunAction(input: unknown): Promise<FillUndoBatch | Refused> {
  const parsed = UndoInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { runId, from = 0, ...target } = parsed.data
  const answer = await withMenu<FillUndoBatch>(target, async (menu, { scope, actor, signIn }) => {
    const { pool, tenantId } = scope
    const authority = await fillUndoAuthorityOf(signIn)
    const input = { ...target, runId, actor, from }
    const batch = await undoEnrichmentRun(pool, tenantId, input, authority)
    if (!batch.ok) return batch
    const nameOf = (id: string) => menu.items.find((item) => item.id === id)?.name
    return { ...batch, left: batch.left.map((one) => ({ ...one, name: nameOf(one.itemId) })) }
  })
  if (answer.ok && answer.restored > 0) revalidateVenueScreens(target.venueId)
  return answer
}

/** One earlier upload of the menu. */
export interface FillRunView {
  readonly runId: string
  /** ISO 8601 instant. */
  readonly at: string
  /** Who did it; null when they are no longer in the organisation, and for Restro's team. */
  readonly by: string | null
  /** A person of Restro's team did it, who is not named (D211). */
  readonly byRestroTeam: boolean
  readonly items: number
  readonly undone: boolean
}

/** The menu's uploads of the last 60 days that wrote something, newest first, 20 at most. */
export async function listFillRunsAction(
  input: unknown,
): Promise<{ readonly ok: true; readonly runs: readonly FillRunView[] } | Refused> {
  const parsed = Scope.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  return withMenu(parsed.data, async (_menu, { scope: { pool, tenantId, menuId }, fill }) => {
    const runs = await listEnrichmentRuns(pool, fill, menuId)
    const userOf = (actor: string) => actor.replace(/^user:/, '')
    const names = await authPersonNames(tenantId, [
      ...new Set(runs.map((run) => userOf(run.actor))),
    ])
    return {
      ok: true,
      runs: runs.map(({ runId, startedAt, actor, items, undone }) => ({
        runId,
        at: startedAt.toISOString(),
        by: names.get(userOf(actor)) ?? null,
        byRestroTeam: actor.startsWith('operator:'),
        items,
        undone,
      })),
    }
  })
}
