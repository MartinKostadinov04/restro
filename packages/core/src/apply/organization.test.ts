// The organisation's address memory (D84), as the restro_app role on a real Postgres: the current
// slug and the earlier ones, recording a rename, refusing another organisation's names, and what
// is free. Skipped without a database.

import { createPool, type DbPool } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority, seedOrganizationCan } from '../access/seed-authority'

import { newId } from '../ids'
import { prepareTenant } from '../testing/prepare-venue'
import {
  MAX_ORGANIZATION_NAME_LENGTH,
  organizationAddress,
  organizationSlugIsFree,
  recordOrganizationSlug,
  renameTenant,
} from './organization'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

describe.skipIf(!hasDatabase)('the organisation’s address names (as the restro_app role)', () => {
  const tenant = newId('tn')
  const other = newId('tn')
  const slug = testSlug('night-group')
  const otherSlug = testSlug('day-group')
  let app: DbPool
  let owner: pg.Pool

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-organization-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Night group' })
    await prepareTenant(app, { tenantId: other, name: 'Day group' })
    // The organisation rows are Better Auth's (a system table); the test makes them as sign-up would.
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.auth_organization (id, name, slug)
        values (${tenant}, 'Night group', ${slug}), (${other}, 'Day group', ${otherSlug})`),
    )
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await owner.query(
        'delete from restro.organization_slug_history where organization_id = any($1)',
        [[tenant, other]],
      )
      await owner.query('delete from restro.auth_organization where id = any($1)', [
        [tenant, other],
      ])
      await cleanUp(owner, [tenant, other])
      await owner.end()
    }
  })

  it('knows the current slug and, at first, no earlier one', async () => {
    expect(await organizationAddress(app, seedOrganizationCan('owner.rename', tenant))).toEqual({
      organizationId: tenant,
      name: 'Night group',
      slug,
      oldSlugs: [],
    })
    expect(
      await organizationAddress(app, seedOrganizationCan('owner.rename', newId('tn'))),
    ).toBeNull()
  })

  it('records an earlier slug once; the current slug and a repeat record nothing', async () => {
    const old = testSlug('night-club')
    expect(await recordOrganizationSlug(app, seedAuthority(tenant), old)).toEqual({
      ok: true,
      recorded: true,
    })
    expect(await recordOrganizationSlug(app, seedAuthority(tenant), old)).toEqual({
      ok: true,
      recorded: false,
    })
    expect(await recordOrganizationSlug(app, seedAuthority(tenant), slug)).toEqual({
      ok: true,
      recorded: false,
    })
    expect(
      (await organizationAddress(app, seedOrganizationCan('owner.rename', tenant)))?.oldSlugs,
    ).toEqual([old])

    // Another organisation's earlier name is not ours to redirect, and not free either.
    expect(await recordOrganizationSlug(app, seedAuthority(other), old)).toMatchObject({
      ok: false,
      error: 'slug_taken',
    })
    expect(await organizationSlugIsFree(app, seedOrganizationCan('owner.rename', other), old)).toBe(
      false,
    )
    expect(
      await organizationSlugIsFree(app, seedOrganizationCan('owner.rename', tenant), old),
    ).toBe(true)
    // A current slug of another organisation is taken; a brand-new one is free.
    expect(
      await organizationSlugIsFree(app, seedOrganizationCan('owner.rename', tenant), otherSlug),
    ).toBe(false)
    expect(
      await organizationSlugIsFree(
        app,
        seedOrganizationCan('owner.rename', tenant),
        testSlug('fresh'),
      ),
    ).toBe(true)
    expect(
      await organizationSlugIsFree(app, seedOrganizationCan('owner.rename', tenant), 'Not A Slug'),
    ).toBe(false)
  })

  describe('renameTenant', () => {
    const nameOf = async (id: string) =>
      (await owner.query<{ name: string }>('select name from restro.tenants where id = $1', [id]))
        .rows[0]?.name

    it('renames the tenant row, trimmed, and says nothing changed for the same name again', async () => {
      expect(await renameTenant(app, seedAuthority(tenant), '  Night group & friends  ')).toEqual({
        ok: true,
        changed: true,
      })
      expect(await nameOf(tenant)).toBe('Night group & friends')
      expect(await renameTenant(app, seedAuthority(tenant), 'Night group & friends')).toEqual({
        ok: true,
        changed: false,
      })
      // Only this organisation's row changed.
      expect(await nameOf(other)).toBe('Day group')
    })

    it('refuses an empty, a blank or a too long name, and writes nothing', async () => {
      const before = await nameOf(tenant)
      for (const name of ['', '   ', 'x'.repeat(MAX_ORGANIZATION_NAME_LENGTH + 1)]) {
        await expect(renameTenant(app, seedAuthority(tenant), name)).rejects.toMatchObject({
          name: 'ProvisionError',
          code: 'invalid_input',
        })
      }
      // 200 characters is the longest allowed.
      expect(
        await renameTenant(app, seedAuthority(tenant), 'y'.repeat(MAX_ORGANIZATION_NAME_LENGTH)),
      ).toEqual({
        ok: true,
        changed: true,
      })
      await renameTenant(app, seedAuthority(tenant), before ?? 'Night group')
      expect(await nameOf(tenant)).toBe(before)
    })

    it('says there is no such tenant for an id without a row', async () => {
      await expect(renameTenant(app, seedAuthority(newId('tn')), 'Ghost')).rejects.toMatchObject({
        code: 'tenant_missing',
      })
    })
  })

  it('refuses a malformed slug', async () => {
    expect(await recordOrganizationSlug(app, seedAuthority(tenant), 'Not Fine')).toMatchObject({
      ok: false,
      error: 'invalid_input',
    })
  })
})
