// The shipped roles are stored under English names; the screen words them itself, and a role the
// venue has renamed keeps the venue's own name.
import { describe, expect, it, vi } from 'vitest'

const chosen = vi.hoisted(() => ({ tabletRoles: [] as object[] }))
vi.mock('@/server/composer/access', () => ({
  standingToShow: async () => ({ whyNot: () => [] }),
}))
vi.mock('@/server/settings/staff-view', () => ({
  loadStaffView: async () => ({ roles: [], devices: [], tabletRoles: chosen.tabletRoles }),
}))
vi.mock('@/server/settings/team-view', () => ({ loadTeamView: async () => ({}) }))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => `said:${key}` }))

const { StaffSection } = await import('./staff-section')

async function tabletRoleNames(...roles: object[]) {
  chosen.tabletRoles = roles
  const drawn = await StaffSection({
    tenantId: 't',
    venue: { id: 'v', name: 'Venue' } as Parameters<typeof StaffSection>[0]['venue'],
    userId: 'u',
    sessionId: 's',
    email: 'a@example.com',
  })
  const { view } = drawn.props as { view: { tabletRoles: { name: string }[] } }
  return view.tabletRoles.map((role) => role.name)
}

describe('the names of the roles a tablet can be given', () => {
  it('words the shipped Shared tablet role, made or not yet made', async () => {
    const shipped = { ref: 'shared_tablet', name: 'Shared tablet', kind: 'shared_tablet' }
    expect(await tabletRoleNames(shipped)).toEqual(['said:sf_role_default.shared_tablet'])
  })

  it("keeps the venue's own name for one it renamed", async () => {
    const renamed = { ref: 'rl_1', name: 'Bar screen', kind: 'shared_tablet' }
    expect(await tabletRoleNames(renamed)).toEqual(['Bar screen'])
  })
})
