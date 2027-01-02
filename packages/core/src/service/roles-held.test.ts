// Every reader of a role takes its permissions as they count (`ROLE_COLUMNS`), so that no two of them
// answer differently about one role. What that means for people is in second-look.test.ts.
//
// The search reads the syntax of every package and app (`testing/role-readers.ts`). It can't see:
// - what is done with the table once a variable or an export of ours holds it, though the line that
//   puts it there is found;
// - a file loaded while the code runs (`import()`), SQL put together from several texts, or a view or a
//   function of the database;
// - a migration, a script outside `src`, or test support, which it leaves out on purpose.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { storedRoleReads } from '../testing/role-readers'

const ROOT = join(import.meta.dirname, '../../../..')

/** Where a role's stored permissions may be read, each counting them itself. */
const COUNTED = [
  'packages/core/src/service/access/facts.ts',
  'packages/core/src/service/roles-held.ts',
]

const NOT_THE_PRODUCT = /\.test\.tsx?$|(^|\/)(testing|tests|e2e|node_modules)\//

/** The source files of every package and app, a package in a folder of its own (`faces/*`) included. */
function sources(): string[] {
  return ['packages', 'apps'].flatMap((top) =>
    readdirSync(join(ROOT, top), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) => {
        const dir = join(ROOT, top, name)
        if (existsSync(join(dir, 'src'))) return [join(dir, 'src')]
        return readdirSync(dir).map((inner) => join(dir, inner, 'src'))
      })
      .filter((dir) => existsSync(dir))
      .flatMap((dir) =>
        readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) =>
          relative(ROOT, join(dir, name)).replaceAll('\\', '/'),
        ),
      )
      .filter((file) => /\.tsx?$/.test(file) && !NOT_THE_PRODUCT.test(file)),
  )
}

const withTable = (code: string) => `import { roleAssignments, roles } from '@restro/db'\n${code}`

describe('what a stored role counts for', () => {
  it('is settled in one place for every reader', () => {
    const files = sources()
    for (const part of ['packages/core/src/', 'apps/web/src/', 'apps/worker/src/']) {
      expect(files.some((file) => file.startsWith(part))).toBe(true)
    }
    const reading = files.filter(
      (file) => storedRoleReads(readFileSync(join(ROOT, file), 'utf8'), file).length > 0,
    )
    expect(reading.sort()).toEqual(COUNTED)
  }, 60_000)

  it.each([
    ['the column', 'tx.select({ held: roles.permissions }).from(roles)'],
    ['the column by its text', "tx.select({ held: roles['permissions'] }).from(roles)"],
    ['the whole table', 'tx.select().from(roles).where(eq(roles.id, id))'],
    ['the whole table, each row once', 'tx.selectDistinct().from(roles)'],
    ['the table as one column', 'tx.select({ role: roles }).from(roles)'],
    ['the table under its own name', 'tx.select({ roles }).from(roles)'],
    ['a join', 'tx.select().from(roleAssignments).innerJoin(roles, eq(roles.id, x))'],
    ['all its columns', 'tx.select(getTableColumns(roles)).from(roles)'],
    [
      'a change that returns it',
      'tx.update(roles).set({ name }).where(eq(roles.id, id)).returning()',
    ],
    ['a new one that returns it', 'tx.insert(roles).values(row).returning()'],
    ['another name for it', "const other = alias(roles, 'other')"],
    ['a query by name', 'tx.query.roles.findFirst()'],
    ['the table inside SQL', `tx.execute(sql\`select * from \${roles}\`)`],
    ['SQL with the column', "pool.query('select r.permissions from restro.roles r')"],
    [
      'SQL with everything',
      'sql`select r.* from restro.role_assignments a join restro.roles r on true`',
    ],
    ['SQL that returns it', 'sql`update roles set name = null returning permissions`'],
  ])('finds %s', (_, code) => {
    expect(storedRoleReads(withTable(code))).toEqual([2])
  })

  it.each([
    [
      'imported under another name',
      "import { roles as held } from '@restro/db'",
      'tx.select().from(held)',
    ],
    ['from a whole import', "import * as db from '@restro/db'", 'tx.select().from(db.roles)'],
    ['passed on', '', "export { roles as tillRoles } from '@restro/db'"],
    ['passed on with the rest', '', "export * from '@restro/db'"],
  ])('finds the table %s', (_, before, code) => {
    expect(storedRoleReads(`${before}\n${code}`)).toEqual([2])
  })

  it.each([
    ['other columns', 'tx.select({ id: roles.id, kind: roles.kind }).from(roles)'],
    ['the counted columns', 'tx.select(ROLE_COLUMNS).from(roles).for("update")'],
    [
      'a join that names its columns',
      'tx.select({ id: x.id }).from(x).leftJoin(roles, eq(roles.id, x.r))',
    ],
    ['a change', 'tx.update(roles).set({ permissions }).where(eq(roles.id, id))'],
    ['a change that returns its id', 'tx.insert(roles).values(row).returning({ id: roles.id })'],
    ['a type', 'type Row = typeof roles.$inferSelect'],
    ['a key called roles', 'const kinds = { roles: person.roles.length }'],
    ['a parameter called roles', 'people.filter((roles) => roles.some(isOwner))'],
    ['a variable called roles', 'function f() { const { roles } = held(); return [...roles] }'],
    ['SQL with other columns', 'sql`select r.kind from restro.roles r`'],
  ])('leaves %s alone', (_, code) => {
    expect(storedRoleReads(withTable(code))).toEqual([])
  })
})
