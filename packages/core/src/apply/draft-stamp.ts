// A stamp of everything `loadDraft` builds a menu's draft from (#1203), for a reader that keeps the
// result of a comparison and asks whether it still holds. Server-only read side: one statement,
// which hands back the hash and never the rows. Publishing does not use it.
//
// The menu's document and its unplaced items are hashed from the very statements `loadDraft` runs.
// The other rows are taken whole (the venue, the menu) or as a superset (every image of the
// organisation), so a column or a use added there is in the stamp already; a test fails when the
// draft comes to read a table the stamp does not. The number of the newest event of the menu's
// nodes is in it too, so that a change undone while a comparison is being made still moves it.

import { type DbPool, withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema } from '../ids'
import { menuDocumentSql } from './load-document'
import { type PublishStateProof, placeOfPublishing } from './publish-proof'
import { unplacedItemsSql } from './unplaced'

const ScopeSchema = z.object({ menuId: idSchema('nd'), venueId: idSchema('vn') })

/** What a comparison of a menu's draft with its published version hangs on. */
export interface DraftStamp {
  /** The snapshot the menu shows, or null before its first publish. */
  readonly published: string | null
  /** The newest publish held for a person's look, or null. */
  readonly held: string | null
  /** The hash of what the draft is built from. */
  readonly inputs: string
}

export async function loadDraftStamp(
  pool: DbPool,
  can: PublishStateProof,
  menu: string,
): Promise<DraftStamp> {
  const place = placeOfPublishing(can)
  const { tenantId } = place
  const { menuId, venueId } = ScopeSchema.parse({ menuId: menu, venueId: place.venueId })
  const result = await withTenant(pool, tenantId, (tx) =>
    tx.execute<Record<keyof DraftStamp, string | null>>(sql`
      with doc as materialized (select * from (${menuDocumentSql(menuId)}) q),
      loose as materialized (select * from (${unplacedItemsSql(menuId)}) q),
      doc_nodes (id) as (select n ->> 'id' from doc, json_array_elements(doc.nodes) n)
      select
        (select p.current_snapshot_id from restro.publish_pointers p
          where p.menu_id = ${menuId} and p.venue_id = ${venueId}) as published,
        (select s.id from restro.snapshots s
          where s.menu_id = ${menuId} and s.venue_id = ${venueId} and s.status = 'held'
          order by s.version desc limit 1) as held,
        md5(jsonb_build_array(
          (select md5(d::text) from doc d),
          (select md5(u::text) from loose u),
          (select max(e.seq) from restro.events e
            where e.node_id in (select id from doc_nodes)),
          (select to_jsonb(m) from restro.menus m where m.id = ${menuId}),
          (select to_jsonb(v) from restro.venues v where v.id = ${venueId}),
          (select jsonb_agg(to_jsonb(t) order by t.id) from restro.tags t
            where t.venue_id = ${venueId}),
          (select jsonb_agg(to_jsonb(a) order by a.key) from restro.attributes a
            where a.venue_id = ${venueId}),
          (select jsonb_agg(to_jsonb(h) order by h.words) from restro.option_headings h
            where h.venue_id = ${venueId}),
          (select md5(coalesce(jsonb_agg(to_jsonb(a) order by a.id)::text, ''))
            from restro.assets a),
          (select md5(coalesce(jsonb_agg(
              jsonb_build_array(l.node_id, l.integration_id, l.external_type, l.external_id)
              order by l.node_id, l.integration_id, l.external_type, l.external_id)::text, ''))
            from restro.source_links l where l.node_id in (select id from doc_nodes))
        )::text) as inputs`),
  )
  const row = result.rows[0]
  if (row?.inputs == null) throw new Error('the draft stamp query answered nothing')
  return { published: row.published, held: row.held, inputs: row.inputs }
}
