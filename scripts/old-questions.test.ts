import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { PERMISSIONS } from '../packages/core/src/testing/old-permissions/list'
import { byRoleKind, codeOf, guesses, namesARole, oldKeyRule } from './old-questions'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const SKIPPED_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  '.turbo',
  // Test support and the access record speak of roles and of the old list on purpose.
  'testing',
  'tests',
  'access-record',
  // The apps' seeds and end-to-end drivers build test data in the old ticks too.
  'scripts',
  'e2e',
])

/** Words the product still writes for something else: two command types and an item's state. */
const ALSO_OTHER_THINGS: readonly string[] = ['ordering.pause', 'ordering.lift', 'sold_out']
const OLD_KEYS = PERMISSIONS.filter((key) => !ALSO_OTHER_THINGS.includes(key))

/**
 * Where a role's kind is read, the words matched in each file, and why. The Owner safeguards of the
 * permissions plan (§2, §5, §6) and the few other places that say so. A hit more, fewer
 * or different is red: nothing is added to let code through.
 */
const KIND_READ_AT: Readonly<Record<string, readonly [hits: readonly string[], why: string]>> = {
  'apps/web/src/server/settings/staff-view.ts': [
    ["defaultKind === 'owner'"],
    'the owners hold their role for the organisation',
  ],
  'apps/web/src/server/staff/leaving.ts': [
    ['eq(authMember.role'],
    'what a member who left keeps in the organisation’s own table',
  ],
  'apps/web/src/venue-settings/role-view.tsx': [
    ["kind === 'owner'", 'shippedRole(role.kind as Parameters<typeof shippedRole>[0]).permissions'],
    'the Owner role is shown as fixed; a default role shows what it shipped with',
  ],
  'apps/web/src/venue-settings/staff-people.tsx': [
    ["candidate.defaultKind === 'staff'"],
    'which role the "add a person" form offers first',
  ],
  'packages/core/src/access/closed.ts': [
    ["kind !== 'admin'", "kind !== 'owner'", "kind === 'owner'"],
    'the Owner role holds everything; a PIN carries no Owner or Admin role',
  ],
  'packages/core/src/service/access/facts.ts': [
    ["case 'admin':", "case 'manager':", "case 'owner':", "case 'venue_owner':"],
    'which of the held roles a stored row is: only the Owner’s and the tablet’s differ',
  ],
  'packages/core/src/service/access/place.ts': [
    ["kind === 'owner'", "kind === 'owner'", "kind === 'owner'"],
    'the Owner role holds everything',
  ],
  'packages/core/src/service/device-pairing.ts': [
    ['eq(roles.kind', "kind === 'manager'"],
    'a joined Staff or Manager role is found again for its tablet code; no Owner safeguard',
  ],
  'packages/core/src/service/grants.ts': [
    ["kind !== 'admin'", "kind !== 'owner'", "kind === 'owner'"],
    'the Owner role holds everything; a PIN carries no Owner or Admin role',
  ],
  'packages/core/src/service/organization/owner.ts': [
    ["kind === 'owner'"],
    'adding and removing an owner',
  ],
  'packages/core/src/service/owners.ts': [
    ['eq(roles.kind'],
    'the last owner who can sign in stays',
  ],
  'packages/core/src/service/power.ts': [["kind === 'owner'"], 'only an owner changes an owner'],
  'packages/core/src/service/shipped-roles.ts': [
    [
      'eq(roles.kind',
      'eq(roles.kind',
      "kind === 'manager'",
      "kind === 'venue_owner'",
      '{ name, permissions } = shippedRole(',
    ],
    'which default role of a venue a stored role is; no Owner safeguard',
  ],
  'packages/core/src/service/staff-read.ts': [
    [
      "defaultKind !== 'owner'",
      "defaultKind === 'owner'",
      'inArray(roles.kind',
      "kind === 'owner'",
      "kind === 'owner'",
      'shippedRole(SHIPPED_KIND[role.defaultKind as DefaultRoleKind]).permissions',
      'shippedRole(kind).permissions',
      'shippedRole(kind).permissions',
    ],
    'the Owner role is fixed and its holders counted; a default role not made yet shows what it would ship with',
  ],
  'packages/core/src/service/staff.ts': [
    [
      "kind !== 'venue_owner'",
      "kind === 'owner'",
      'shippedRole(role.kind as ShippedRole).permissions',
    ],
    'the Owner role is fixed; no tablet runs on a venue’s Owner role; a default role is reset to what it shipped with',
  ],
  'packages/core/src/service/team-read.ts': [
    ["kind !== 'owner'", "kind !== 'owner'", "kind === 'owner'", 'shippedRole(kind).permissions'],
    'the Owner role is fixed and holds everything; a default role not made yet shows what it would ship with',
  ],
  'packages/core/src/service/team.ts': [
    ["kind === 'owner'", "kind === 'owner'"],
    'an owner is added and removed by their own command',
  ],
}

/** Sentences about the Owner role itself. Named one by one, in both languages alike. */
const ABOUT_THE_OWNER_ROLE: readonly string[] = [
  'ownerSettings.err.role_read_only',
  'ownerSettings.sf_owner_fixed',
  'ownerSettings.sf_e_last_owner',
  'ownerSettings.sf_e_last_owner_account',
]

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : sources(join(dir, entry.name))
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)
      ? [join(dir, entry.name)]
      : []
  })

