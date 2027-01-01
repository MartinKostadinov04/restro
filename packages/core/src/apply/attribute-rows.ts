// Reading a venue's attributes (#1447) inside a transaction: for the writers (./attributes.ts), for
// apply(), which checks an item's text under an attribute against them, and for the publisher.
// Apart from the writers because apply() may not import what imports apply().
import { type AttributeRow, attributes, type ReadTx } from '@restro/db'
import { asc, eq } from 'drizzle-orm'

import { type Attribute, type AttributeKey, isAttributeKey, venueTemplate } from '../attributes'
import type { ChangeSet } from '../change-set'
import type { VenueId } from '../ids'
import type { LocalizedText } from '../locales'
import type { Template } from '../template'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'

export function toAttribute(row: AttributeRow): Attribute {
  return {
    key: row.key as AttributeKey,
    venueId: row.venueId as VenueId,
    label: row.label as LocalizedText,
    guestsSee: row.guestsSee,
    sortKey: row.sortKey,
  }
}

/** A venue's attributes in its own order, inside a transaction of the caller's. */
export async function readAttributes(tx: ReadTx, venueId: string): Promise<Attribute[]> {
  const rows = await tx
    .select()
    .from(attributes)
    .where(eq(attributes.venueId, venueId))
    .orderBy(asc(attributes.sortKey), asc(attributes.key))
  return rows.map(toAttribute)
}

/**
 * The template a change set is checked against: with the attributes of the venue its authority
 * names, when one of its ops names an attribute. Without a venue there are none, so a value under
 * another venue's attribute, or under none, is a field the template lacks.
 */
export async function templateForOps(
  tx: ReadTx,
  ops: ChangeSet['ops'],
  venueId: string | null,
): Promise<Template> {
  const named = ops.some((op) => 'fieldKey' in op && isAttributeKey(op.fieldKey))
  return named && venueId !== null
    ? venueTemplate(await readAttributes(tx, venueId))
    : VENUE_MENU_TEMPLATE
}
