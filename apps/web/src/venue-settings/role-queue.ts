// What one person did to one role and what of it is stored (#1279). Pure. It keeps the last stored
// state with its version and the steps not stored yet, in the order they were made; the screen is
// always the one with the other applied, by core's own rules for what needs what. One step is one
// save, sent from the version the answer before it left.
import { changedKeys, type PermissionKey } from '@restro/core'

export interface RoleState {
  readonly ref: string
  readonly version: number
  readonly name: string
  readonly permissions: readonly string[]
}

export type Change =
  /** A tick, an untick or a group's level; an "Undo" takes an earlier one back. */
  | {
      readonly kind: 'ticks' | 'undo'
      readonly add: readonly PermissionKey[]
      readonly remove: readonly PermissionKey[]
    }
  | { readonly kind: 'name'; readonly name: string }
  /** Back to what Restro ships: these. */
  | { readonly kind: 'reset'; readonly permissions: readonly PermissionKey[] }

export type Step = Change & { readonly id: number }

export interface Row {
  readonly stored: RoleState
  readonly steps: readonly Step[]
  readonly made: number
}

/** What the server answered to the first step, or what the person did about the password. */
export type Outcome =
  | {
      readonly ok: true
      readonly roleId?: string | undefined
      /** Absent for a reset, which the command answers without one. */
      readonly version?: number | undefined
      readonly added?: readonly PermissionKey[]
      readonly removed?: readonly PermissionKey[]
    }
  | { readonly ok: false; readonly error: string }

export interface Settled {
  readonly row: Row
  /** The steps that are not stored and never will be: each has to be said. */
  readonly dropped: readonly Step[]
}

export const newRow = (stored: RoleState): Row => ({ stored, steps: [], made: 0 })

function applied(state: RoleState, step: Step): RoleState {
  if (step.kind === 'name') return { ...state, name: step.name }
  if (step.kind === 'reset') return { ...state, permissions: step.permissions }
  const change = changedKeys(state.permissions, step)
  if (change === null) return state
  // A permission of a later release stays where it is, as the command leaves it.
  const known = new Set<string>(change.keys)
  const gone = new Set<string>(change.removed)
  return {
    ...state,
    permissions: [
      ...change.keys,
      ...state.permissions.filter((key) => !known.has(key) && !gone.has(key)),
    ],
  }
}

/** What the screen shows. */
export const shown = (row: Row): RoleState => row.steps.reduce(applied, row.stored)

/**
 * The page's reading of the role, taken when it is newer than what is kept and nothing waits: a
 * step made over the old role is never sent with the version of somebody else's change.
 */
export const adopt = (row: Row, page: RoleState): Row =>
  row.steps.length === 0 && page.version > row.stored.version ? { ...row, stored: page } : row

export function push(row: Row, change: Change): Row {
  const id = row.made + 1
  return { ...row, steps: [...row.steps, { ...change, id }], made: id }
}

/** The save the first waiting step makes, or null when nothing waits. */
export function request(row: Row) {
  const step = row.steps[0]
  if (step === undefined) return null
  const { ref: roleId, version } = row.stored
  if (step.kind === 'reset') return { kind: 'reset' as const, roleId }
  const ticks = step.kind === 'name' ? { add: [], remove: [] } : step
  return {
    kind: 'save' as const,
    roleId,
    version,
    ...(step.kind === 'name' ? { name: step.name } : {}),
    add: [...ticks.add],
    remove: [...ticks.remove],
  }
}

export function settle(row: Row, outcome: Outcome): Settled {
  const [step, ...rest] = row.steps
  if (step === undefined) return { row, dropped: [] }
  if (!outcome.ok) {
    // The password is asked for and the row goes on: nothing is lost.
    if (outcome.error === 'sign_in_again') return { row, dropped: [] }
    // Somebody else's change: nothing that was made over the old role is written over theirs. A
    // role that is gone takes the rest with it, said once.
    if (outcome.error === 'role_changed' || outcome.error === 'role_missing') {
      return { row: { ...row, steps: [] }, dropped: row.steps }
    }
    return { row: { ...row, steps: rest }, dropped: [step] }
  }
  const before = row.stored
  const gone = new Set<string>(outcome.removed)
  const stored: RoleState = {
    ref: outcome.roleId ?? before.ref,
    version: Math.max(before.version, outcome.version ?? before.version + 1),
    name: step.kind === 'name' ? step.name : before.name,
    permissions:
      step.kind === 'reset'
        ? step.permissions
        : [
            ...new Set([
              ...before.permissions.filter((key) => !gone.has(key)),
              ...(outcome.added ?? []),
            ]),
          ],
  }
  return { row: { ...row, stored, steps: rest }, dropped: [] }
}

/** The password was not given: everything waiting goes back. */
export const cancel = (row: Row): Settled => ({
  row: { ...row, steps: [] },
  dropped: row.steps,
})

/** The change that takes one stored save back. */
export const inverse = (
  added: readonly PermissionKey[],
  removed: readonly PermissionKey[],
): Change => ({ kind: 'undo', add: removed, remove: added })

/**
 * Whether an "Undo" can still be offered: it asks for nothing that contradicts itself and it would
 * change something.
 */
export function undoFits(row: Row, undo: Change): boolean {
  if (undo.kind !== 'undo') return false
  const change = changedKeys(shown(row).permissions, undo)
  return change !== null && change.added.length + change.removed.length > 0
}