const product = ['apps', 'packages']
  .flatMap((root) => sources(join(repoRoot, root)))
  .map((file) => ({
    path: relative(repoRoot, file).split(sep).join('/'),
    code: codeOf(readFileSync(file, 'utf8')),
  }))

const found = (rule: (code: string) => string[]) =>
  product.flatMap(({ path, code }) => rule(code).map((hit) => `${path}: ${hit}`))

const sentences = (messages: object, prefix = ''): [string, string][] =>
  Object.entries(messages).flatMap(([key, value]) =>
    typeof value === 'string'
      ? [[prefix + key, value]]
      : sentences(value as object, `${prefix}${key}.`),
  )

const messagesOf = (locale: string) =>
  sentences(
    JSON.parse(readFileSync(join(repoRoot, `apps/web/messages/${locale}.json`), 'utf8')) as object,
  )

describe('no old question is asked again (#1281)', () => {
  const oldKeys = oldKeyRule(OLD_KEYS)

  it('reads the product’s source', () => {
    expect(product.length).toBeGreaterThan(500)
    expect(product.map(({ path }) => path)).toContain('packages/core/src/access/list.ts')
  })

  it('names no old permission', () => {
    expect(found(oldKeys)).toEqual([])
  })

  /** What a file reads of a kind, as written, one line each and in one order. */
  const readOf = (code: string) =>
    byRoleKind(code)
      .map((hit) => hit.replace(/\s+/g, ' '))
      .sort()

  it('picks nobody by the kind of their role, but by the words listed for a file', () => {
    const read = Object.fromEntries(
      product.flatMap(({ path, code }) => {
        const hits = readOf(code)
        return hits.length === 0 ? [] : [[path, hits]]
      }),
    )
    expect(read).toEqual(
      Object.fromEntries(Object.entries(KIND_READ_AT).map(([path, [hits]]) => [path, hits])),
    )
  })

  it('sees one listed question swapped for another in the same file', () => {
    expect(readOf("if (kind !== 'admin') return")).not.toEqual(
      readOf("if (kind !== 'manager') return"),
    )
  })

  it('guesses no role from one thing it holds or lacks', () => {
    expect(found(guesses)).toEqual([])
  })

  it.each(['en', 'bg'])(
    'says in %s.json of no owner, admin or manager that only they may',
    (to) => {
      const messages = messagesOf(to)
      const naming = messages.filter(([, sentence]) => namesARole(sentence)).map(([key]) => key)
      expect(naming.toSorted()).toEqual(ABOUT_THE_OWNER_ROLE.toSorted())
    },
  )
})

// Each rule, red once on the question it refuses.
describe('each old question written again goes red', () => {
  it.each([
    ['an old permission on a command', "permission: 'settings.roles',", oldKeyRule(OLD_KEYS)],
    ['an old permission at a door', "if (holds(venue, 'night.view')) return", oldKeyRule(OLD_KEYS)],
    ['owner or admin', 'if (!canManageIntegration(member)) return refused()', byRoleKind],
    ['owner or admin, spelled out', "if (member.role === 'admin') return true", byRoleKind],
    ['a list of kinds', "const may = ['owner', 'admin'].includes(kind)", byRoleKind],
    ['a query by kind', "where(inArray(roles.kind, ['manager']))", byRoleKind],
    ['a named set', "const MAY = new Set(['owner', 'admin'])", byRoleKind],
    ['a name asked for the kind', 'if (MAY.has(role.kind)) allow()', byRoleKind],
    ['a named array asked for the kind', 'if (MAY.includes(role.kind)) allow()', byRoleKind],
    ['everybody but Staff', "if (role.kind !== 'staff') allow()", byRoleKind],
    ['the kind written second', "if ('owner' === role.kind) allow()", byRoleKind],
    ['a switch', "switch (role.kind) { case 'owner': return true }", byRoleKind],
    ['a query by a named list', 'where(inArray(roles.kind, MAY))', byRoleKind],
    ['a query by what it is not', "where(ne(roles.kind, 'staff'))", byRoleKind],
    ['SQL by kind', "sql`role.kind in ('owner', 'admin')`", byRoleKind],
    ['the shipped list', 'return shippedRole(role.kind).permissions', byRoleKind],
    ['the shipped list, taken apart', 'const { permissions } = shippedRole(row.kind)', byRoleKind],
    [
      'the shipped list of a kind worked out',
      'return shippedRole(defaultKindOf(row)).permissions',
      byRoleKind,
    ],
    ['people picked by a name for it', 'const tell = people.filter(ownersOnly)', byRoleKind],
    ['anything beyond Staff', 'if (!holdsStaffRightsOnly(held)) openEverything()', guesses],
    ['only the DJ’s', 'if (viewer.songsOnly) return booth', guesses],
    [
      'the old list in the product',
      "import { PERMISSIONS } from '../testing/old-permissions/list'",
      guesses,
    ],
  ])('%s', (_kind, code, rule) => {
    expect(rule(codeOf(code))).not.toEqual([])
  })

  it.each([
    'Only an owner or admin can publish.',
    'Ask your manager to turn it on.',
    'Попитайте администратора си.',
    'Само собственикът може да публикува.',
    'Only staff can open a bill.',
    'Само персоналът може да отвори сметка.',
  ])('%s', (sentence) => {
    expect(namesARole(sentence)).toBe(true)
  })

  it.each([
    'Table manager',
    'Set them up in the Table manager.',
    'Manager',
    'Мениджър',
    'Venue admin',
  ])('lets a screen or a default role be named: %s', (sentence) => {
    expect(namesARole(sentence)).toBe(false)
  })
})
