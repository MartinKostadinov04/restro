// The demo club's song switch (#1225), set up whole twice on a real Postgres as staging sets it
// up: the first run turns on "Take song requests" and sets no price, and a later run leaves what
// somebody has changed since. Both leave the club with access to every module, and every module on
// (#1026). Runs when DATABASE_URL_OWNER is set, like the other database tests.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { newId } from '@restro/core'
import { provisionTenant } from '@restro/core/apply'
import { roleRows } from '@restro/core/service/role-rows-testing'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getPool } from '../../src/server/db'
import { removeOrgs, type SeededOrg } from '../../src/server/security/tests/attack-world'
import { runSettingsCommand } from '../../src/server/settings/command'
import {
  hasDatabase,
  openOwnerPool,
  useTestServerEnvironment,
} from '../../src/server/test-database'
import { type SeededDemoClub, seedDemoClub } from './seed-demo-club'

describe.skipIf(!hasDatabase)('the demo club set up whole (as restro_app)', () => {
  const tenant = newId('tn')
  const userId = `demo-${newId('us').slice(3)}`
  const slug = tenant.toLowerCase().replaceAll('_', '-')
  let app: DbPool
  let owner: pg.Pool
  let publishDir: string
  let first: SeededDemoClub

  const seed = () =>
    seedDemoClub(
      app,
      tenant,
      { userId, organizationSlug: slug },
      {
        simHost: `${randomBytes(6).toString('hex')}.demo.test:4010`,
        paying: 'owner_connects',
        publish: 'write_files',
        wholeClub: true,
      },
    )
  /** The venue's stored switch, and how many prices it has ever been given. */
  const stored = async () => {
    const { rows } = await owner.query(
      `select requests_on,
              (select count(*)::int from restro.song_prices where venue_id = $1) as prices
         from restro.song_settings where venue_id = $1`,
      [first.venueId],
    )
    return rows
  }

  /** The venue's modules, as stored: what it has access to, and what is on. */
  const modules = async () => {
    const { rows } = await owner.query(
      `select settings->'modules_opened' as access, settings->'modules' as on_now
         from restro.venues where id = $1`,
      [first.venueId],
    )
    return rows
  }
  const EVERY_MODULE = { ordering: true, reservations: true, song_requests: true }

  beforeAll(async () => {
    useTestServerEnvironment()
    publishDir = await mkdtemp(path.join(tmpdir(), 'restro-demo-club-'))
    process.env.PUBLISH_STORE = 'local'
    process.env.LOCAL_PUBLISH_DIR = publishDir
    process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64url')
    owner = openOwnerPool()
    app = getPool()
    await provisionTenant(app, { tenantId: tenant, name: 'Demo club test' })
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'Demo club test',
      slug,
    ])
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'Demo owner',
      `${userId}@example.test`,
    ])
    await owner.query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${userId}`, tenant, userId, 'member'],
    )
    await roleRows(owner, tenant).holdEverywhere(userId, 'owner', 'Demo owner')
    first = await seed()
  }, 180_000)

  afterAll(async () => {
    if (owner) {
      await removeOrgs(owner, [
        { tenantId: tenant, ownerId: userId, adminId: userId, memberId: userId } as SeededOrg,
      ])
      await owner.end()
    }
    if (publishDir) await rm(publishDir, { recursive: true, force: true })
  }, 120_000)

  it('turns the switch on and sets no price', async () => {
    expect(await stored()).toEqual([{ requests_on: true, prices: 0 }])
  })

  it('has access to every module, and every module on, the same after another run', async () => {
    const whole = [{ access: EVERY_MODULE, on_now: EVERY_MODULE }]
    expect(await modules()).toEqual(whole)
    await seed()
    expect(await modules()).toEqual(whole)
  }, 180_000)

  it('leaves a switch somebody turned off as it is on the next run', async () => {
    const off = await runSettingsCommand(
      {
        pool: app,
        tenantId: tenant,
        venueId: first.venueId,
        userId,
        sessionId: 'demo-test',
        signedInAt: new Date(),
        operator: false,
      },
      { type: 'song_settings.set', requestsOn: false },
    )
    expect(off.ok).toBe(true)

    await seed()

    expect(await stored()).toEqual([{ requests_on: false, prices: 0 }])
  }, 180_000)
})
