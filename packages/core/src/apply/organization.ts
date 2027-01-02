// The organisation's part of a guest address (D84): its slug, `auth_organization.slug`, unique
// platform-wide and Better Auth's to change (the organisation plugin's server API, called by the
// Organisation › General action). What is ours is the memory of its earlier slugs
// (`organization_slug_history`, a system table), so an old address keeps leading to the new one
// through the published redirect file `o/<old slug>.json` (the worker writes it from this table).
// Only this folder may import the write side of the database (rule 1's door).
//
// Also here: the organisation's other settings (`tenants.settings`), today the POS systems it
// chose in Settings › Integrations (`setOrganizationSystems`, D81).

import type { ReadTx } from '@restro/db'
import {
  authOrganization,
  type DbPool,
  integrations,
  organizationSlugHistory,
  tenants,
  withTenant,
} from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority, Can } from '../access'
import { INTEGRATION_KINDS, type IntegrationKind } from '../connectors'
import { isOrganizationSlug } from '../guest-files'
import type { ChangeTrace } from './change-trace'
import { lockTenantDocument } from './lock'
import { organizationOf, requireInOrganization } from './place-check'
import { ProvisionError } from './provision'

/** The organisation's address parts as the files carry them. */
export interface OrganizationAddress {
  readonly organizationId: string
  readonly name: string
  readonly slug: string
  /** Its earlier slugs, oldest first, without the current one. */
  readonly oldSlugs: readonly string[]
}

/**
 * The organisation's current slug and its earlier ones, inside a transaction the caller owns
 * (the publisher's and the index writer's). Null when there is no such organisation.
 */
export async function organizationAddressIn(
  tx: ReadTx | WriteTx,
  organizationId: string,
): Promise<OrganizationAddress | null> {
  const [organization] = await tx
    .select({ name: authOrganization.name, slug: authOrganization.slug })
    .from(authOrganization)
    .where(eq(authOrganization.id, organizationId))
  if (organization === undefined) return null
  const history = await tx
    .select({ slug: organizationSlugHistory.slug })
    .from(organizationSlugHistory)
    .where(eq(organizationSlugHistory.organizationId, organizationId))
    .orderBy(asc(organizationSlugHistory.replacedAt), asc(organizationSlugHistory.slug))
  return {
    organizationId,
    name: organization.name,
    slug: organization.slug,
    oldSlugs: history.map((row) => row.slug).filter((slug) => slug !== organization.slug),
  }
}

/**
 * What reading the organisation's name and addresses asks for: changing them, adding a venue (the
 * new venue's address starts with it), or seeing the settings of one of its venues, or a venue's
 * reservation settings (their booking link starts with it).
 */
export type OrganizationAddressProof =
  | Can<'owner.rename'>
  | Can<'venues.create'>
  | Can<'venue.see'>
  | Can<'booking_settings.see'>

/** `organizationAddressIn` in a read transaction of its own, for the organisation of the proof. */
export function organizationAddress(
  pool: DbPool,
  can: OrganizationAddressProof,
): Promise<OrganizationAddress | null> {
  return withTenant(pool, can.tenantId, (tx) => organizationAddressIn(tx, can.tenantId))
}

/** Why `recordOrganizationSlug` refused. */
export type OrganizationSlugError =
  | 'invalid_input'
  /** The slug belongs to another organisation (its current or an earlier one). */
  | 'slug_taken'

/** What `recordOrganizationSlug` answers. */
export type OrganizationSlugRecorded =
  | { readonly ok: true; readonly recorded: boolean }
  | { readonly ok: false; readonly error: OrganizationSlugError; readonly reason: string }

/**
 * Remembers that the organisation was called `previousSlug` before its slug changed, so the old
 * address redirects (D84). Called right after Better Auth has saved the new slug; recording the
 * same slug twice, or the organisation's current slug, writes nothing. A slug that an older entry
 * gives to ANOTHER organisation is refused (`slug_taken`): it is theirs to redirect.
 * `trace` records the change of slug itself, so it is called even when the history knew the old one.
 */
