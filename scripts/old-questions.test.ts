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
 * Who the Owner safeguards of the permissions plan (§2, §5, §6) need to know by the kind of their
 * role, and the reason each file does. A short list with names: nothing is added to let code through.
 */
const OWNER_SAFEGUARDS: Readonly<Record<string, string>> = {
  'packages/core/src/access/closed.ts':
    'the Owner role holds everything; a PIN carries no Owner or Admin role',
  'packages/core/src/service/access/place.ts': 'the Owner role holds everything',
  'packages/core/src/service/grants.ts':
    'the Owner role holds everything; a PIN carries no Owner or Admin role',
  'packages/core/src/service/device-pairing.ts':
    'a joined Staff or Manager role is found again for its tablet code',
  'packages/core/src/service/organization/owner.ts': 'adding and removing an owner',
  'packages/core/src/service/owners.ts': 'the last owner who can sign in stays',
  'packages/core/src/service/power.ts': 'only an owner changes an owner',
  'packages/core/src/service/shipped-roles.ts': 'which default role of a venue a stored role is',
  'packages/core/src/service/staff-read.ts': 'the Owner role is fixed, and the owners are counted',
  'packages/core/src/service/staff.ts':
    'the Owner role is fixed; no tablet runs on a venue’s Owner role',
  'packages/core/src/service/team-read.ts': 'the Owner role is fixed and holds everything',
  'packages/core/src/service/team.ts':
    'the Owner role is fixed; an owner is added and removed by their own command',
  'apps/web/src/server/settings/staff-view.ts': 'the owners hold their role for the organisation',
  'apps/web/src/venue-settings/role-view.tsx': 'the Owner role is shown as fixed',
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

const found = (rule: (code: string) => string[], skip: Readonly<Record<string, string>> = {}) =>
  product.flatMap(({ path, code }) =>
    path in skip ? [] : rule(code).map((hit) => `${path}: ${hit}`),
  )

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

  it('picks nobody by the kind of their role, but for the Owner safeguards', () => {
    expect(found(byRoleKind, OWNER_SAFEGUARDS)).toEqual([])
  })

  it('keeps no name on the safeguards that has nothing to excuse', () => {
    for (const path of Object.keys(OWNER_SAFEGUARDS)) {
      const file = product.find((one) => one.path === path)
      expect(byRoleKind(file?.code ?? ''), path).not.toEqual([])
    }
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
