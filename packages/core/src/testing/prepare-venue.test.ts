// The set-up helper of an organisation, a venue and its first menu, as the restro_app role on a
// real Postgres. Skipped without a database.
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  appDatabaseUrl,
  cleanUp,
  hasDatabase,
  openOwnerPool,
  testSlug,
} from '../apply/test-database'
import { newId } from '../ids'
import { prepareMenu, prepareTenant, prepareVenue } from './prepare-venue'

describe.skipIf(!hasDatabase)('an organisation, a venue and a menu as set-up', () => {
  const tenantId = newId('tn')
  let app: DbPool
  let owner: pg.Pool

  beforeAll(() => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-prepare-tests' })
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, [tenantId])
      await owner.end()
    }
  })

  it('makes each in turn, and keeps what the caller asked for', async () => {
    expect(await prepareTenant(app, { tenantId, name: 'Set-up club' })).toEqual({
      id: tenantId,
      name: 'Set-up club',
      created: true,
    })
    const slug = testSlug('set-up')
    const venue = await prepareVenue(app, tenantId, {
      name: 'Set-up bar',
      slug,
      timezone: 'Europe/London',
    })
    expect(venue).toMatchObject({ tenantId, name: 'Set-up bar', slug, timezone: 'Europe/London' })
    const menusOf = async () =>
      (await owner.query('select id from restro.menus where venue_id = $1', [venue.id])).rows
    expect(await menusOf()).toEqual([])

    const menu = await prepareMenu(app, tenantId, venue.id)
    expect(menu).toMatchObject({ venueId: venue.id, created: true })
    expect(await menusOf()).toEqual([{ id: menu.id }])
  })
})
