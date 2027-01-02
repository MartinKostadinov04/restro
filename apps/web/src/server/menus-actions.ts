'use server'

// The venue's menus in Settings › General (brief S4; D88, D90, D91; adjustments M1): thin server
// actions over core's menu writers: Zod
// first (the tenant is the person's organisation, never the request's),
// then the writer. Each is made with `action()` and names its own permission (D212). A writer's refusal
// comes back as its own code (`till_venue`: a POS venue's menus are the till's, D88: no add,
// delete, restore or import there; `menu_live`: the live menu is not binned).
//
// "Set live" moves the live pointer and queues a publish of that menu in the same write (D90:
// switching the live menu publishes it), with the person as the actor, as the Publish bar does.

import {
  idSchema,
  JOB_NAMES,
  type JobPayload,
  MAX_MENU_NAME_LENGTH,
  type TenantId,
} from '@restro/core'
import {
  createMenu,
  deleteMenu,
  importMenu,
  listMenus,
  type MenuSummary,
  type MenuWriteError,
  moveMenu,
  renameMenu,
  restoreMenu,
  setLiveMenu,
} from '@restro/core/apply'
import { z } from 'zod'
import { action, type Person, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getPool } from './db'
import { enqueueJobIn } from './jobs'
import { logError } from './log'
import { copyAuthorityOf, placeAuthorityOf, refusedPermission } from './menu-authority'
import { type PersonRecord, personRecord } from './restro-record'
import type { SignIn } from './staff/acting'
import { listVenues, venueHasTill } from './venues'

/** What every menu action answers. */
export type MenuActionResult =
  | { readonly ok: true; readonly menu: MenuSummary }
  | { readonly ok: false; readonly error: MenuWriteError | 'not_allowed' | 'invalid' | 'failed' }

/** What "Set live" answers: also whether the publish of the menu was queued. */
export type SetLiveMenuActionResult =
  | { readonly ok: true; readonly menu: MenuSummary; readonly queued: boolean }
  | Extract<MenuActionResult, { ok: false }>

const venueId = idSchema('vn')
const menuId = idSchema('nd')
/** A header name: blank means the venue's name (core trims and checks it again). */
const menuName = z.string().max(MAX_MENU_NAME_LENGTH * 4)

type Failure = Extract<MenuActionResult, { ok: false }>
type Success = Extract<MenuActionResult, { ok: true }>

/** The signed-in person a menu writer runs for. */
type SignInOf = SignIn & { readonly signedInAt: Date }

const signInOf = ({ organization, user, sessionId, signedInAt }: Person): SignInOf => ({
  tenantId: organization.id,
  userId: user.id,
  sessionId,
  signedInAt,
})

function refused(why: readonly Refusal[]): Failure {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  if (why.every((reason) => reason === 'venue_missing')) {
    return { ok: false, error: 'unknown_venue' }
  }
  return { ok: false, error: 'not_allowed' }
}

/** Runs one writer for the signed-in person's organisation. */
async function run<T extends { readonly ok: true }>(
  person: Person,
  label: string,
  revalidate: string,
  write: (
    tenantId: string,
    record: PersonRecord,
    signIn: SignInOf,
  ) => Promise<T | { readonly ok: false; readonly error: MenuWriteError }>,
): Promise<T | Failure> {
  try {
    const signIn = signInOf(person)
    const record = await personRecord(signIn)
    const result = await write(signIn.tenantId, record, signIn)
    if (!result.ok) return { ok: false, error: result.error }
    revalidateVenueScreens(revalidate)
    return result
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
    logError(label, error)
    return { ok: false, error: 'failed' }
  }
}

/** The summary core answers, without the writer's extra fields. */
const summary = <R extends { readonly ok: true; readonly menu: MenuSummary }>(result: R) => ({
  ok: true as const,
  menu: result.menu,
})

const CreateInput = z.strictObject({ venueId, name: menuName.optional() })