export async function recordOrganizationSlug(
  pool: DbPool,
  authority: Authority<'edit'>,
  previousSlug: string,
  trace?: ChangeTrace,
): Promise<OrganizationSlugRecorded> {
  const organizationId = authority.tenantId
  if (!isOrganizationSlug(previousSlug)) {
    return { ok: false, error: 'invalid_input', reason: 'the slug must be lower-case kebab-case' }
  }
  return withTenantWrite(pool, organizationId, async (tx) => {
    const [current] = await tx
      .select({ slug: authOrganization.slug })
      .from(authOrganization)
      .where(eq(authOrganization.id, organizationId))
    if (current === undefined) {
      throw new ProvisionError('tenant_missing', `there is no organisation ${organizationId}`)
    }
    await requireInOrganization(tx, authority, 'owner.rename')
    if (current.slug === previousSlug) return { ok: true, recorded: false }
    const [existing] = await tx
      .select({ organizationId: organizationSlugHistory.organizationId })
      .from(organizationSlugHistory)
      .where(eq(organizationSlugHistory.slug, previousSlug))
    if (existing !== undefined) {
      if (existing.organizationId === organizationId) {
        await trace?.(tx, { venueId: null, what: 'organization' })
        return { ok: true, recorded: false }
      }
      return {
        ok: false,
        error: 'slug_taken',
        reason: `the address name ${JSON.stringify(previousSlug)} belongs to another organisation`,
      }
    }
    await tx.insert(organizationSlugHistory).values({ slug: previousSlug, organizationId })
    await trace?.(tx, { venueId: null, what: 'organization' })
    return { ok: true, recorded: true }
  })
}

/**
 * True when `slug` may become an organisation's slug: not another organisation's current one and
 * not one an organisation was called before (their old addresses keep redirecting, D84). The
 * organisation's own earlier slug may be taken back.
 */
export async function organizationSlugIsFree(
  pool: DbPool,
  can: Can<'owner.rename'>,
  slug: string,
): Promise<boolean> {
  const organizationId = organizationOf(can, 'owner.rename')
  if (!isOrganizationSlug(slug)) return false
  return withTenant(pool, organizationId, async (tx) => {
    const [current] = await tx
      .select({ id: authOrganization.id })
      .from(authOrganization)
      .where(eq(authOrganization.slug, slug))
    if (current !== undefined && current.id !== organizationId) return false
    const [earlier] = await tx
      .select({ organizationId: organizationSlugHistory.organizationId })
      .from(organizationSlugHistory)
      .where(eq(organizationSlugHistory.slug, slug))
    return earlier === undefined || earlier.organizationId === organizationId
  })
}

// --- the organisation's name (adjustments V5, D91) -------------------------------------------

/** The longest organisation name (the same limit as every name in the model). */
export const MAX_ORGANIZATION_NAME_LENGTH = 200

/** What `renameTenant` answers; `changed` is false when the tenant already had this name. */
export interface TenantRenamed {
  readonly ok: true
  readonly changed: boolean
}

/**
 * Keeps `restro.tenants.name` in step with the organisation's name. The name itself is Better
 * Auth's (`auth_organization.name`, changed by the Organisation › General action); the tenant row
 * holds a copy made at creation, so this follows it in the same action. Trimmed, 1 to 200
 * characters (`invalid_input` otherwise); the same name again writes nothing. A tenant without a
 * row is `tenant_missing`. `trace` records the change of the name itself, which Better Auth made, so it
 * is called even when this copy had the name already; the caller passes one only for a new name.
 */
export async function renameTenant(
  pool: DbPool,
  authority: Authority<'edit'>,
  name: string,
  trace?: ChangeTrace,
): Promise<TenantRenamed> {
  const { tenantId } = authority
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (trimmed === '') {
    throw new ProvisionError('invalid_input', 'the organisation name must not be empty')
  }
  if ([...trimmed].length > MAX_ORGANIZATION_NAME_LENGTH) {
    throw new ProvisionError(
      'invalid_input',
      `the organisation name is longer than ${MAX_ORGANIZATION_NAME_LENGTH} characters`,
    )
  }
  return withTenantWrite(pool, tenantId, async (tx) => {
    await requireInOrganization(tx, authority, 'owner.rename')
    await trace?.(tx, { venueId: null, what: 'organization' })
    const updated = await tx
      .update(tenants)
      .set({ name: trimmed })
      .where(and(eq(tenants.id, tenantId), ne(tenants.name, trimmed)))
      .returning({ id: tenants.id })
    if (updated.length > 0) return { ok: true, changed: true } as const
    const [row] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId))
    if (row === undefined) {
      throw new ProvisionError('tenant_missing', `there is no organisation ${tenantId}`)
    }
    return { ok: true, changed: false } as const
  })
}

