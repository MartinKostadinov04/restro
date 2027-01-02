// Tenancy and roles on the route handlers that aren't server actions (the repair-review's A7), on a
// real Postgres as restro_app: the CSV downloads, the QR file, the upload, the two file routes.

import { newId } from '@restro/core'
import { finishJobRun, startJobRun } from '@restro/core/apply'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import { DEFAULT_ROLE_PERMISSIONS, newPermissionsOfRole } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { GET as assetFile } from '../../../app/api/assets/file/[...key]/route'
import { POST as upload } from '../../../app/api/assets/route'
import { GET as qrFile } from '../../../app/api/tables/[tableId]/qr/route'
import { GET as screenChanges } from '../../../app/api/venues/[venueId]/changes/route'
import { GET as exportFile } from '../../../app/api/venues/[venueId]/export/route'
import { GET as nightFile } from '../../../app/api/venues/[venueId]/night/route'
import { GET as publisherState } from '../../../app/api/venues/[venueId]/publisher/route'
import { GET as cdnFile } from '../../../app/cdn/[...path]/route'
import { getPool } from '../db'
import { drawnMark } from '../screen-mark'
import {
  archiveRoleAction,
  duplicateRoleAction,
  linkAccountAction,
  removeForGoodAction,
  removeFromVenueAction,
  saveRoleAction,
} from '../settings/staff-actions'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { paymentEvidenceAction } from '../tonight/payment-actions'
import { venueViewerFor } from '../venue-viewer'
import { getVenue } from '../venues'
import { asked, refusingFetch } from './attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