/** Adds a menu to a hand-made venue (D88); the venue's first menu becomes its live one. */
export const createMenuAction = action(
  {
    permission: 'menu.menu_edit',
    input: CreateInput,
    venue: (input) => input.venueId,
    refused,
    event: 'menu_create_failed',
  },
  async ({ input, person }): Promise<MenuActionResult> => {
    const { venueId: venue, name } = input
    return run<Success>(
      person,
      'menu_create_failed',
      venue,
      async (_tenantId, { trace }, signIn) => {
        const result = await createMenu(
          getPool(),
          await placeAuthorityOf({ ...signIn, venueId: venue }),
          { venueId: venue, name: name ?? null },
          trace,
        )
        return result.ok ? summary(result) : result
      },
    )
  },
)

const RenameInput = z.strictObject({ venueId, menuId, name: menuName })

/** Sets a menu's header name (blank = the venue's name). */
export const renameMenuAction = action(
  {
    permission: 'menu.menu_edit',
    input: RenameInput,
    venue: (input) => input.venueId,
    refused,
    event: 'menu_rename_failed',
  },
  async ({ input, person }): Promise<MenuActionResult> => {
    const { venueId: venue, menuId: menu, name } = input
    return run<Success>(
      person,
      'menu_rename_failed',
      venue,
      async (_tenantId, { trace }, signIn) => {
        const result = await renameMenu(
          getPool(),
          await placeAuthorityOf({ ...signIn, venueId: venue }),
          { venueId: venue, menuId: menu, name },
          trace,
        )
        return result.ok ? summary(result) : result
      },
    )
  },
)

const MoveInput = z.strictObject({
  venueId,
  menuId,
  position: z.union([z.literal('end'), z.strictObject({ before: menuId })]),
})

/** Moves a menu in the venue's order: to the end, or just before another menu. */
export const moveMenuAction = action(
  {
    permission: 'menu.menu_edit',
    input: MoveInput,
    venue: (input) => input.venueId,
    refused,
    event: 'menu_move_failed',
  },
  async ({ input, person }): Promise<MenuActionResult> => {
    const { venueId: venue, menuId: menu, position } = input
    return run<Success>(person, 'menu_move_failed', venue, async (_tenantId, { trace }, signIn) => {
      const result = await moveMenu(
        getPool(),
        await placeAuthorityOf({ ...signIn, venueId: venue }),
        { venueId: venue, menuId: menu, position },
        trace,
      )
      return result.ok ? summary(result) : result
    })
  },
)

const MenuInput = z.strictObject({ venueId, menuId })

/** Moves a hand-made venue's menu to the bin (D91); the live menu is refused (`menu_live`). */
export const deleteMenuAction = action(
  {
    permission: 'menu.menu_delete',
    input: MenuInput,
    venue: (input) => input.venueId,
    refused,
    event: 'menu_delete_failed',
  },
  async ({ input, person }): Promise<MenuActionResult> => {
    const { venueId: venue, menuId: menu } = input
    return run<Success>(
      person,
      'menu_delete_failed',
      venue,
      async (_tenantId, { trace }, signIn) => {
        const result = await deleteMenu(
          getPool(),
          await placeAuthorityOf({ ...signIn, venueId: venue }),
          { venueId: venue, menuId: menu },
          trace,
        )
        return result.ok ? summary(result) : result
      },
    )
  },
)

/** Brings a binned menu back (hand-made venues). */
export const restoreMenuAction = action(
  {
    permission: 'menu.menu_delete',
    input: MenuInput,
    venue: (input) => input.venueId,
    refused,
    event: 'menu_restore_failed',
  },
  async ({ input, person }): Promise<MenuActionResult> => {
    const { venueId: venue, menuId: menu } = input
    return run<Success>(
      person,
      'menu_restore_failed',
      venue,
      async (_tenantId, { trace }, signIn) => {
        const result = await restoreMenu(
          getPool(),
          await placeAuthorityOf({ ...signIn, venueId: venue }),
          { venueId: venue, menuId: menu },
          trace,
        )
        return result.ok ? summary(result) : result
      },
    )
  },
)

/**
 * Makes a menu the venue's live one and publishes it (D88, D90): `setLiveMenu` moves the pointer
 * and queues a manual publish of the menu with it, as "Publish" would. When the queue is down the
 * menu is live all the same (`queued: false`): the Publish bar then offers to publish it. A menu
 * that already is live publishes nothing.
 */
