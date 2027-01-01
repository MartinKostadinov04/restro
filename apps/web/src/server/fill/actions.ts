'use server'

// "Fill in from a file" (D208), the server actions: who may ask, what they may send, then the
// service. The item sheet's own checks (../item-sheet/actions), for a whole menu instead of one
// item: whoever may fill in from a file at this venue and open its Studio.
//
// Pictures go up through the upload route; here the browser only asks which are stored already, and
// which have their phone sizes.
//
// A Save is a start, its rows in batches, and a finish. After a lost answer the same batch is sent
// again under the same run: what it wrote answers as saved. An Undo is called until `next` is null.

import {
  type Access,
  type Actor,
  type AssetId,
  AttributeKeySchema,
  type Can,
  filledFields,
  idSchema,
  JOB_NAMES,
  type TenantId,
} from '@restro/core'
import {
  type ChangeTrace,
  type EnrichmentError,
  type EnrichmentLeft,
  findOrCreateAttribute,
  findOrCreateTags,
  finishEnrichmentRun,
  listEnrichmentRuns,
  MAX_ENRICHMENT_ITEMS,
  undoEnrichmentRun,
} from '@restro/core/apply'
import { z } from 'zod'
import {
  FILL_LIMITS,
  type FillAttribute,
  type FillList,
  FillMatchedSchema,
  FillOptionsNowSchema,
  FillRowSchema,
  FillSettledSchema,
  type FillStoredPicture,
  NewAttributesSchema,
} from '@/fill/rows'
import { unsettled } from '@/fill/words'
import { action, type Person, type Refusal } from '@/server/action'
import { getAssetStore } from '../assets'
import { getPool } from '../db'
import { enqueueJob } from '../jobs'
import { logError } from '../log'
import {
  fillAuthorityOf,
  fillUndoAuthorityOf,
  placeAuthorityOf,
  refusedPermission,
  type SignInAt,
} from '../menu-authority'
import { authPersonNames } from '../publish/load'
import { personRecord } from '../restro-record'
import { revalidateVenueScreens } from '../revalidate-venue'
import { mayOpenVenueScreen, venuePersonOf } from '../venue-viewer'
import { type FillAttributeMade, type FillRowResult, saveFillRows, startFillRun } from './save'
import {
  attributeName,
  type FillAttributesRefusal,
  type FillMenu,
  type FillRowPreview,
  type FillScope,
  fillListOf,
  type MayFill,
  mayFillOf,
  previewRows,
  readFillMenu,
  storedPictures,
  withNewAttributes,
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
        /** What the person said the words of its allergens mean that Restro doesn't know. */
        settled: FillSettledSchema.optional(),
        /** What they said the names of its options are for, where the numbers differ. */
        matched: FillMatchedSchema.optional(),
        optionsNow: FillOptionsNowSchema.optional(),
        /** "Also replace what is already there", for this row. */
        replace: z.boolean(),
      }),
    )
    .min(1)
    .max(FILL_LIMITS.previewRows),
  /** The attributes the cells name that the upload would make. */
  attributes: NewAttributesSchema.optional(),
})

