// switchOrganization (lane 6 step 0, S1): a shared device stays its own organisation's device, and
// a person's own sign-in still switches. Better Auth's `/organization/set-active` is closed over
// HTTP (auth.ts), so these server actions are the only ways to switch.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({
  device: false,
  team: false,
  enterAsTeam: vi.fn(async () => true),
  leaveAsTeam: vi.fn(async () => true),
  setActive: vi.fn(),
  redirect: vi.fn(),
}))

vi.mock('./session', () => ({
  requireAccess: async () => ({
    user: { id: 'us_1' },
    sessionId: 'se_1',
    restroTeam: world.team,
    organization: { id: 'tn_A' },
    organizations: [{ id: 'tn_A' }, { id: 'tn_B' }],
  }),
}))
vi.mock('./staff/shared-device', () => ({ onSharedDevice: async () => world.device }))
vi.mock('./staff/team', () => ({
  enterAsTeam: world.enterAsTeam,
  leaveAsTeam: world.leaveAsTeam,
}))
vi.mock('./auth', () => ({ getAuth: () => ({ api: { setActiveOrganization: world.setActive } }) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: world.redirect }))

import {
  enterOrganization,
  leaveOrganization,
  returnToOrganization,
  switchOrganization,
} from './actions'

beforeEach(() => {
  world.team = false
  world.enterAsTeam.mockClear()
  world.leaveAsTeam.mockClear()
})

describe('switchOrganization', () => {
  beforeEach(() => {
    world.setActive.mockReset()
    world.redirect.mockReset()
  })

  it('switches a person to another organisation they belong to', async () => {
    world.device = false
    await switchOrganization('tn_B')
    expect(world.setActive).toHaveBeenCalledWith(
      expect.objectContaining({ body: { organizationId: 'tn_B' } }),
    )
    expect(world.redirect).toHaveBeenCalledWith('/venues')
  })

  it('refuses a shared device, even to an organisation the account belongs to', async () => {
    world.device = true
    await switchOrganization('tn_B')
    expect(world.setActive).not.toHaveBeenCalled()
    expect(world.redirect).not.toHaveBeenCalled()
  })

  it('refuses an organisation the person does not belong to', async () => {
    world.device = false
    await switchOrganization('tn_C')
    expect(world.setActive).not.toHaveBeenCalled()
  })

  it('refuses Restro’s team: it enters, and the Log says so', async () => {
    world.device = false
    world.team = true
    await switchOrganization('tn_B')
    expect(world.setActive).not.toHaveBeenCalled()
    expect(world.enterAsTeam).not.toHaveBeenCalled()
    expect(world.redirect).not.toHaveBeenCalled()
  })
})

describe('entering and leaving as Restro’s team', () => {
  const signIn = { userId: 'us_1', sessionId: 'se_1' }

  it('enters an organisation, also after the password is typed again', async () => {
    world.team = true
    expect(await enterOrganization('tn_C')).toEqual({ ok: true })
    expect(await returnToOrganization('tn_C')).toEqual({ ok: true })
    expect(world.enterAsTeam.mock.calls).toEqual([
      [signIn, 'tn_C'],
      [signIn, 'tn_C'],
    ])
    expect(world.setActive).not.toHaveBeenCalled()
  })

  it('does nothing in the organisation it is already in', async () => {
    world.team = true
    expect(await enterOrganization('tn_A')).toEqual({ ok: true })
    expect(world.enterAsTeam).not.toHaveBeenCalled()
  })

  it('refuses everybody else, and what is not an id', async () => {
    expect(await enterOrganization('tn_A')).toEqual({ ok: false })
    expect(await leaveOrganization()).toEqual({ ok: false })
    world.team = true
    expect(await enterOrganization({ id: 'tn_C' } as never)).toEqual({ ok: false })
    expect(world.enterAsTeam).not.toHaveBeenCalled()
    expect(world.leaveAsTeam).not.toHaveBeenCalled()
  })

  it('leaves', async () => {
    world.team = true
    expect(await leaveOrganization()).toEqual({ ok: true })
    expect(world.leaveAsTeam).toHaveBeenCalledWith(signIn)
  })
})

describe('returnToOrganization', () => {
  beforeEach(() => {
    world.setActive.mockReset()
    world.redirect.mockReset()
  })

  it("puts a person's fresh sign-in back in their organisation, where they are", async () => {
    world.device = false
    expect(await returnToOrganization('tn_B')).toEqual({ ok: true })
    expect(world.setActive).toHaveBeenCalledWith(
      expect.objectContaining({ body: { organizationId: 'tn_B' } }),
    )
    expect(world.redirect).not.toHaveBeenCalled()
  })

  it('refuses a shared device', async () => {
    world.device = true
    expect(await returnToOrganization('tn_B')).toEqual({ ok: false })
    expect(world.setActive).not.toHaveBeenCalled()
  })

  it('refuses an organisation the person does not belong to', async () => {
    world.device = false
    expect(await returnToOrganization('tn_C')).toEqual({ ok: false })
    expect(world.setActive).not.toHaveBeenCalled()
  })
})
