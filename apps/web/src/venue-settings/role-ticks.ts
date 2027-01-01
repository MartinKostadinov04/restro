// What the roles page may tick, worked out from core's list and its answer about one role (#1279).
// Pure: the same rules the command refuses with, so nothing is offered that ends in a refusal.
import {
  PERMISSION_AREAS,
  PERMISSION_GROUPS,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionGroup,
  type PermissionKey,
  VIEW_PERMISSIONS,
  withDependents,
  withNeeds,
} from '@restro/core'

export type Lang = 'en' | 'bg'

/** Every permission a club ever sees. The owners' own is only the Owner role's. */
export const CLUB_PERMISSIONS: readonly PermissionKey[] = PERMISSION_KEYS.filter(
  (key) => PERMISSION_LIST[key].place !== 'restro',
)

/** The areas and their groups, in the list's order; Restro's own is not a club's. */
export const AREAS = Object.entries(PERMISSION_AREAS)
  .filter(([, area]) => area.place !== 'restro')
  .map(([id, area]) => ({
    id,
    label: area.label,
    groups: (Object.keys(PERMISSION_GROUPS) as PermissionGroup[]).filter(
      (group) => PERMISSION_GROUPS[group].area === id,
    ),
  }))

/** The permissions of a group a role can show; `owners`: with the one only owners hold. */
export function groupKeys(group: PermissionGroup, owners = false): PermissionKey[] {
  return CLUB_PERMISSIONS.filter(
    (key) => PERMISSION_LIST[key].group === group && (owners || key !== 'owner.owners'),
  )
}

/** Of `keys`, those a search finds: by their own name, or all of them where their group's matches. */
export function searchKeys(
  query: string,
  lang: Lang,
  group: PermissionGroup,
  keys: readonly PermissionKey[],
): readonly PermissionKey[] {
  const wanted = query.trim().toLocaleLowerCase(lang)
  if (wanted === '') return keys
  const has = (text: string) => text.toLocaleLowerCase(lang).includes(wanted)
  if (has(PERMISSION_GROUPS[group].label[lang])) return keys
  return keys.filter((key) => has(PERMISSION_LIST[key].label[lang]))
}

/** What stands between the viewer and this role's ticks. */
export interface Limits {
  /** What the role holds. */
  readonly held: ReadonlySet<string>
  /** What the viewer may not add (core's `cantAdd`). */
  readonly cantAdd: Partial<Record<PermissionKey, unknown>>
  /** Somebody who has the role holds more than the viewer: nothing comes out. */
  readonly holderHoldsMore: boolean
}

/** The first of a tick's permissions (itself and what it needs) the viewer may not add, or null. */
export function blockedBy(limits: Limits, key: PermissionKey): PermissionKey | null {
  return (
    withNeeds([key]).find((needed) => !limits.held.has(needed) && needed in limits.cantAdd) ?? null
  )
}

export const CHOICES = ['none', 'view', 'all'] as const
export type Choice = (typeof CHOICES)[number]

export interface GroupChoice {
  readonly choice: Choice
  readonly add: readonly PermissionKey[]
  readonly remove: readonly PermissionKey[]
  /** How many of the group the choice had to leave as they are. */
  readonly left: number
  /** It would change nothing, though the group isn't so yet. */
  readonly locked: 'sf_cant_give' | 'sf_holder_more' | null
}

/** "None", "View only" where the group has something to see, and "Everything". */
export function groupChoices(
  group: PermissionGroup,
  limits: Limits,
): { readonly selected: Choice | null; readonly choices: readonly GroupChoice[] } {
  const keys = groupKeys(group)
  const seeing = keys.filter((key) => VIEW_PERMISSIONS.includes(key))
  const targets: Record<Choice, readonly PermissionKey[]> = {
    none: [],
    view: seeing,
    all: keys,
  }
  const offered = CHOICES.filter((choice) => choice !== 'view' || seeing.length > 0)
  const held = keys.filter((key) => limits.held.has(key))
  const same = (target: readonly PermissionKey[]) =>
    target.length === held.length && target.every((key) => limits.held.has(key))
  const choices = offered.map((choice): GroupChoice => {
    const wantAdd = targets[choice].filter((key) => !limits.held.has(key))
    const wantRemove = choice === 'all' ? [] : held.filter((key) => !targets[choice].includes(key))
    const add = wantAdd.filter((key) => blockedBy(limits, key) === null)
    // Taking one out takes out what needs it: never something the same choice is adding.
    const gone = new Set<PermissionKey>(limits.holderHoldsMore ? [] : wantRemove)
    const clash = withDependents(gone).some((key) => add.includes(key))
    const remove = clash ? [] : [...gone]
    const left = wantAdd.length - add.length + (wantRemove.length - remove.length)
    const idle = add.length === 0 && remove.length === 0 && !same(targets[choice])
    const locked = idle
      ? wantRemove.length > 0 && limits.holderHoldsMore
        ? 'sf_holder_more'
        : 'sf_cant_give'
      : null
    return { choice, add, remove, left, locked }
  })
  return { selected: offered.find((choice) => same(targets[choice])) ?? null, choices }
}

/** The keys a `role.save` answer names: one string with commas, split over `added`, `added2`… */
export function listedKeys(
  details: Readonly<Record<string, unknown>>,
  name: 'added' | 'removed' | 'alsoAdded' | 'alsoRemoved',
): PermissionKey[] {
  const part = new RegExp(`^${name}\\d*$`)
  return Object.entries(details)
    .filter(([key]) => part.test(key))
    .flatMap(([, value]) => String(value).split(','))
    .filter((key): key is PermissionKey => Object.hasOwn(PERMISSION_LIST, key))
}