export const setLiveMenuAction = action(
  {
    permission: 'menu.menu_live',
    input: MenuInput,
    venue: (input) => input.venueId,
    refused,
    event: 'menu_set_live_failed',
  },
  async ({ input, person }): Promise<SetLiveMenuActionResult> => {
    const { venueId: venue, menuId: menu } = input
    return run<Extract<SetLiveMenuActionResult, { ok: true }>>(
      person,
      'menu_set_live_failed',
      venue,
      async (tenantId, { trace }, signIn) => {
        const result = await setLiveMenu(
          getPool(),
          await placeAuthorityOf({ ...signIn, venueId: venue }),
          { venueId: venue, menuId: menu },
          trace,
          async (queue, actor) => {
            const publish: JobPayload<typeof JOB_NAMES.publishMenu> = {
              tenantId: tenantId as TenantId,
              menuId: menu,
              venueId: venue,
              reason: 'manual',
              actor,
            }
            try {
              await enqueueJobIn(queue, JOB_NAMES.publishMenu, publish)
            } catch (error) {
              logError('menu_set_live_not_published', error)
              throw error
            }
          },
        )
        return result.ok ? { ...summary(result), queued: result.queued } : result
      },
    )
  },
)

const ImportInput = z.strictObject({
  fromVenueId: venueId,
  fromMenuId: menuId,
  toVenueId: venueId,
  name: menuName.optional(),
})

/** Copies a hand-made venue's menu into another hand-made venue, once (D88, "Import menu"). */
export const importMenuAction = action(
  {
    permission: 'menu.menu_copy',
    input: ImportInput,
    venue: (input) => input.toVenueId,
    refused,
    event: 'menu_import_failed',
  },
  async ({ input, person }): Promise<MenuActionResult> => {
    const { fromVenueId, fromMenuId, toVenueId, name } = input
    return run<Success>(
      person,
      'menu_import_failed',
      toVenueId,
      async (tenantId, { actor, trace }, signIn) => {
        const result = await importMenu(
          getPool(),
          tenantId,
          {
            fromVenueId,
            fromMenuId,
            toVenueId,
            ...(name === undefined ? {} : { name }),
            actor,
          },
          await copyAuthorityOf({ ...signIn, venueId: toVenueId, fromVenueId }),
          { trace },
        )
        return result.ok ? summary(result) : result
      },
    )
  },
)

/** A venue a menu can be imported from, with its menus in use. */
export interface ImportSource {
  readonly venueId: string
  readonly name: string
  readonly menus: readonly { readonly id: string; readonly name: string }[]
}

export type ImportSourcesResult =
  | { readonly ok: true; readonly venues: readonly ImportSource[] }
  | { readonly ok: false; readonly error: 'not_allowed' | 'invalid' | 'failed' }

/**
 * What "Import from another venue" offers (D88): the organisation's other hand-made venues that
 * have a menu, each with its menus in use (a menu without a header name shows the venue's name).
 * Venues fed by a till are left out: their menus cannot be copied.
 */
export const listImportSourcesAction = action(
  {
    permission: 'menu.menu_copy',
    input: venueId,
    venue: (input) => input,
    refused: (why): ImportSourcesResult => {
      if (why.includes('failed')) return { ok: false, error: 'failed' }
      if (why.includes('invalid')) return { ok: false, error: 'invalid' }
      return { ok: false, error: 'not_allowed' }
    },
    event: 'menu_import_sources_failed',
  },
  async ({ input: toVenueId, person, access }): Promise<ImportSourcesResult> => {
    const { organization } = person
    const pool = getPool()
    const sources: ImportSource[] = []
    for (const venue of await listVenues(organization.id)) {
      if (venue.id === toVenueId) continue
      if (await venueHasTill(organization.id, venue.id)) continue
      const see = access.check('menu.see', { venueId: venue.id })
      if (see === null) continue
      const menus = await listMenus(pool, see)
      if (menus.length === 0) continue
      sources.push({
        venueId: venue.id,
        name: venue.name,
        menus: menus.map((menu) => ({ id: menu.id, name: menu.name ?? venue.name })),
      })
    }
    return { ok: true, venues: sources }
  },
)
