// The shipped roles are stored under English names; a screen words them itself. One a club renamed,
// or made, keeps its own name.
import { shippedRole } from '@restro/core'

/** The shipped kinds with words of their own, and the key each takes under `sf_role_default`. */
const WORDED = {
  staff: 'staff',
  manager: 'manager',
  admin: 'admin',
  owner: 'owner',
  venue_owner: 'owner',
  shared_tablet: 'shared_tablet',
} as const

export function roleName(
  t: (key: `sf_role_default.${(typeof WORDED)[keyof typeof WORDED]}`) => string,
  name: string,
  kind: string | null,
): string {
  if (kind === null || !Object.hasOwn(WORDED, kind)) return name
  const key = kind as keyof typeof WORDED
  return name === shippedRole(key).name ? t(`sf_role_default.${WORDED[key]}`) : name
}
