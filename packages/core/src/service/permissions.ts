// The kinds of role (D212). A role is a named set of the permissions in `src/access`; a kind marks
// a default role Restro ships, and the Owner safeguards. It decides nothing else.
//
// Pure data: no I/O.

/** The default roles every venue has (D122 §7; decision log 4.4: the names are Martin's). */
export const DEFAULT_ROLE_KINDS = ['staff', 'manager', 'owner'] as const

/** One default role. */
export type DefaultRoleKind = (typeof DEFAULT_ROLE_KINDS)[number]

/** True for a default role's kind. */
export function isDefaultRoleKind(value: unknown): value is DefaultRoleKind {
  return typeof value === 'string' && (DEFAULT_ROLE_KINDS as readonly string[]).includes(value)
}

/** The stored name of each default role; a screen words it through its own strings. */
export const DEFAULT_ROLE_NAMES: Readonly<Record<DefaultRoleKind, string>> = {
  staff: 'Staff',
  manager: 'Manager',
  owner: 'Owner',
}
