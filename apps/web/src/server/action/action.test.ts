// The wrapper every server action and route is made through, against a real Postgres as the
// restro_app role. The session is the only fake.
import { newId } from '@restro/core'
import { roleRows } from '@restro/core/service/role-rows-testing'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { getPool } from '../db'
import { asked, seen } from '../security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '../security/tests/attack-world'
import { saveSongSettingsAction } from '../settings/songs-actions'
import { markNotPlayedAction, markPlayedAction, undoMarkAction } from '../songs/actions'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { action, declarationOf, type Refusal, route } from '.'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)

const refused = (why: readonly Refusal[]) => ({ ok: false as const, why })
const AtVenue = z.strictObject({ venueId: z.string() })

const features = action(
  {
    permission: 'venue.features',
    input: AtVenue,
    venue: ({ venueId }) => venueId,
    refused,
    event: 'test_failed',
  },
  async ({ input, can, person, actor }) => ({ ok: true as const, input, can, person, actor }),
)

describe.skipIf(!hasDatabase)('the wrapper (as the restro_app role)', () => {
  let owner: pg.Pool
  let org: SeededOrg
  let other: SeededOrg
  let tablet: string

  const askAs = (userId: string, role: string, more: Partial<typeof asked.person> = {}) => {
    asked.person = { userId, role, tenantId: org.tenantId, sessionId: 'session-own', ...more }
  }
  const asOwner = (more: Partial<typeof asked.person> = {}) => askAs(org.ownerId, 'owner', more)

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    org = await seedOrg(getPool(), owner, 'WRAPPER')
    other = await seedOrg(getPool(), owner, 'WRAPPED')
    tablet = org.venues[0].deviceSession
  }, 120_000)

  beforeEach(() => {
    seen.reset()
    asOwner()
  })

  afterAll(async () => {
    await removeOrgs(owner, [org, other])
    await owner.end()
  })

  const here = () => ({ venueId: org.venues[0].id })

  it('gives the work its input, the proof, who asks and who acts', async () => {
    const answer = await features(here())
    if (!answer.ok) throw new Error(answer.why.join())
    expect(answer.input).toEqual(here())
    expect(answer.can).toMatchObject({
      key: 'venue.features',
      tenantId: org.tenantId,
      venueId: here().venueId,
    })
    expect(answer.person.user.id).toBe(org.ownerId)
    expect(answer.actor).toEqual({
      kind: 'user',
      userId: org.ownerId,
      sessionId: asked.person?.sessionId,
    })
  })

  it('refuses a wrong input before it asks who it is', async () => {
    asked.person = null
    expect(await features({ venueId: 7 })).toEqual(refused(['invalid']))
    expect(seen.errors).toEqual([])
  })

  it('refuses without the permission, and at a venue of another organisation', async () => {
    const there = { venueId: other.venues[0].id }
    expect(await features(there)).toEqual(refused(['venue_missing']))
    askAs(org.memberId, 'member')
    expect(await features(here())).toEqual(refused(['not_allowed']))
    expect(await features(there)).toEqual(refused(['venue_missing', 'not_allowed']))
  })

  it('refuses a sign-in that is too weak', async () => {
    const rename = action(
      {
        permission: 'owner.rename',
        input: z.strictObject({ organizationId: z.string() }),
        organization: ({ organizationId }) => organizationId,
        refused,
        event: 'test_failed',
      },
      async () => ({ ok: true as const }),
    )
    const mine = { organizationId: org.tenantId }
    expect(await rename(mine)).toEqual({ ok: true })
    asOwner({ signedInAt: new Date(Date.now() - 16 * 60_000) })
    expect(await rename(mine)).toEqual(refused(['sign_in_again']))
    asOwner({ sessionId: tablet })
    expect(await rename(mine)).toEqual(refused(['own_sign_in_required']))
    // The screen was drawn in another organisation than the one they are in now.
    asOwner()
    expect(await rename({ organizationId: other.tenantId })).toEqual(
      refused(['other_organization']),
    )
  })

  it('takes the person a PIN names on a tablet only where the action says so', async () => {
    const made = (pinPerson?: true) =>
      action(
        {
          permission: 'songs.play',
          input: AtVenue,
          venue: ({ venueId }) => venueId,
          refused,
          event: 'test_failed',
          pinPerson,
        },
        async ({ actor }) => ({ ok: true as const, actor }),
      )
    const { staff } = org.venues[0]
    const name = (id: string | null) =>
      owner.query(
        `update restro.shared_devices set person_staff_member_id = $2::text,
                person_at = case when $2::text is null then null else now() end
          where session_id = $1`,
        [tablet, id],
      )
    asOwner({ sessionId: tablet })
    await owner.query(
      `update restro.venues
          set settings = jsonb_set(coalesce(settings, '{}'), '{modules}', $2::jsonb) where id = $1`,
      [
        org.venues[0].id,
        JSON.stringify({ ordering: true, reservations: true, song_requests: true }),
      ],
    )
    await roleRows(owner, org.tenantId).setPermissions(org.venues[0].role, [
      'night.view',
      'tables.open_close',
      'songs.queue',
    ])
    await name(staff)
    expect(await made(true)(here())).toEqual({
      ok: true,
      actor: { kind: 'staff', staffMemberId: staff, sessionId: tablet },
    })
    expect(await made()(here())).toEqual(refused(['not_allowed']))
    await name(null)
    expect(await made(true)(here())).toEqual(refused(['not_allowed']))
  })

  it('does not know a tablet of another venue, as before the wrapper', async () => {
    const [{ id: here }, { id: venueId }] = org.venues
    await owner.query(
      `update restro.venues
          set settings = jsonb_set(coalesce(settings, '{}'), '{modules}', $2::jsonb) where id = $1`,
      [venueId, JSON.stringify({ ordering: true, reservations: true, song_requests: true })],
    )
    asOwner({ sessionId: tablet })
    const mark = { venueId, songRequestId: newId('sq') }
    const unknown = { ok: false, error: 'actor_unknown' }
    expect(await markPlayedAction(mark)).toEqual(unknown)
    expect(await undoMarkAction(mark)).toEqual(unknown)
    expect(await markNotPlayedAction({ ...mark, reason: 'not_my_set' })).toEqual(unknown)
    expect(await saveSongSettingsAction({ venueId, requestsOn: true })).toEqual({
      ...unknown,
      details: {},
    })
    expect(await features({ venueId })).toEqual(refused(['actor_unknown', 'own_sign_in_required']))
    // At its own venue it is known, and a PIN or a sign-in is what is missing.
    expect(await features({ venueId: here })).toEqual(refused(['own_sign_in_required']))
  })

  it('answers for a failure, logs it, and lets a redirect through', async () => {
    const throwing = (error: unknown) =>
      action(
        {
          permission: 'venue.features',
          input: AtVenue,
          venue: ({ venueId }) => venueId,
          refused,
          event: 'test_failed',
        },
        async () => {
          throw error
        },
      )
    expect(await throwing(new Error('broken'))(here())).toEqual(refused(['failed']))
    expect(seen.errors).toEqual(['test_failed broken'])
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;/x' })
    await expect(throwing(redirect)(here())).rejects.toBe(redirect)
  })

  describe('a route', () => {
    const answers = (why: readonly Refusal[]) => Response.json(why, { status: 400 })
    const GET = route(
      {
        permission: 'records.export',
        read: (request: Request, params: { venueId: string }) =>
          request.headers.has('x-no') ? new Response('no', { status: 418 }) : params,
        input: AtVenue,
        venue: ({ venueId }) => venueId,
        refused: answers,
        event: 'test_failed',
      },
      async ({ request, input }) => Response.json({ url: request.url, input }),
    )
    const call = (venueId: string, headers: Record<string, string> = {}) =>
      GET(new Request('https://x.test/f', { headers }), { params: Promise.resolve({ venueId }) })

    it('asks who it is first, then reads the request, then the permission', async () => {
      const passed = await call(here().venueId)
      expect(await passed.json()).toEqual({ url: 'https://x.test/f', input: here() })
      expect((await call(here().venueId, { 'x-no': '1' })).status).toBe(418)
      expect(await (await call(other.venues[0].id)).json()).toEqual(['venue_missing'])
      askAs(org.memberId, 'member')
      expect(await (await call(here().venueId)).json()).toEqual(['not_allowed'])
      asked.person = null
      expect(await (await call(here().venueId, { 'x-no': '1' })).json()).toEqual(['not_signed_in'])
    })
  })
})

describe('a public one', () => {
  it('is the function itself, with its reason kept', async () => {
    const plain = async (locale: string) => locale.length
    const open = action({ public: 'Everybody may choose the language they read.' }, plain)
    expect(await open('bg')).toBe(2)
    expect(declarationOf(open)).toEqual({ public: 'Everybody may choose the language they read.' })
    expect(declarationOf(features)).toMatchObject({ permission: 'venue.features' })
    expect(declarationOf(async () => null)).toBeUndefined()
  })

  it('is refused without a reason', () => {
    expect(() => action({ public: '  ' }, async () => null)).toThrow('reason')
    expect(() => route({ public: '' }, async () => new Response())).toThrow('reason')
  })
})