// --- the systems the organisation chose (adjustments I1, D81) ---------------------------------

/**
 * The POS systems an organisation chose in Settings › Integrations, stored as connector kinds in
 * `tenants.settings.systems`. Each chosen system gets its tab; an instance can only be added for a
 * chosen system, and a system that still has instances cannot be unchosen.
 */
const SystemsInput = z
  .array(z.enum(INTEGRATION_KINDS))
  .refine((list) => new Set(list).size === list.length)

/** The kinds in the order core lists them (`INTEGRATION_KINDS`), without duplicates. */
function canonicalSystems(kinds: Iterable<string>): IntegrationKind[] {
  const wanted = new Set(kinds)
  return INTEGRATION_KINDS.filter((kind) => wanted.has(kind))
}

/**
 * What reading the chosen systems asks for: setting a connection up, connecting one (the system
 * must be chosen first), or seeing the POS of one of the organisation's venues.
 */
export type OrganizationSystemsProof =
  | Can<'pos.edit'>
  | Can<'pos.connect'>
  | Can<'pos.remove'>
  | Can<'pos.sync_all'>
  | Can<'venue_pos.see'>

/**
 * The systems the organisation chose, in core's order, inside a transaction the caller owns. A stored list that is not an array, or
 * names a kind this build does not know, counts for what it does hold (the known kinds), so a
 * hand-edited setting never breaks the page.
 */
export async function readOrganizationSystemsIn(
  tx: ReadTx,
  can: OrganizationSystemsProof,
): Promise<IntegrationKind[]> {
  const [row] = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, can.tenantId))
  const systems = row?.settings.systems
  return Array.isArray(systems)
    ? canonicalSystems(systems.filter((kind): kind is string => typeof kind === 'string'))
    : []
}

/** `readOrganizationSystemsIn` in a read transaction of its own, for the organisation of the proof. */
export function readOrganizationSystems(
  pool: DbPool,
  can: OrganizationSystemsProof,
): Promise<IntegrationKind[]> {
  return withTenant(pool, can.tenantId, (tx) => readOrganizationSystemsIn(tx, can))
}

/** Why `setOrganizationSystems` refused. */
export type OrganizationSystemsError =
  /** Not a list of known system kinds without duplicates. */
  | 'invalid_input'
  /** A system that still has instances (not removed ones) cannot be left out. */
  | 'has_instances'

/** What `setOrganizationSystems` answers. */
export type OrganizationSystemsSaved =
  | { readonly ok: true; readonly systems: readonly IntegrationKind[] }
  | { readonly ok: false; readonly error: OrganizationSystemsError }

/**
 * Saves the systems the organisation uses (`tenants.settings.systems`, a merge: the other settings
 * stay). Strict: only known connector kinds, each once. Leaving out a system that still has an
 * instance, one that is not removed, is refused (`has_instances`): remove the instances first.
 * The answer carries the saved list in core's order.
 */
export async function setOrganizationSystems(
  pool: DbPool,
  authority: Authority<'edit'>,
  systems: readonly string[],
  trace?: ChangeTrace,
): Promise<OrganizationSystemsSaved> {
  const { tenantId } = authority
  const parsed = SystemsInput.safeParse(systems)
  if (!parsed.success) return { ok: false, error: 'invalid_input' }
  const chosen = canonicalSystems(parsed.data)
  return withTenantWrite(pool, tenantId, async (tx) => {
    await lockTenantDocument(tx, tenantId)
    await requireInOrganization(tx, authority, 'pos.connect')
    const inUse = await tx
      .selectDistinct({ kind: integrations.kind })
      .from(integrations)
      .where(isNull(integrations.removedAt))
    if (inUse.some((row) => !chosen.includes(row.kind as IntegrationKind))) {
      return { ok: false, error: 'has_instances' } as const
    }
    // Before the organisation's own row: the trace writes in the venues' Logs, and a venue is
    // always locked before the organisation (`LOCK_RANKS` in core/service).
    await trace?.(tx, { venueId: null, what: 'system' })
    const updated = await tx
      .update(tenants)
      .set({ settings: sql`${tenants.settings} || ${JSON.stringify({ systems: chosen })}::jsonb` })
      .where(eq(tenants.id, tenantId))
      .returning({ id: tenants.id })
    if (updated.length === 0) {
      throw new ProvisionError('tenant_missing', `there is no organisation ${tenantId}`)
    }
    return { ok: true, systems: chosen } as const
  })
}
