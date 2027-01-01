// What a settings change answers somebody who may not make it (D212): only whoever holds the
// permission is asked for their password; anybody else reads that their role doesn't include it.
import type { PermissionKey } from '@restro/core'
import { standingOfPerson } from '@restro/core/service/access-testing'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../db', () => ({ getPool: () => ({}) }))
vi.mock('../session', () => ({ requireTenant: vi.fn() }))
vi.mock('../staff/acting', () => ({ isRestroTeam: vi.fn() }))
vi.mock('../venues', () => ({ getVenue: vi.fn() }))

const { refusedSettings } = await import('./scope')

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
type Input = Parameters<typeof standingOfPerson>[0]

/** Why somebody with these permissions may not change the rules of ordering. */
function why(keys: readonly PermissionKey[], fresh: boolean) {
  const standing = standingOfPerson(
    {
      tenantId: 'tn_0123456789ABCDEFGHIJKL',
      venues: [
        { venueId: VENUE, modules: { ordering: true, reservations: true, song_requests: true } },
      ],
      roles: [{ kind: null, venueId: VENUE, keys }] as unknown as Input['roles'],
      wayIn: { way: 'session', fresh } as unknown as Input['wayIn'],
      who: { kind: 'person', staffMemberId: null, userId: 'u1' },
    },
    fresh,
  )
  return standing.whyNot('venue.order_rules', { venueId: VENUE })
}

const said = (reasons: ReturnType<typeof why>) => {
  const answer = refusedSettings(reasons)
  return answer.ok ? 'ok' : answer.error
}

describe('a settings change somebody may not make', () => {
  it('asks for the password of whoever holds the permission', () => {
    expect(said(why(['venue.see', 'venue.order_rules'], false))).toBe('sign_in_again')
  })

  it("says their role doesn't include it, however old the sign-in", () => {
    expect(why(['venue.see'], false)).toContain('sign_in_again')
    expect(said(why(['venue.see'], false))).toBe('permission_denied')
    expect(said(why(['venue.see'], true))).toBe('permission_denied')
  })
})
