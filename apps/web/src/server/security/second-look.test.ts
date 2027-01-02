// A person who holds every permission of a venue at venue 1 and nothing at venue 2 of the same
// organisation, against every action, with venue 2's ids: beside roles-actions.test.ts, which has the
// permissions of before D212 and leaves out the actions that act on the organisation's people.
import { newId, PERMISSION_KEYS, PERMISSION_LIST } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { hasDatabase, openOwnerPool } from '../test-database'
import { asked, refusingFetch, seen } from './attack-session'
import { ATTACKS, type Attack, MIXED } from './attack-table'
import {
  changedTables,
  endOpenPayments,
  fingerprint,
  fingerprintMentioning,
  idsOfVenue,
  openTheVenues,
  removeOrgs,
  type SeededOrg,
  seedOrg,
  useAttackEnvironment,
} from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

const EVERYTHING_OF_A_VENUE = PERMISSION_KEYS.filter(
  (key) => PERMISSION_LIST[key].place === 'venue',
)

const label = ({ action, how }: Attack) => `${action}${how === undefined ? '' : ` (${how})`}`

describe.skipIf(!hasDatabase)('everything at venue 1, nothing at venue 2 (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  const orgs: SeededOrg[] = []

  /** The organisation of the last call, while nothing at all has changed in it. */
  let untouched: SeededOrg | null = null

  async function freshOrg(): Promise<SeededOrg> {
    const org = await seedOrg(app, owner, 'LOOK')
    orgs.push(org)
    await openTheVenues(owner, org)
    const rows = roleRows(owner, org.tenantId)
    const role = newId('rl')
    await owner.query(
      `insert into restro.roles (id, tenant_id, name, permissions, catalogue_seen, source, actor, job_id)
       values ($1, $2, 'Everything here', $3, 1, 'restro', 'system', 'look')`,
      [role, org.tenantId, EVERYTHING_OF_A_VENUE],
    )
    await rows.holdAtVenue(await rows.personOf(org.memberId), org.venues[0].id, role)
    asked.person = {
      userId: org.memberId,
      tenantId: org.tenantId,
      role: 'member',
      sessionId: `s-${org.memberId}`,
    }
    return org
  }

  beforeAll(() => {
    useAttackEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
  }, 60_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, orgs)
    await owner?.end()
  }, 300_000)

  describe.each([
    ['venue 2 in the call', ATTACKS],
    ["venue 1 in the call, venue 2's child ids", MIXED],
  ] as const)('%s', (_how, entries) => {
    for (const entry of entries.filter(({ ownOrganisation }) => ownOrganisation !== true)) {
      it(`${label(entry)}: venue 2 did not move`, async () => {
        const org = untouched ?? (await freshOrg())
        untouched = null
        if (entry.needsNoOpenPayment) await endOpenPayments(owner, org.tenantId)
        seen.reset()
        const ids = idsOfVenue(org.venues[1])
        const all = await fingerprint(owner, org.tenantId)
        const before = await fingerprintMentioning(owner, org.tenantId, ids)
        const answer = await entry.call({ ...org, venues: [org.venues[1], org.venues[0]] }, org)
        const moved = changedTables(before, await fingerprintMentioning(owner, org.tenantId, ids))
        expect(moved, `moved, answering ${JSON.stringify(answer)}`).toEqual([])
        const moves = changedTables(all, await fingerprint(owner, org.tenantId))
        if (moves.length === 0 && !entry.needsNoOpenPayment) untouched = org
        const jobs = JSON.stringify(seen.jobs)
        expect(ids.filter((id) => jobs.includes(id))).toEqual([])
      }, 30_000)
    }
  })
})
