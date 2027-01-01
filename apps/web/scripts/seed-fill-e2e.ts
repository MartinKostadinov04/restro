// Fixtures for the end-to-end test of "Fill in from a file" (D208, #1223). Run by the test itself:
//
//   seed   an organisation "Fill Club" with an owner, its venue (slug `fill-club`) and a small
//          made-up hand-made menu: five items in two sections, the lemonade already described. The
//          cider, the ayran and the kitchen have no English name. The ayran comes in two sizes,
//          named in Bulgarian only. No alcohol %, no portions, no
//          pictures, no other descriptions, no allergens, labels, tags or attributes, and no earlier
//          uploads. Idempotent: a run puts the values back. Prints the venue's and the menu's ids.
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on
// this machine.

import { type ChangeSet, type NodeId, newId } from '@restro/core'
import { apply } from '@restro/core/apply'
import { prepareMenu, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { authOrganization, nodes, venues, withTenant } from '@restro/db'
import { eq, inArray } from 'drizzle-orm'
import pg from 'pg'

import { createAuth } from '../src/server/auth'
import { getAuthDb, getPool } from '../src/server/db'
import { assertDevEnvironment, readAdminCredentials } from './lib/guard'
import { memberAs } from './lib/seed-member'

const ORGANIZATION = { name: 'Fill Club', slug: 'fill-club' }
const VENUE = { name: 'Fill Club Sofia', slug: 'fill-club' }
const OWNER_EMAIL = 'fill-owner@demo-club.test'

/** Fixed node ids: the spec opens these items by them. */
const nodeId = (name: string) => `nd_${name.padEnd(22, '0')}` as NodeId
const SECTIONS = [
  { id: nodeId('E2eFillDrinks'), bg: 'Напитки', en: 'Drinks' },
  { id: nodeId('E2eFillKitchen'), bg: 'Кухня' },
] as const
const ITEMS = [
  { id: nodeId('E2eFillLemonade'), bg: 'Лимонада', en: 'Lemonade', price: 500, section: 0 },
  { id: nodeId('E2eFillTarator'), bg: 'Таратор', en: 'Tarator', price: 600, section: 1 },
  { id: nodeId('E2eFillCake'), bg: 'Торта', en: 'Cake', price: 700, section: 1 },
  { id: nodeId('E2eFillAyran'), bg: 'Айрян', price: 300, section: 0 },
  { id: nodeId('E2eFillCider'), bg: 'Сайдер', price: 800, section: 0 },
] as const
/** The sizes of the ayran. */
const AYRAN = ITEMS[3].id
const SIZE = nodeId('E2eFillSize')
const OPTIONS = [
  { id: nodeId('E2eFillSmall'), bg: 'Малка' },
  { id: nodeId('E2eFillLarge'), bg: 'Голяма' },
] as const
const names = (of: { readonly bg: string; readonly en?: string }) => ({
  bg_BG: of.bg,
  ...(of.en === undefined ? {} : { en_US: of.en }),
})
/** What the test fills in, and no item has at the start. */
const FILLED = ['abv', 'description', 'portion', 'image', 'allergens', 'dietary', 'tags']
const DESCRIBED = { bg_BG: 'Както си беше' }

const manual = (node: string, fieldKey: string, value: unknown) => ({
  op: 'setField',
  node: { id: node },
  fieldKey,
  layer: 'manual',
  scope: 'master',
  value,
})

async function ensureOwner(auth: ReturnType<typeof createAuth>, password: string): Promise<string> {
  const context = await auth.$context
  const hash = await context.password.hash(password)
  const existing = await context.internalAdapter.findUserByEmail(OWNER_EMAIL)
  if (existing) {
    await context.internalAdapter.updatePassword(existing.user.id, hash)
    return existing.user.id
  }
  const user = await context.internalAdapter.createUser(
    { email: OWNER_EMAIL, name: 'Fill Owner', emailVerified: true },
    { method: 'admin' },
  )
  await context.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: hash,
  })
  return user.id
}

