// Demo Lounge in the database (#26), for the dev seed and its test: a venue linked to a till venue
// of the seed's made-up barsy instance (`dev-seed.test`), its menu written through `apply()` with
// till provenance, and two name overrides of the owner's (./demo-till.ts says what is in it).
//
// Safe to repeat: the instance, the venue and its link are found, the menu's nodes are found by
// their links, and an override already written is not written again.

import type { NodeId } from '@restro/core'
import {
  appendSourceRecords,
  apply,
  createIntegration,
  mapBarsyVenue,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareMenu, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { type DbPool, fieldValues, sourceLinks, venues, withTenant } from '@restro/db'
import { and, eq, inArray } from 'drizzle-orm'

import { DEMO_BARSY_HOST, demoPullChangeSet, demoSourceRecords } from './demo-menu'
import {
  DEMO_TILL_BID,
  DEMO_TILL_CATALOGUE,
  DEMO_TILL_OVERRIDES,
  DEMO_TILL_VENUE,
  DEMO_TILL_VENUES,
  demoTillOverrideChangeSet,
} from './demo-till'

export interface SeededDemoTill {
  readonly venueId: string
  readonly integrationId: string
  readonly sections: number
  readonly articles: number
  readonly created: number
  readonly overrides: number
}

/** Seeds Demo Lounge into the tenant; the caller decides whether to (`SEED_DEMO_MENU=0` skips it). */
export async function seedDemoTill(
  pool: DbPool,
  tenantId: string,
  userId: string,
): Promise<SeededDemoTill> {
  const [found] = await withTenant(pool, tenantId, (tx) =>
    tx.select({ id: venues.id }).from(venues).where(eq(venues.slug, DEMO_TILL_VENUE.slug)).limit(1),
  )
  const venueId = found?.id ?? (await prepareVenue(pool, tenantId, DEMO_TILL_VENUE)).id
  const menu = await prepareMenu(pool, tenantId, venueId)

  // The instance: the seed's made-up barsy installation (the one Demo Club Sofia's menu cites, so
  // a re-run or the demo menu finds it). No credentials and never connected: nothing syncs it.
  const integration = await createIntegration(pool, seedAuthority(tenantId), {
    kind: 'barsy',
    host: DEMO_BARSY_HOST,
  })
  await upsertBarsyVenues(pool, seedAuthority(tenantId), integration.id, [...DEMO_TILL_VENUES])
  const mapped = await mapBarsyVenue(
    pool,
    seedAuthority(tenantId),
    integration.id,
    DEMO_TILL_BID,
    venueId,
  )
  if (!mapped.ok) {
    throw new Error(`Demo Lounge could not be linked to its till venue: ${mapped.error}`)
  }

  // The menu: tier-1 records, then one pull through apply() under the instance's till source.
  const categoryRecords = new Map<string, string>()
  const articleRecords = new Map<string, string>()
  for (const record of demoSourceRecords(DEMO_TILL_CATALOGUE)) {
    const [stored] = await appendSourceRecords(pool, seedAuthority(tenantId), integration.id, [
      {
        externalType: record.externalType,
        externalId: record.externalId,
        scope: 'master',
        raw: record.raw,
        payload: record.payload,
      },
    ])
    if (!stored) throw new Error('a source record was not stored')
    ;(record.externalType === 'category' ? categoryRecords : articleRecords).set(
      record.externalId,
      stored.id,
    )
  }
  const pull = await apply(
    pool,
    tenantId,
    demoPullChangeSet({
      integrationId: integration.id,
      venueId,
      menuId: menu.id,
      categoryRecords,
      articleRecords,
      catalogue: DEMO_TILL_CATALOGUE,
    }),
    seedAuthority(tenantId),
  )
  if (pull.rejected.length > 0) {
    throw new Error(
      `the Demo Lounge menu was refused: ${pull.rejected.map((rejection) => rejection.code).join(', ')}`,
    )
  }

  // The overrides not written yet (a re-run, or one the owner has since changed, keeps what is there).
  const overridden = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ externalId: sourceLinks.externalId })
      .from(fieldValues)
      .innerJoin(sourceLinks, eq(sourceLinks.nodeId, fieldValues.nodeId))
      .where(
        and(
          eq(sourceLinks.integrationId, integration.id),
          eq(sourceLinks.externalType, 'article'),
          inArray(
            sourceLinks.externalId,
            DEMO_TILL_OVERRIDES.map((override) => override.externalId),
          ),
          eq(fieldValues.fieldKey, 'name'),
          eq(fieldValues.layer, 'override'),
        ),
      ),
  )
  const done = new Set(overridden.map((row) => row.externalId))
  // The items the pull created or found, by their (made-up) article id.
  const articleNodes = async () =>
    new Map(
      (
        await withTenant(pool, tenantId, (tx) =>
          tx
            .select({ externalId: sourceLinks.externalId, nodeId: sourceLinks.nodeId })
            .from(sourceLinks)
            .where(
              and(
                eq(sourceLinks.integrationId, integration.id),
                eq(sourceLinks.externalType, 'article'),
              ),
            ),
        )
      ).map((link) => [link.externalId, link.nodeId as NodeId]),
    )
  const missing = DEMO_TILL_OVERRIDES.filter((override) => !done.has(override.externalId))
  if (missing.length > 0) {
    const written = await apply(
      pool,
      tenantId,
      demoTillOverrideChangeSet({
        nodeIdByArticle: await articleNodes(),
        userId,
        overrides: missing,
      }),
      seedAuthority(tenantId),
    )
    if (written.rejected.length > 0) {
      throw new Error(
        `the Demo Lounge overrides were refused: ${written.rejected.map((rejection) => rejection.code).join(', ')}`,
      )
    }
  }

  return {
    venueId,
    integrationId: integration.id,
    sections: DEMO_TILL_CATALOGUE.sections.length,
    articles: DEMO_TILL_CATALOGUE.items.length,
    created: pull.createdNodeIds.length,
    overrides: missing.length,
  }
}
