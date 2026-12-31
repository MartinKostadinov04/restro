// Every function of core/apply that writes asks for a proof of the permission it needs (the
// permissions plan, §4). Those that don't yet are in `without-proof.json`, which only shrinks: here
// a line has to go once its writer takes a proof, and `scripts/not-moved.mjs` lets CI refuse a line
// the base branch doesn't have. Needs no database.
//
// This covers core/apply and what leaves core by its main door. What core/service and core/events
// write is not checked here: most of it goes through `applyService` and `applyOrganization`, but not
// all. Among those that write by themselves are `identifyStaffByPin`, `spendVenueSearchShare`,
// `recordTeamEntry`, `recordProviderNotice`, the song catalogue and the guest events.
//
// This sees that a proof is asked for. That the writer checks it, for the row it loaded, is for the
// tests that call each writer.
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { type Writer, writersOf } from '../testing/writers'
import withoutProof from './without-proof.json'

const SRC = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/')
const at = ({ name, file }: Pick<Writer, 'name' | 'file'>) => `${name}, in ${file.replace(SRC, '')}`

/** What takes its caller's writable transaction and writes nothing with it, and why it takes one. */
const WRITES_NOTHING: Readonly<Record<string, string>> = {
  'lockTenantDocument, in apply/lock.ts': 'a lock: the organisation’s menus, until the write ends',
  'lockLiveVenue, in apply/venue-lock.ts': 'a lock: the venue’s row, and whether it was deleted',
  'venueMenuOrder, in apply/menus.ts': 'a read: the order a new menu is placed in',
  'venueServesTill, in apply/venue-lifecycle.ts': 'a read: whether a POS venue is linked',
  'resolveRoutesIn, in apply/menu-routes.ts': 'a read: the menus the tables open',
  'organizationAddressIn, in apply/organization.ts': 'a read: the address and the old ones',
}

const writers = writersOf(SRC, 'apply/index.ts')
const listed = new Set(
  Object.entries(withoutProof).flatMap(([file, names]) => names.map((name) => at({ name, file }))),
)

describe('every writer of core/apply asks for a proof', () => {
  it('takes one that cannot be left out, unless it is on the list of those that do not yet', () => {
    const open = writers.filter(({ proof }) => !proof).map(at)
    expect(
      open.filter((writer) => !listed.has(writer) && WRITES_NOTHING[writer] === undefined),
      'let it take the proof of the permission it needs',
    ).toEqual([])
  })

  it('lets nothing that writes pass as a read or a lock', () => {
    const taking = writers.filter(({ by, proof }) => by === 'takes' && !proof).map(at)
    expect(
      Object.keys(WRITES_NOTHING).filter((name) => !taking.includes(name)),
      'it writes, takes no writable transaction any more, or is gone: take its line out',
    ).toEqual([])
    expect(Object.keys(WRITES_NOTHING).filter((name) => listed.has(name))).toEqual([])
  })

  it('leaves the list once it asks for one, or is gone', () => {
    const open = new Set(writers.filter(({ proof }) => !proof).map(at))
    const stale = [...listed].filter((writer) => !open.has(writer))
    expect(stale, 'take these lines out of without-proof.json').toEqual([])
  })

  it('finds the writers there are', () => {
    const proven = writers.filter(({ proof }) => proof).map(({ name }) => name)
    expect(proven).toEqual(expect.arrayContaining(['apply', 'importMenu', 'setItemTags']))
    expect(writers.map(({ name }) => name)).not.toContain('listMenus')
  })

  it('has none that leaves core by its main door', () => {
    expect(writersOf(SRC, 'index.ts').map(at)).toEqual([])
  })
})

const ALIAS = 'update restro.tags t set name = null'