describe.skipIf(!hasDatabase)('the route handlers, attacked (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  let victim: SeededOrg
  let attacker: SeededOrg

  /** What Next hands a route whose address has no parameters. */
  const noParams = { params: Promise.resolve({}) }
  const venueParams = (id: string) => ({ params: Promise.resolve({ venueId: id }) })
  const asOwnerOf = (org: SeededOrg) => {
    asked.person = {
      userId: org.ownerId,
      tenantId: org.tenantId,
      role: 'owner',
      sessionId: `s-${org.ownerId}`,
    }
  }
  const asMemberOf = (org: SeededOrg) => {
    asked.person = {
      userId: org.memberId,
      tenantId: org.tenantId,
      role: 'member',
      sessionId: `s-${org.memberId}`,
    }
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    process.env.WORKER_REVEAL_URL = 'http://localhost:9/attack-no-worker'
    process.env.REVEAL_SERVICE_TOKEN = 'attack-test-token-attack-test-token-000'
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    victim = await seedOrg(app, owner, 'ROUTEVICTIM')
    attacker = await seedOrg(app, owner, 'ROUTEATTACK')
  }, 120_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, [victim, attacker])
    await owner?.end()
  }, 120_000)

  /** The night both organisations' rows are dated, so that every read asks about a night with rows. */
  const night = () => victim.venues[0].night

  const exportUrl = (id: string, kind: string) =>
    new Request(
      `http://localhost/api/venues/${id}/export?kind=${kind}&from=${night()}&to=${night()}`,
    )
  const nightUrl = (id: string) =>
    new Request(`http://localhost/api/venues/${id}/night?day=${night()}`)
  const qrUrl = (id: string) => new Request(`http://localhost/api/tables/${id}/qr?format=svg`)

  describe('another organisation', () => {
    it("the exports of the victim's venue answer 404", async () => {
      asOwnerOf(attacker)
      const id = victim.venues[0].id
      for (const kind of ['sent', 'log']) {
        expect((await exportFile(exportUrl(id, kind), venueParams(id))).status).toBe(404)
      }
    }, 30_000)

    it("the night file of the victim's venue answers 404", async () => {
      asOwnerOf(attacker)
      const id = victim.venues[0].id
      expect((await nightFile(nightUrl(id), venueParams(id))).status).toBe(404)
    }, 30_000)

    it("the QR of the victim's table answers 404", async () => {
      asOwnerOf(attacker)
      const id = victim.venues[0].table
      const answer = await qrFile(qrUrl(id), { params: Promise.resolve({ tableId: id }) })
      expect(answer.status).toBe(404)
    }, 30_000)
  })

  describe('a plain member of the same organisation', () => {
    it('the exports answer 403', async () => {
      asMemberOf(victim)
      const id = victim.venues[0].id
      for (const kind of ['sent', 'log']) {
        expect((await exportFile(exportUrl(id, kind), venueParams(id))).status).toBe(403)
      }
    }, 30_000)

    it('the night file answers 403', async () => {
      asMemberOf(victim)
      const id = victim.venues[0].id
      expect((await nightFile(nightUrl(id), venueParams(id))).status).toBe(403)
    }, 30_000)

    it('the QR answers 404', async () => {
      asMemberOf(victim)
      const id = victim.venues[0].table
      const answer = await qrFile(qrUrl(id), { params: Promise.resolve({ tableId: id }) })
      expect(answer.status).toBe(404)
    }, 30_000)
  })

  // Ordering off (D155): the two CSV files are Tonight's, so they are refused like no venue (#1254).
  describe('Ordering off at the venue', () => {
    const setOrdering = async (on: boolean) => {
      await owner.query(
        `update restro.venues
            set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}', $2::jsonb)
          where id = $1`,
        [
          victim.venues[0].id,
          JSON.stringify({ ordering: on, reservations: true, song_requests: false }),
        ],
      )
    }
    const statuses = async () => {
      const id = victim.venues[0].id
      return {
        sent: (await exportFile(exportUrl(id, 'sent'), venueParams(id))).status,
        log: (await exportFile(exportUrl(id, 'log'), venueParams(id))).status,
        night: (await nightFile(nightUrl(id), venueParams(id))).status,
      }
    }

    afterAll(() => setOrdering(true))

    it('the files answer 404 to an owner, who gets them with it on', async () => {
      asOwnerOf(victim)
      await setOrdering(false)
      expect(await statuses()).toEqual({ sent: 404, log: 404, night: 404 })
      await setOrdering(true)
      expect(await statuses()).toEqual({ sent: 200, log: 200, night: 200 })
    }, 60_000)

    it('a plain member gets the same 404 with it off, and the 403 with it on', async () => {
      asMemberOf(victim)
      await setOrdering(false)
      expect(await statuses()).toEqual({ sent: 404, log: 404, night: 404 })
      await setOrdering(true)
      expect(await statuses()).toEqual({ sent: 403, log: 403, night: 403 })
    }, 60_000)

    it("the evidence behind a manager's PIN answers as for no venue", async () => {
      asOwnerOf(victim)
      const { id, payment } = victim.venues[0]
      const evidence = () => paymentEvidenceAction({ venueId: id, paymentId: payment, pin: '0000' })
      await setOrdering(false)
      expect(await evidence()).toEqual({ ok: false, error: 'venue_missing' })
      await setOrdering(true)
      expect(await evidence()).not.toEqual({ ok: false, error: 'venue_missing' })
    }, 30_000)
  })

  // The worker writes the reveal's Log entry under the actor this request names (D211).
  describe('the QR file asks the worker for the code', () => {
    it.each([
      { restroTeam: false, kind: 'user' },
      { restroTeam: true, kind: 'operator' },
    ])(
      'as $kind when the sign-in is Restro’s team: $restroTeam',
      async ({ restroTeam, kind }) => {
        asOwnerOf(victim)
        if (restroTeam) {
          await owner.query(
            "insert into restro.operators (user_id, granted_by) values ($1, 'test')",
            [victim.ownerId],
          )
        }
        const { table, tableCode } = victim.venues[0]
        const bodies: string[] = []
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
          bodies.push(String(init.body))
          return Response.json({ status: 'accepted', codes: { [table]: tableCode } })
        })
        try {
          const answer = await qrFile(qrUrl(table), { params: Promise.resolve({ tableId: table }) })
          expect(answer.status).toBe(200)
        } finally {
          vi.stubGlobal('fetch', refusingFetch)
          await owner.query('delete from restro.operators where user_id = $1', [victim.ownerId])
        }
        expect(bodies.map((body) => JSON.parse(body).actor)).toEqual([
          { kind, userId: victim.ownerId, sessionId: `s-${victim.ownerId}` },
        ])
      },
      30_000,
    )
  })

  describe('nobody signed in', () => {
    it('every private route answers 401', async () => {
      asked.person = null
      const venue = victim.venues[0].id
      const table = victim.venues[0].table
      expect((await exportFile(exportUrl(venue, 'log'), venueParams(venue))).status).toBe(401)
      expect((await nightFile(nightUrl(venue), venueParams(venue))).status).toBe(401)
      expect(
        (await qrFile(qrUrl(table), { params: Promise.resolve({ tableId: table }) })).status,
      ).toBe(401)
      const body = new FormData()
      body.set('file', new Blob(['x'], { type: 'image/png' }), 'x.png')
      const post = new Request('http://localhost/api/assets', {
        method: 'POST',
        headers: { origin: 'http://localhost', host: 'localhost' },
        body,
      })
      expect((await upload(post, noParams)).status).toBe(401)
    }, 30_000)
  })

  describe('the upload', () => {
    const post = (file: Blob, origin: string | null) => {
      const body = new FormData()
      body.set('file', file, 'x')
      const headers: Record<string, string> = { host: 'localhost' }
      if (origin !== null) headers.origin = origin
      return new Request('http://localhost/api/assets', { method: 'POST', headers, body })
    }

    it('refuses a shared device, whatever the account behind it may do (RR-85)', async () => {
      asOwnerOf(attacker)
      const device = await roleRows(owner, attacker.tenantId, 'attack-seed').tablet(
        attacker.venues[0].id,
        `s-${attacker.ownerId}`,
      )
      const png = new Blob([new Uint8Array(10)], { type: 'image/png' })
      try {
        const answer = await upload(post(png, 'http://localhost'), noParams)
        expect(answer.status).toBe(403)
        expect(await answer.json()).toEqual({ error: 'own_sign_in' })
      } finally {
        await owner.query('update restro.shared_devices set revoked_at = now() where id = $1', [
          device,
        ])
      }
      // The same person on their own sign-in gets past that door (the file itself is refused).
      expect((await upload(post(png, 'http://localhost'), noParams)).status).toBe(415)
    }, 30_000)

    it('refuses another origin and no origin', async () => {
      asOwnerOf(attacker)
      const png = new Blob([new Uint8Array(10)], { type: 'image/png' })
      expect((await upload(post(png, 'https://evil.example'), noParams)).status).toBe(403)
      expect((await upload(post(png, null), noParams)).status).toBe(403)
    }, 30_000)

    for (const [name, text] of [
      [
        'an SVG with a script',
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      ],
      ['HTML named as an image', '<!doctype html><script>alert(1)</script>'],
    ] as const) {
      it(`refuses ${name}, whatever the type it claims`, async () => {
        asOwnerOf(attacker)
        const file = new Blob([text], { type: 'image/png' })
        const answer = await upload(post(file, 'http://localhost'), noParams)
        expect(answer.status).toBe(415)
      }, 30_000)
    }
  })

  describe('the publisher state, small (#1203)', () => {
    const stateUrl = (id: string) => new Request(`http://localhost/api/venues/${id}/publisher`)
    let runId: string

    beforeAll(async () => {
      const started = await startJobRun(app, seedAuthority(victim.tenantId, 'publish'), {
        kind: 'publish_menu',
      })
      await finishJobRun(app, seedAuthority(victim.tenantId, 'publish'), started.id, {
        status: 'completed',
        counters: { snapshot_version: 4, published: 1 },
        summary: 'published version 4',
      })
      runId = started.id
    }, 60_000)

    it('answers the owner the run and the busy word, and nothing else, never cached', async () => {
      asOwnerOf(victim)
      const id = victim.venues[0].id
      const answer = await publisherState(stateUrl(id), venueParams(id))
      expect(answer.status).toBe(200)
      expect(answer.headers.get('cache-control')).toBe('private, no-store')
      const body = await answer.json()
      expect(Object.keys(body).sort()).toEqual(['busy', 'lastRun'])
      expect(body).toEqual({
        lastRun: { id: runId, state: 'published', version: 4, refusal: null },
        busy: null,
      })
    }, 30_000)

    it("answers 404 for another organisation's venue, and says nothing of its runs", async () => {
      asOwnerOf(attacker)
      const id = victim.venues[0].id
      const answer = await publisherState(stateUrl(id), venueParams(id))
      expect(answer.status).toBe(404)
      expect(await answer.text()).not.toContain(runId)
    }, 30_000)

    it('answers 404 for a made-up id, and for a venue id that is not one', async () => {
      asOwnerOf(victim)
      for (const id of [newId('vn'), 'nd_notAVenue', '../night']) {
        expect((await publisherState(stateUrl(id), venueParams(id))).status).toBe(404)
      }
    }, 30_000)

    it('answers 401 when nobody is signed in, with nothing of the venue', async () => {
      asked.person = null
      const id = victim.venues[0].id
      const answer = await publisherState(stateUrl(id), venueParams(id))
      expect(answer.status).toBe(401)
      expect(await answer.text()).not.toContain(runId)
    }, 30_000)

    it('answers a member with no role at the venue, and a shared device, what the page does: nothing (404)', async () => {
      const id = victim.venues[0].id
      asMemberOf(victim)
      expect((await publisherState(stateUrl(id), venueParams(id))).status).toBe(404)

      asOwnerOf(victim)
      const device = await roleRows(owner, victim.tenantId, 'attack-seed').tablet(
        id,
        `s-${victim.ownerId}`,
      )
      try {
        expect((await publisherState(stateUrl(id), venueParams(id))).status).toBe(404)
      } finally {
        await owner.query('update restro.shared_devices set revoked_at = now() where id = $1', [
          device,
        ])
      }
      expect((await publisherState(stateUrl(id), venueParams(id))).status).toBe(200)
    }, 30_000)
  })

  describe("a screen's mark (#1203)", () => {
    const ask = async (id: string, query: string) => {
      const url = `http://localhost/api/venues/${id}/changes?${query}`
      return screenChanges(new Request(url), venueParams(id))
    }
    const queries = () => ['of=tonight', `of=reservations&day=${night()}`, 'of=alerts']

    const setModules = (ordering: boolean) =>
      owner.query(
        `update restro.venues
            set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}', $2::jsonb)
          where id = $1`,
        [
          victim.venues[0].id,
          JSON.stringify({ ordering, reservations: true, song_requests: false }),
        ],
      )

    beforeAll(() => setModules(true))

    it('answers the owner a mark and nothing else, never cached, the same while nothing moves', async () => {
      asOwnerOf(victim)
      const id = victim.venues[0].id
      for (const query of queries()) {
        const answer = await ask(id, query)
        expect(answer.status, query).toBe(200)
        expect(answer.headers.get('cache-control')).toBe('private, no-store')
        const body = (await answer.json()) as Record<string, unknown>
        expect(Object.keys(body)).toEqual(['mark'])
        expect(body.mark).toMatch(/^[A-Za-z0-9_-]{22}$/)
        expect(await (await ask(id, query)).json()).toEqual(body)
      }
    }, 30_000)

    it('is the mark the page makes, from what the page guard reads', async () => {
      asOwnerOf(victim)
      const venue = await getVenue(victim.tenantId, victim.venues[0].id)
      if (venue === null) throw new Error('no venue')
      const person = {
        tenantId: victim.tenantId,
        userId: victim.ownerId,
        sessionId: `s-${victim.ownerId}`,
        role: 'owner',
      }
      const page = await drawnMark({
        tenantId: victim.tenantId,
        venue,
        screen: 'tonight',
        viewer: await venueViewerFor(person, venue),
      })
      expect(await (await ask(venue.id, 'of=tonight')).json()).toEqual({ mark: page })
    }, 30_000)

    it("answers 404 for another organisation's venue", async () => {
      asOwnerOf(attacker)
      for (const query of queries()) {
        const answer = await ask(victim.venues[0].id, query)
        expect(answer.status, query).toBe(404)
        expect(answer.headers.get('cache-control')).toBe('private, no-store')
      }
    }, 30_000)

    it('answers 404 for a made-up id, an id that is not one and a question it does not know', async () => {
      asOwnerOf(victim)
      for (const id of [newId('vn'), 'nd_notAVenue', '../night']) {
        expect((await ask(id, 'of=tonight')).status).toBe(404)
      }
      const id = victim.venues[0].id
      for (const query of ['', 'of=everything', 'of=reservations', 'of=reservations&day=today']) {
        expect((await ask(id, query)).status, query).toBe(404)
      }
    }, 30_000)

    it('answers 401 when nobody is signed in', async () => {
      asked.person = null
      for (const query of queries()) {
        const answer = await ask(victim.venues[0].id, query)
        expect(answer.status, query).toBe(401)
        expect(answer.headers.get('cache-control')).toBe('private, no-store')
      }
    }, 30_000)

    it('answers 404 to a member with no role at the venue, and for a screen switched off', async () => {
      asMemberOf(victim)
      for (const query of queries()) {
        expect((await ask(victim.venues[0].id, query)).status, query).toBe(404)
      }
      asOwnerOf(victim)
      await setModules(false)
      try {
        expect((await ask(victim.venues[0].id, 'of=tonight')).status).toBe(404)
        // The alerts' settings are Ordering's Settings screen, which goes with the module.
        expect((await ask(victim.venues[0].id, 'of=alerts')).status).toBe(404)
      } finally {
        await setModules(true)
      }
    }, 30_000)
  })

  // Access is read at every ask: nothing remembers that this person opened the screen a moment ago.
  describe("a screen's mark, with access lost between two asks (#1203)", () => {
    const screens = () => ['of=tonight', `of=reservations&day=${night()}`]
    const hired: { userId: string; staffMemberId: string; roleId: string }[] = []

    const statuses = async (queries: readonly string[] = screens()) => {
      const id = victim.venues[0].id
      const answers: number[] = []
      for (const query of queries) {
        const url = `http://localhost/api/venues/${id}/changes?${query}`
        answers.push((await screenChanges(new Request(url), venueParams(id))).status)
      }
      return answers
    }
    const done = <T extends { ok: boolean }>(result: T) => {
      expect(result).toMatchObject({ ok: true })
      return result as T & { ok: true }
    }

    /** A new account of the organisation at the venue, on a copy of Staff's role of its own. */
    async function hire(label: string) {
      const userId = newId('us')
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'A made-up person',
        `${userId}@example.test`,
      ])
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${userId}`, victim.tenantId, userId],
      )
      asOwnerOf(victim)
      const venue = victim.venues[0].id
      const role = done(
        await duplicateRoleAction({ venueId: venue, fromRoleId: 'staff', name: label }),
      ).details
      const roleId = role.roleId as string
      // By SQL: adding through the screen also asks the worker to show a PIN.
      const roles = roleRows(owner, victim.tenantId)
      const staffMemberId = await roles.personOf(null, label)
      await roles.holdAtVenue(staffMemberId, venue, roleId)
      done(await linkAccountAction({ venueId: venue, staffMemberId, userId }))
      const person = { userId, staffMemberId, roleId }
      hired.push(person)
      return person
    }
    const as = (person: { userId: string }) => {
      asked.person = {
        userId: person.userId,
        tenantId: victim.tenantId,
        role: 'member',
        sessionId: `s-${person.userId}`,
      }
    }

    beforeAll(async () => {
      await owner.query(
        `update restro.venues
            set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}',
              '{"ordering": true, "reservations": true, "song_requests": false}'::jsonb)
          where id = $1`,
        [victim.venues[0].id],
      )
    })

    // The other tests share this organisation: the accounts go, the roles and staff lines are archived.
    afterAll(async () => {
      asOwnerOf(victim)
      const venueId = victim.venues[0].id
      for (const { userId, staffMemberId, roleId } of hired) {
        done(await removeForGoodAction({ venueId, staffMemberId }))
        done(await archiveRoleAction({ venueId, roleId }))
        // The removed person's line keeps the account it was linked to.
        await owner.query('update restro.staff_members set user_id = null where id = $1', [
          staffMemberId,
        ])
        await owner.query('delete from restro.auth_member where user_id = $1', [userId])
        await owner.query('delete from restro.auth_user where id = $1', [userId])
      }
      asked.person = null
    })

    it('answers 404 at the very next ask once the person is taken off the venue', async () => {
      const person = await hire('Taken off')
      as(person)
      expect(await statuses()).toEqual([200, 200])

      asOwnerOf(victim)
      done(
        await removeFromVenueAction({
          venueId: victim.venues[0].id,
          staffMemberId: person.staffMemberId,
        }),
      )
      as(person)
      expect(await statuses()).toEqual([404, 404])
      asOwnerOf(victim)
      expect(await statuses()).toEqual([200, 200])
    }, 60_000)

    it("answers 404 at the very next ask once the role loses the screen's permission", async () => {
      const person = await hire('Role changed')
      as(person)
      expect(await statuses()).toEqual([200, 200])

      const change = async (permissions: readonly string[]) => {
        asOwnerOf(victim)
        const { rows } = await owner.query(
          'select permissions, version from restro.roles where id = $1',
          [person.roleId],
        )
        const now: string[] = rows[0].permissions
        const next: string[] = newPermissionsOfRole(permissions as never)
        done(
          await saveRoleAction({
            venueId: victim.venues[0].id,
            roleId: person.roleId,
            version: rows[0].version,
            add: next.filter((key) => !now.includes(key)),
            remove: now.filter((key) => !next.includes(key)),
          }),
        )
      }
      const held = DEFAULT_ROLE_PERMISSIONS.staff
      expect(held).toContain('reservations.tonight')

      // Reservations is opened by one right; Tonight by any right at the venue.
      await change(held.filter((permission) => permission !== 'reservations.tonight'))
      as(person)
      expect(await statuses()).toEqual([200, 404])

      await change([])
      as(person)
      expect(await statuses()).toEqual([404, 404])

      // A change of somebody else's role locks no owner out.
      asOwnerOf(victim)
      expect(await statuses()).toEqual([200, 200])
    }, 60_000)
  })

  describe('the file routes', () => {
    const paths = [
      '../../../../etc/passwd',
      '..%2f..%2fetc%2fpasswd',
      'menus/../../secret',
      '.env',
      'C:/Windows/win.ini',
    ]
    for (const path of paths) {
      it(`/cdn/${path} answers 404`, async () => {
        const answer = await cdnFile(new Request(`http://localhost/cdn/x`), {
          params: Promise.resolve({ path: path.split('/') }),
        })
        expect(answer.status).toBe(404)
      })
    }

    it("a signed-in person of another organisation doesn't get a file by its key", async () => {
      asOwnerOf(attacker)
      const key = `${victim.tenantId}/${victim.asset}/original.png`
      const answer = await assetFile(
        new Request(`http://localhost/api/assets/file/${key}?exp=9999999999&sig=x`),
        { params: Promise.resolve({ key: key.split('/') }) },
      )
      expect([403, 404]).toContain(answer.status)
    }, 30_000)
  })
})
