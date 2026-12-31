// Every function of core/apply that writes asks for a proof of the permission it needs (the
// permissions plan, §4). Those that don't yet are in `without-proof.json`, which only shrinks: here
// a line has to go once its writer takes a proof, and `scripts/not-moved.mjs` lets CI refuse a line
// the base branch doesn't have. The service side has its own two ways in, `applyService` and
// `applyOrganization`. Needs no database.
//
// This sees that a proof is asked for. That the writer checks it, for the row it loaded, is for the
// tests that call each writer.
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { type Writer, writersOf } from '../testing/writers'
import withoutProof from './without-proof.json'

const SRC = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/')
const at = ({ name, file }: Pick<Writer, 'name' | 'file'>) => `${name}, in ${file.replace(SRC, '')}`

const writers = writersOf(`${SRC}apply/index.ts`)
const listed = new Set(
  Object.entries(withoutProof).flatMap(([file, names]) => names.map((name) => at({ name, file }))),
)

describe('every writer of core/apply asks for a proof', () => {
  it('takes one that cannot be left out, unless it is on the list of those that do not yet', () => {
    const open = writers.filter(({ proof }) => !proof).map(at)
    expect(
      open.filter((writer) => !listed.has(writer)),
      'let it take the proof of the permission it needs',
    ).toEqual([])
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
    expect(writersOf(`${SRC}index.ts`).map(at)).toEqual([])
  })
})

describe('what counts as a writer, and as a proof', () => {
  /** The writers of a core made of these files; `index.ts` is its door. */
  const found = (files: Record<string, string>) =>
    writersOf('src/index.ts', (file) => files[file.replace('src/', '')])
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
    ['a function beside it', 'const put = (tx) => tx.insert(venues)\nexport const save = put'],
    ['a class', 'export class save { run(tx) { return tx.insert(venues) } }'],
  ])('finds one that writes by %s', (_, code) => {
    expect(save(code)).toEqual([{ name: 'save', file: 'src/a.ts', proof: false }])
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
    expect(() => save('export const { save } = made')).toThrow('out of an object')
  })

  const proof = (parameter: string) =>
    save(`export function save(tx: WriteTx, ${parameter}) { return tx.insert(venues) }`)[0]?.proof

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
})