/** A field's layers as the preview showed them (`FillRowPreview.loaded`). */
const Loaded = z.strictObject({ manual: z.json(), override: z.json(), till: z.json() })
/** By the key of each field a file can fill in. */
const LoadedFields = z.partialRecord(
  z.union([z.enum([...filledFields('item'), ...filledFields('section')]), AttributeKeySchema]),
  Loaded,
)
const StartInput = Scope.extend({
  /** The items and the sections, each up to the limit. */
  itemIds: z
    .array(idSchema('nd'))
    .min(1)
    .max(2 * MAX_ENRICHMENT_ITEMS),
  /** The attributes to make: the same as the preview was asked with. */
  attributes: NewAttributesSchema.optional(),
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
        settled: FillSettledSchema.optional(),
        matched: FillMatchedSchema.optional(),
        optionsNow: FillOptionsNowSchema.optional(),
        replace: z.boolean(),
        loaded: LoadedFields,
        /** The options the preview showed (`FillRowPreview.options`). */
        options: z
          .array(z.strictObject({ id: idSchema('nd'), groupId: idSchema('nd'), name: Loaded }))
          .max(FILL_LIMITS.options)
          .optional(),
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

type FillError =
  | 'invalid'
  | 'not_allowed'
  | 'not_found'
  | 'too_old'
  | 'already_undone'
  /** An attribute to be made has the name of one the venue has. */
  | 'name_taken'
  | 'failed'
type Refused = { readonly ok: false; readonly error: FillError }

const REFUSALS: Readonly<Record<EnrichmentError | FillAttributesRefusal, FillError>> = {
  invalid_input: 'invalid',
  not_allowed: 'not_allowed',
  name_taken: 'name_taken',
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
  /** The Log's line for a tag or an attribute the upload makes: only what Restro's team does leaves one. */
  readonly trace: ChangeTrace | undefined
  /** That they may fill in from a file here: what the list of uploads asks for. */
  readonly fill: Can<'menu.fill_from_file'>
  /** Which columns of a file they may fill in here (D220). */
  readonly may: MayFill
}

/** The signed-in person who asks, and what they may do. */
interface Editor {
  readonly person: Person
  readonly access: Access
  readonly fill: Can<'menu.fill_from_file'>
}

function refused(why: readonly Refusal[]): Refused {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  return { ok: false, error: 'not_allowed' }
}

const signInOf = ({ person: { organization, user, sessionId } }: Editor, venueId: string) => ({
  tenantId: organization.id,
  userId: user.id,
  sessionId,
  venueId,
})

/** Answers someone who holds the permission, from the venue's Studio and nowhere else. */
async function asEditor<T extends { readonly ok: boolean }>(
  venueId: string,
  editor: Editor,
  answer: () => Promise<T>,
): Promise<T | Refused> {
  try {
    if (!(await mayOpenVenueScreen(venuePersonOf(editor.person), venueId, 'studio'))) {
      return { ok: false, error: 'not_allowed' }
    }
    return await answer()
  } catch (error) {
    // A redirect (not signed in) must reach Next.js; anything else is logged without its values.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
    logError('fill_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/** Reads the menu once, then answers from it. */
function withMenu<T extends { readonly ok: true }>(
  { venueId, menuId }: z.output<typeof Scope>,
  editor: Editor,
  answer: (
    menu: FillMenu,
    asked: Asked,
  ) =>
    | T
    | Promise<T | { readonly ok: false; readonly error: EnrichmentError | FillAttributesRefusal }>,
): Promise<T | Refused> {
  return asEditor<T | Refused>(venueId, editor, async () => {
    const signIn = signInOf(editor, venueId)
    const see = editor.access.check('menu.see', { venueId })
    if (see === null) return { ok: false, error: 'not_allowed' }
    const { tenantId } = signIn
    const scope = { pool: getPool(), tenantId, venueId, menuId, see }
    const menu = await readFillMenu(scope)
    if (menu === null) return { ok: false, error: 'not_found' }
    const { actor, trace } = await personRecord(signIn)
    const may = mayFillOf((key) => editor.access.check(key, { venueId }) !== null, menu)
    const answered = await answer(menu, { scope, actor, signIn, trace, fill: editor.fill, may })
    return answered.ok ? answered : { ok: false, error: REFUSALS[answered.error] }
  })
}

/**
 * Which pictures of up to 500 checksums are stored uploads of this organisation, and whether each
 * has its phone sizes. A checksum that is not listed is not stored.
 */
export const storedFillPicturesAction = action(
  {
    permission: 'menu.fill_from_file',
    input: PicturesInput,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({
    input,
    person,
    access,
    can,
  }): Promise<{ readonly ok: true; readonly stored: readonly FillStoredPicture[] } | Refused> => {
    const editor: Editor = { person, access, fill: can }
    const { venueId, checksums, queue } = input
    return asEditor(venueId, editor, async () => {
      const signIn = signInOf(editor, venueId)
      const { tenantId } = signIn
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
  },
)

/** The list of the open menu: every item and section once, with what it has now and its picture's address. */
export const loadFillListAction = action(
  {
    permission: 'menu.fill_from_file',
    input: Scope,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({
    input,
    person,
    access,
    can,
  }): Promise<{ readonly ok: true; readonly list: FillList } | Refused> => {
    const editor: Editor = { person, access, fill: can }
    return withMenu(input, editor, async (menu, { scope }) => ({
      ok: true,
      list: await withPictures(scope, menu, fillListOf(menu), getAssetStore),
    }))
  },
)

/** What up to 100 rows of a list given back would change, in their order. Nothing is written. */
export const previewFillAction = action(
  {
    permission: 'menu.fill_from_file',
    input: PreviewInput,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({
    input,
    person,
    access,
    can,
  }): Promise<{ readonly ok: true; readonly rows: readonly FillRowPreview[] } | Refused> => {
    const editor: Editor = { person, access, fill: can }
    const { rows, attributes = [], ...scope } = input
    return withMenu<{ readonly ok: true; readonly rows: readonly FillRowPreview[] }>(
      scope,
      editor,
      async (menu, { may }) => {
        if (rows.some((row) => unsettled(row, may))) return { ok: false, error: 'invalid_input' }
        const asked = withNewAttributes(menu, attributes, may)
        return asked.ok ? { ok: true, rows: previewRows(asked.menu, rows, may) } : asked
      },
    )
  },
)

/**
 * Opens the run of a Save, over the items and sections it means to change; those not on the menu are
 * left out. The attributes the upload asks for are made here, with the person's own right to, and the
 * answer says the key each has.
 */
export const startFillRunAction = action(
  {
    permission: 'menu.fill_from_file',
    input: StartInput,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({
    input,
    person,
    access,
    can,
  }): Promise<
    | {
        readonly ok: true
        readonly runId: string
        readonly attributes: readonly FillAttributeMade[]
      }
    | Refused
  > => {
    const editor: Editor = { person, access, fill: can }
    const { itemIds, attributes = [], ...target } = input
    const answer = await withMenu(target, editor, async (menu, asked) => {
      const { scope, actor, signIn, may, trace } = asked
      const { venueId } = target
      const makeAttribute = async (attribute: Pick<FillAttribute, 'label' | 'guestsSee'>) => {
        const authority = await placeAuthorityOf({ ...signIn, signedInAt: person.signedInAt })
        return findOrCreateAttribute(getPool(), authority, { venueId, ...attribute }, trace)
      }
      const wanted = { itemIds, actor, attributes, may, makeAttribute }
      return startFillRun(scope, menu, wanted, await fillAuthorityOf(signIn))
    })
    if (answer.ok && answer.attributes.some(({ made }) => made)) {
      revalidateVenueScreens(target.venueId)
    }
    return answer
  },
)

/**
 * Saves up to 25 rows of an open run and says, in their order, what was really written of each. A
 * row left out does not stop the others.
 */
export const saveFillRowsAction = action(
  {
    permission: 'menu.fill_from_file',
    input: SaveInput,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({
    input,
    person,
    access,
    can,
  }): Promise<{ readonly ok: true; readonly rows: readonly FillRowResult[] } | Refused> => {
    const editor: Editor = { person, access, fill: can }
    const { rows, runId, ...target } = input
    const answer = await withMenu<{
      readonly ok: true
      readonly rows: readonly FillRowResult[]
    }>(target, editor, async (menu, asked) => {
      const { scope, actor, signIn, may, trace } = asked
      const makeTags = async (names: readonly string[]) => {
        const authority = await placeAuthorityOf({ ...signIn, signedInAt: person.signedInAt })
        return findOrCreateTags(getPool(), authority, { venueId: target.venueId, names }, trace)
      }
      const input = { runId, actor, rows, may, makeTags }
      return saveFillRows(scope, menu, input, await fillAuthorityOf(signIn))
    })
    if (answer.ok && answer.rows.some((row) => row.kind === 'saved')) {
      revalidateVenueScreens(target.venueId)
    }
    return answer
  },
)

/** Closes the run of a Save: nothing more is written under it. */
export const finishFillRunAction = action(
  {
    permission: 'menu.fill_from_file',
    input: RunInput,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({ input, person, access, can }): Promise<{ readonly ok: true } | Refused> => {
    const editor: Editor = { person, access, fill: can }
    const { runId, ...target } = input
    return withMenu(target, editor, async (_menu, { scope: { pool, tenantId }, actor, signIn }) =>
      finishEnrichmentRun(
        pool,
        tenantId,
        { ...target, runId, actor },
        await fillAuthorityOf(signIn),
      ),
    )
  },
)

/** A batch of an Undo: what it left as it is, with its name if it is still on the menu. */
export interface FillUndoBatch {
  readonly ok: true
  /** How many items of this batch have something put back. */
  readonly restored: number
  /** And how many sections. */
  readonly restoredSections: number
  readonly left: readonly (EnrichmentLeft & { readonly name: string | undefined })[]
  /**
   * With the last batch: the names of the attributes the upload wrote under that hold nothing now.
   * They stay in the venue's list.
   */
  readonly emptied: readonly string[]
  /** Send it as `from` for the next batch; null = the Undo has finished. */
  readonly next: number | null
}

/** Takes an upload back, 25 items a call; closes its run first. */
export const undoFillRunAction = action(
  {
    permission: 'menu.fill_from_file',
    input: UndoInput,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({ input, person, access, can }): Promise<FillUndoBatch | Refused> => {
    const editor: Editor = { person, access, fill: can }
    const { runId, from = 0, ...target } = input
    const answer = await withMenu<FillUndoBatch>(
      target,
      editor,
      async (menu, { scope, actor, signIn }) => {
        const { pool, tenantId } = scope
        const authority = await fillUndoAuthorityOf(signIn)
        const input = { ...target, runId, actor, from }
        const batch = await undoEnrichmentRun(pool, tenantId, input, authority)
        if (!batch.ok) return batch
        const nameOf = (id: string) =>
          [...menu.items, ...menu.menuSections].find((one) => one.id === id)?.name
        return {
          ...batch,
          left: batch.left.map((one) => ({ ...one, name: nameOf(one.itemId) })),
          emptied: menu.attributes
            .filter(({ key }) => batch.emptied.includes(key))
            .map((one) => attributeName(menu, one)),
        }
      },
    )
    if (answer.ok && answer.restored + answer.restoredSections > 0)
      revalidateVenueScreens(target.venueId)
    return answer
  },
)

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
  readonly sections: number
  readonly undone: boolean
}

/** The menu's uploads of the last 60 days that wrote something, newest first, 20 at most. */
export const listFillRunsAction = action(
  {
    permission: 'menu.fill_from_file',
    input: Scope,
    venue: (input) => input.venueId,
    refused,
    event: 'fill_action_failed',
  },
  async ({
    input,
    person,
    access,
    can,
  }): Promise<{ readonly ok: true; readonly runs: readonly FillRunView[] } | Refused> => {
    const editor: Editor = { person, access, fill: can }
    return withMenu(input, editor, async (_menu, { scope: { pool, tenantId, menuId }, fill }) => {
      const runs = await listEnrichmentRuns(pool, fill, menuId)
      const userOf = (actor: string) => actor.replace(/^user:/, '')
      const names = await authPersonNames(tenantId, [
        ...new Set(runs.map((run) => userOf(run.actor))),
      ])
      return {
        ok: true,
        runs: runs.map(({ runId, startedAt, actor, items, sections, undone }) => ({
          runId,
          at: startedAt.toISOString(),
          by: names.get(userOf(actor)) ?? null,
          byRestroTeam: actor.startsWith('operator:'),
          items,
          sections,
          undone,
        })),
      }
    })
  },
)