async function seed(): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL_OWNER
  if (!ownerUrl) throw new Error('seed-fill-e2e needs DATABASE_URL_OWNER (see .env.example).')
  assertDevEnvironment({ ...process.env, DATABASE_URL: ownerUrl })
  const { password } = readAdminCredentials(process.env)

  const auth = createAuth({ scripts: true })
  const db = getAuthDb()
  const ownerId = await ensureOwner(auth, password)
  const [found] = await db
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.slug, ORGANIZATION.slug))
    .limit(1)
  const organizationId =
    found?.id ??
    (
      await auth.api.createOrganization({
        body: { name: ORGANIZATION.name, slug: ORGANIZATION.slug, userId: ownerId },
      })
    ).id
  await memberAs(organizationId, ownerId, 'owner')

  const pool = getPool()
  const [existing] = await withTenant(pool, organizationId, (tx) =>
    tx.select({ id: venues.id }).from(venues).where(eq(venues.slug, VENUE.slug)).limit(1),
  )
  const venue =
    existing ?? (await prepareVenue(pool, organizationId, { name: VENUE.name, slug: VENUE.slug }))
  const menu = await prepareMenu(pool, organizationId, venue.id)

  const known = new Set(
    (
      await withTenant(pool, organizationId, (tx) =>
        tx
          .select({ id: nodes.id })
          .from(nodes)
          .where(
            inArray(nodes.id, [SIZE, ...[...SECTIONS, ...ITEMS, ...OPTIONS].map(({ id }) => id)]),
          ),
      )
    ).map((row) => row.id),
  )
  const create = (
    id: NodeId,
    nodeType: 'section' | 'item' | 'modifier_group' | 'option',
    parent: NodeId | null,
  ) =>
    known.has(id)
      ? []
      : [
          {
            op: 'createNode',
            id,
            nodeType,
            parent: parent === null ? null : { id: parent },
            status: 'active',
            ...(nodeType === 'item' ? {} : { sortKey: 'end' }),
          },
        ]
  const result = await apply(
    pool,
    organizationId,
    {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'system',
      observedAt: new Date().toISOString(),
      ops: [
        ...SECTIONS.flatMap((section) => [
          ...create(section.id, 'section', menu.id),
          manual(section.id, 'title', names(section)),
        ]),
        ...ITEMS.flatMap((item) => [
          ...create(item.id, 'item', null),
          manual(item.id, 'name', names(item)),
          manual(item.id, 'price', { amount_minor: item.price, currency: 'EUR' }),
          ...FILLED.map((fieldKey) => ({
            op: 'clearField',
            node: { id: item.id },
            fieldKey,
            layer: 'manual',
            scope: 'master',
          })),
          ...(known.has(item.id)
            ? []
            : [
                {
                  op: 'setPlacement',
                  item: { id: item.id },
                  section: { id: SECTIONS[item.section].id },
                  sortKey: 'end',
                },
              ]),
        ]),
        manual(ITEMS[0].id, 'description', DESCRIBED),
        ...create(SIZE, 'modifier_group', AYRAN),
        manual(SIZE, 'name', { bg_BG: 'Размер' }),
        manual(SIZE, 'min', 0),
        manual(SIZE, 'max', 1),
        ...OPTIONS.flatMap((option) => [
          ...create(option.id, 'option', SIZE),
          manual(option.id, 'name', names(option)),
          manual(option.id, 'price_delta', { amount_minor: 0, currency: 'EUR' }),
        ]),
      ],
    } as ChangeSet,
    seedAuthority(organizationId),
  )
  if (result.rejected.length > 0) throw new Error('the fill e2e fixtures were refused')

  // No earlier uploads, and no tag or attribute one of them made. The app role cannot delete these.
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 })
  try {
    await owner.query('delete from restro.job_runs where tenant_id = $1', [organizationId])
    await owner.query('delete from restro.tags where tenant_id = $1', [organizationId])
    await owner.query(
      `delete from restro.field_values where tenant_id = $1 and field_key like 'attr\\_%'`,
      [organizationId],
    )
    await owner.query('delete from restro.attributes where tenant_id = $1', [organizationId])
  } finally {
    await owner.end()
  }
  console.log(JSON.stringify({ event: 'seed_fill_e2e_done', venueId: venue.id, menuId: menu.id }))
}

const [step] = process.argv.slice(2)
if (step !== 'seed') {
  console.error(`seed-fill-e2e: unknown step "${step}" (seed)`)
  process.exit(1)
}
seed()
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-fill-e2e ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