describe('what counts as a writer, and as a proof', () => {
  /** The writers of a core made of these files; `index.ts` is its door. */
  const found = (files: Record<string, string>) =>
    writersOf('src/', 'index.ts', (file) => files[file.replace('src/', '')])
  const save = (code: string, more: Record<string, string> = {}) =>
    found({
      'index.ts': "export * from './a'",
      'a.ts': `import { venues } from '@restro/db'\n${code}`,
      ...more,
    })

  it.each([
    ['insert', 'export const save = (tx) => tx.insert(venues).values({})'],
    ['update', 'export async function save(tx) { await tx.update(venues).set({}) }'],
    ['delete', 'export function save(tx) { return tx.delete(venues) }'],
    ['a table it is handed', 'export const save = (tx, table) => tx.delete(table).where(all)'],
    ['its own transaction', 'export const save = (pool, id) => withTenantWrite(pool, id, work)'],
    ['SQL', 'export const save = (tx) => tx.execute(sql`update restro.venues set name = null`)'],
    ['SQL that names its table again', `export const save = (tx) => tx.execute(sql\`${ALIAS}\`)`],
    [
      'SQL that names its table again with as',
      `export const save = (tx) => tx.execute(sql\`${ALIAS.replace(' t ', ' as t ')}\`)`,
    ],
    [
      'SQL with quoted names',
      `export const save = (tx) => tx.execute('UPDATE "restro"."venues" v SET name = null')`,
    ],
    ['a function beside it', 'const put = (tx) => tx.insert(venues)\nexport const save = put'],
    ['a class', 'export class save { run(tx) { return tx.insert(venues) } }'],
  ])('finds one that writes by %s', (_, code) => {
    expect(save(code)).toEqual([{ name: 'save', file: 'src/a.ts', by: 'writes', proof: false }])
  })

  it.each([
    ['its caller’s transaction', 'export const save = (tx: WriteTx) => put(tx)'],
    ['one in its input', 'export function save(input: { tx: WriteTx }) {}'],
    ['one through a type', 'type Open = { tx: WriteTx }\nexport function save(input: Open) {}'],
    [
      'one through the type of the function',
      'type Put = (tx: WriteTx) => void\nexport const save: Put = put',
    ],
    [
      'one under another name',
      "import type { WriteTx as Tx } from '@restro/db/write'\nexport const save = (tx: Tx) => put(tx)",
    ],
    [
      'one named where it is taken',
      "export const save = (tx: import('@restro/db/write').WriteTx) => put(tx)",
    ],
    ['one it may only insert with', "export const save = (tx: Pick<WriteTx, 'insert'>) => put(tx)"],
  ])('finds one that takes %s, whatever it does with it', (_, code) => {
    const importing = "import type { WriteTx } from '@restro/db/write'\n"
    expect(save(importing + code)).toEqual([
      { name: 'save', file: 'src/a.ts', by: 'takes', proof: false },
    ])
  })

  it('leaves out one that takes only the reads of a transaction', () => {
    const code =
      "import type { WriteTx } from '@restro/db/write'\nexport const save = (tx: Pick<WriteTx, 'select'>) => tx.select()"
    expect(save(code)).toEqual([])
  })

  it('follows it into another file, under another name, and round a circle', () => {
    const more = {
      'b.ts': "export { put as store } from './c'",
      'c.ts':
        "import { venues } from '@restro/db'\nimport { save } from './a'\nexport const put = (tx) => (save, tx.insert(venues))",
    }
    const code = "import { store as keep } from './b'\nexport const save = (tx) => keep(tx)"
    expect(save(code, more).map(({ name }) => name)).toEqual(['save'])
  })

  it('leaves out what only reads, and what stays inside', () => {
    expect(
      save(
        'const put = (tx) => tx.insert(venues)\nexport const save = (tx) => tx.select().from(venues)',
      ),
    ).toEqual([])
    expect(save('const seen = new Set()\nexport const save = (id) => seen.delete(id)')).toEqual([])
  })

  it('stops where it cannot follow', () => {
    expect(() => save("import * as b from './b'", { 'b.ts': '' })).toThrow('imports a whole file')
    expect(() => save("export * as b from './b'", { 'b.ts': '' })).toThrow('exports a whole file')
    expect(() => save("import * as db from '@restro/db'")).toThrow('imports the db package whole')
    expect(() => save("import { b } from './b'")).toThrow('not found')
    expect(() => save("import { withTenantWrite as open } from '@restro/db/write'")).toThrow(
      'another name',
    )
    expect(() => save("export * from '@restro/db/write'")).toThrow('passes on')
    expect(() => save("export { withTenantWrite as open } from '@restro/db/write'")).toThrow(
      'passes on',
    )
    expect(() => save("import { save } from '@restro/core/apply'")).toThrow('by its package')
    expect(() => save('if (ready) start()')).toThrow('a statement this does not know')
  })

  it.each([
    ['a default import', "import put from './b'\nexport const save = put", 'default import'],
    ['a default export', 'const save = put\nexport default save', 'default export'],
    ['a default function', 'export default function save() {}', 'default export'],
    [
      'a file loaded later',
      "export const save = async () => (await import('./b')).put()",
      'loads a file',
    ],
    ['names exported out of an object', 'export const { save } = made', 'out of an object'],
    ['names taken out of an object', 'const { save } = made', 'out of an object'],
    ['such names exported after', 'const { save } = made\nexport { save }', 'out of an object'],
    ['names taken out of a list', 'const [save] = made\nexport { save }', 'out of an object'],
  ])('stops at %s', (_, code, message) => {
    expect(() => save(code, { 'b.ts': '' })).toThrow(message)
  })

  /** The files that make the proofs, as in core: `index.ts` passes on what `closed.ts` declares. */
  const access = {
    'access/index.ts': "export type { Authority, Can } from './closed'",
    'access/closed.ts': 'export class Can<K> {}\nexport class Authority<P> {}',
  }
  const FROM_ACCESS = "import type { Authority, Can } from './access'"
  const proof = (parameter: string, before = FROM_ACCESS, more: Record<string, string> = {}) =>
    save(
      `${before}\nexport function save(tx: WriteTx, ${parameter}) { return tx.insert(venues) }`,
      { ...access, ...more },
    )[0]?.proof

  it.each([
    ['an authority', "authority: Authority<'edit'>"],
    ['access to one permission', "can: Can<'design.edit'>"],
    ['one in its input', "input: { readonly can: Can<'design.edit'> }"],
  ])('takes %s as a proof', (_, parameter) => {
    expect(proof(parameter)).toBe(true)
  })

  it.each([
    ['one that may be left out', "can?: Can<'design.edit'>"],
    ['one that may be left out of its input', "input: { can?: Can<'design.edit'> }"],
    ['one with a default', "can: Can<'design.edit'> = every"],
    ['one or nothing', "can: Can<'design.edit'> | null"],
    ['a list of them', "can: Readonly<Can<'design.edit'>>[]"],
    ['nothing of the kind', 'actor: Actor'],
  ])('takes %s as none', (_, parameter) => {
    expect(proof(parameter)).toBe(false)
  })

  const CAN = "can: Can<'design.edit'>"

  it.each([
    ['the file that declares it', "import type { Can } from './access/closed'", CAN],
    ['a file that passes it on whole', "import type { Can } from './b'", CAN],
    ['another name', "import type { Can as Allowed } from './access'", 'can: Allowed<string>'],
  ])('takes a proof from access, by %s', (_, before, parameter) => {
    expect(proof(parameter, before, { 'b.ts': "export * from './access'" })).toBe(true)
  })

  it.each([
    ['of its own file', 'type Can<K> = K | null'],
    ['that is a class of its own file', 'class Can<K> {}'],
    ['of another file', "import type { Can } from './b'"],
    ['of another package', "import type { Can } from 'elsewhere'"],
    ['nobody declares', ''],
  ])('takes no proof from a type of the same name %s', (_, before) => {
    expect(proof(CAN, before, { 'b.ts': 'export type Can<K> = K | null' })).toBe(false)
  })

  it('takes no proof from a type the function itself names', () => {
    const code = 'export function save<Can>(tx, can: Can) { return tx.insert(venues) }'
    expect(save(`${FROM_ACCESS}\n${code}`, access)[0]?.proof).toBe(false)
  })

  it('takes no proof when one way to call it asks for none', () => {
    const code = [
      FROM_ACCESS,
      'export function save(tx): void',
      `export function save(tx, ${CAN}): void`,
      `export function save(tx, ${CAN}) { return tx.insert(venues) }`,
    ].join('\n')
    expect(save(code, access)[0]?.proof).toBe(false)
  })
})
