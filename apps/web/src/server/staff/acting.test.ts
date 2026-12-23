// Who acts for a signed-in account (#72; D211, #1226), on a real Postgres as the app role: an
// account with an unrevoked `operators` row acts as Restro's team, a revoked or missing row is an
// ordinary account, and a shared device is never the team, whoever paired it.
import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { newId } from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getPool } from '../db'
import { hasDatabase, openOwnerPool, testSlug, useTestServerEnvironment } from '../test-database'
import { actorOfSignIn, isRestroTeam, signedInActor } from './acting'

describe('the actor of a sign-in', () => {
  it('names the team or the account, both with the sign-in', () => {
    const signIn = { userId: 'us_1', sessionId: 'sess-1' }
    expect(actorOfSignIn(signIn, true)).toEqual({ kind: 'operator', ...signIn })
    expect(actorOfSignIn(signIn, false)).toEqual({ kind: 'user', ...signIn })
  })
})

describe('no other file names a signed-in account', () => {
  // Who acts is answered here alone, so the team cannot act as a person on one screen (D211).
  const NAMES_SOMEBODY_ELSE = [
    // Who a line of an item's history says made it.
    'server/item-sheet/service.ts',
    'server/item-sheet/types.ts',
  ]

  it('as a user or as the team', () => {
    const src = fileURLToPath(new URL('../../', import.meta.url))
    const files = globSync('**/*.{ts,tsx}', { cwd: src })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => !/\.test\.tsx?$|\/tests\//.test(file))
    expect(files.length).toBeGreaterThan(100)
    const naming = files.filter((file) =>
      /kind:[^,;}\n]*'(?:user|operator)'/.test(readFileSync(`${src}${file}`, 'utf8')),
    )
    expect(naming.sort()).toEqual([...NAMES_SOMEBODY_ELSE, 'server/staff/acting.ts'].sort())
  })
})

describe.skipIf(!hasDatabase)('who acts for a signed-in account (as the app role)', () => {
  let owner: pg.Pool
  const tenantId = newId('tn')
  let venueId: string
  const users: string[] = []

  const addUser = async (grant: 'none' | 'live' | 'revoked') => {
    const userId = `op-${randomUUID()}`
    users.push(userId)
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'Test operator',
      `${userId}@example.test`,
    ])
    if (grant !== 'none') {
      await owner.query(
        `insert into restro.operators (user_id, granted_by, revoked_at)
         values ($1, 'test', case when $2 then now() else null end)`,
        [userId, grant === 'revoked'],
      )
    }
    return { tenantId, userId, sessionId: `sess-${randomUUID()}` }
  }

  const share = (sessionId: string) =>
    owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', $4, 'restro', 'system', 'test-seed')`,
      [newId('dv'), tenantId, venueId, sessionId],
    )

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    await provisionTenant(getPool(), { tenantId, name: 'Acting club' })
    const venue = { name: 'By hand', slug: testSlug('acting') }
    venueId = (await provisionVenue(getPool(), tenantId, venue)).id
  })

  afterAll(async () => {
    if (owner) {
      for (const table of ['shared_devices', 'menus', 'nodes', 'venues']) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenantId])
      }
      await owner.query('delete from restro.tenants where id = $1', [tenantId])
      await owner.query('delete from restro.operators where user_id = any($1)', [users])
      await owner.query('delete from restro.auth_user where id = any($1)', [users])
      await owner.end()
    }
  })

  it('knows a live grant from a revoked or missing one', async () => {
    expect(await isRestroTeam(await addUser('live'))).toBe(true)
    expect(await isRestroTeam(await addUser('revoked'))).toBe(false)
    expect(await isRestroTeam(await addUser('none'))).toBe(false)
  })

  it('acts as the team with a live grant, and as the account without one', async () => {
    const team = await addUser('live')
    const person = await addUser('none')
    expect(await signedInActor(team)).toEqual({
      kind: 'operator',
      userId: team.userId,
      sessionId: team.sessionId,
    })
    expect(await signedInActor(person)).toEqual({
      kind: 'user',
      userId: person.userId,
      sessionId: person.sessionId,
    })
  })

  it('is the account, never the team, on a shared device', async () => {
    const team = await addUser('live')
    await share(team.sessionId)
    expect(await isRestroTeam(team)).toBe(false)
    expect((await signedInActor(team)).kind).toBe('user')
    // The same account's own sign-in elsewhere is untouched.
    expect(await isRestroTeam({ ...team, sessionId: `sess-${randomUUID()}` })).toBe(true)
  })
})
