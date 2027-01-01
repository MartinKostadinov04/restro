// An organisation, a venue with its first menu and its modules, or a deleted venue, for a test or a
// seed script that needs them before its own work starts. The writers in core/apply make them, asked
// for with the seed's authority, the organisation with the sign-up's own; whoever tests those
// writers calls them directly. No app or worker code may import it, or reach it through another
// file (dependency-cruiser: `prepare-venue-only-from-tests-and-seeds`,
// `set-up-never-reached-from-the-app`).
import type { DbPool, Venue } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { sql } from 'drizzle-orm'
import { seedAuthority } from '../access/seed-authority'
import { signUpAuthority } from '../access/sign-up'
import { apply } from '../apply/apply'
import {
  type SetModulesInput,
  type SetOpenedModulesInput,
  setModules,
  setOpenedModules,
} from '../apply/modules'
import {
  type ProvisionedMenu,
  type ProvisionedTenant,
  type ProvisionVenueInput,
  provisionMenu,
  provisionTenant,
  provisionVenue,
} from '../apply/provision'
import { type ArchiveChecks, type ArchivedVenue, archiveVenue } from '../apply/venue-lifecycle'
import { type ChangeSet, ChangeSetSchema } from '../change-set'
import { sha256Hex } from '../hash'
import { type NodeId, newId } from '../ids'
import type { VenueModules } from '../modules'

/** The organisation, made if it is not there yet. */
export function prepareTenant(
  pool: DbPool,
  input: { readonly tenantId: string; readonly name: string },
): Promise<ProvisionedTenant> {
  return provisionTenant(pool, signUpAuthority(input.tenantId), input.name)
}

/** A venue of the organisation, without a menu. */
export function prepareVenue(
  pool: DbPool,
  tenantId: string,
  input: ProvisionVenueInput,
): Promise<Venue> {
  return provisionVenue(pool, seedAuthority(tenantId), input)
}

/** The venue's first menu, made if it has none yet. */
export function prepareMenu(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<ProvisionedMenu> {
  return provisionMenu(pool, seedAuthority(tenantId), venueId)
}

/** The modules the venue uses, switched as the owner would. */
export function prepareModules(
  pool: DbPool,
  tenantId: string,
  input: SetModulesInput,
): Promise<VenueModules> {
  return setModules(pool, seedAuthority(tenantId), input)
}

/** The modules Restro's team gave the venue access to. */
export function prepareOpenedModules(
  pool: DbPool,
  tenantId: string,
  input: SetOpenedModulesInput,
): Promise<VenueModules> {
  return setOpenedModules(pool, seedAuthority(tenantId), input)
}

/** The venue, deleted. */
export function prepareDeletedVenue(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  checks: ArchiveChecks,
): Promise<ArchivedVenue> {
  return archiveVenue(pool, seedAuthority(tenantId), venueId, checks)
}

/**
 * An item of a POS in a section of its own, with one group of options whose heading is
 * `words` in the venue's Bulgarian. A connection of its own each time.
 */
export async function preparePosHeading(
  pool: DbPool,
  tenantId: string,
  input: { readonly menuId: string; readonly words: string },
): Promise<{ readonly itemId: NodeId; readonly groupId: NodeId }> {
  const [integration, record] = [newId('in'), newId('sr')]
  const [sectionId, itemId, groupId] = [newId('nd'), newId('nd'), newId('nd')]
  await withTenantWrite(pool, tenantId, async (tx) => {
    await tx.execute(sql`
      insert into restro.integrations (id, tenant_id, kind, host)
      values (${integration}, ${tenantId}, 'sim', ${`${integration.toLowerCase()}.example`})`)
    await tx.execute(sql`
      insert into restro.source_records
        (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw,
         payload)
      values (${record}, ${tenantId}, ${integration}, 'article', ${record}, 'master',
              ${sha256Hex(record)}, '{}', '{}'::jsonb)`)
  })
  const node = (id: NodeId, nodeType: string, externalType: string, parent: string | null) => [
    {
      ...{ op: 'createNode', id, nodeType, status: 'active' },
      parent: parent === null ? null : { id: parent },
    },
    {
      ...{ op: 'linkSource', node: { id } },
      link: { integration, externalType, externalId: `pos-${id}` },
    },
  ]
  const named = (id: NodeId, fieldKey: string, text: string) => ({
    ...{ op: 'setField', node: { id }, fieldKey, layer: 'till', scope: 'master' },
    ...{ value: { bg_BG: text }, sourceRecordId: record, mappingVersion: 1 },
  })
  const changeSet = ChangeSetSchema.parse({
    ...{ id: newId('cs'), source: `till:${integration}`, jobId: newId('jb') },
    ...{ actor: `integration:${integration}`, observedAt: new Date().toISOString() },
    ops: [
      ...node(sectionId, 'section', 'category', input.menuId),
      ...node(itemId, 'item', 'article', null),
      ...node(groupId, 'modifier_group', 'option_group', itemId),
      named(sectionId, 'title', 'Бургери'),
      named(itemId, 'name', 'Бургер'),
      named(groupId, 'name', input.words),
      {
        ...{ op: 'setPlacement', item: { id: itemId }, section: { id: sectionId } },
        sortKey: 'end',
      },
    ],
  }) as ChangeSet
  const { rejected } = await apply(pool, tenantId, changeSet, seedAuthority(tenantId))
  if (rejected.length > 0) throw new Error(`the heading was refused: ${JSON.stringify(rejected)}`)
  return { itemId, groupId }
}
