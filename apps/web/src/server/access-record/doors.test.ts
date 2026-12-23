// The record is whole: every server action, route and page found in the web app's code has its
// answers in `answers/`, and nothing in there is of a door that is gone. Needs no database.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { saysOf } from '../action/declared'
import {
  type Door,
  doorsOutOfReach,
  exportsOf,
  hiddenActions,
  hidesAction,
  isOutOfReach,
  isServerActions,
  pages,
  routes,
  serverActions,
  textOf,
} from './doors'

const ANSWERS = fileURLToPath(new URL('./answers/', import.meta.url))

/** Every heading of the record: the door's name, and what it was asked where that is said. */
const headings = readdirSync(ANSWERS).flatMap((file) =>
  [...readFileSync(`${ANSWERS}${file}`, 'utf8').matchAll(/^## (.+?)(?: \((.+)\))?$/gm)].map(
    (match) => ({ file, name: match[1] ?? '', how: match[2] ?? '' }),
  ),
)
const recorded = new Set(headings.map(({ name }) => name))

const missing = (doors: readonly Door[]) =>
  doors.filter(({ name }) => !recorded.has(name)).map(({ name, file }) => `${name}, in ${file}`)

const isSignIn = ({ name }: Door) => name.includes('/api/auth/')

describe('the record of who gets what today', () => {
  it('has the answers of every server action', () => {
    expect(serverActions().length).toBeGreaterThan(200)
    expect(missing(serverActions())).toEqual([])
  })

  it('has the answers of every route, the sign-in address by its own endpoints', () => {
    expect(missing(routes().filter((door) => !isSignIn(door)))).toEqual([])
    expect(routes().filter(isSignIn).length).toBeGreaterThan(0)
    expect(headings.filter(({ file }) => file === 'sign-in.txt').length).toBeGreaterThan(20)
  })

  it('has the answers of every page', () => {
    expect(missing(pages())).toEqual([])
  })

  it('asks a route that reads who is signed in, itself or by a permission, a real question', () => {
    const unasked = headings
      .filter(({ file, how }) => file === 'routes.txt' && how === 'with nothing in it')
      .map(({ name }) => routes().find((door) => door.name === name))
      .filter((door) => door !== undefined)
      .filter(
        (door) =>
          /\b(?:getAccess|requireAccess|requireTenant|getSession)\b/.test(textOf(door)) ||
          'permission' in (saysOf(door) ?? {}),
      )
    expect(unasked).toEqual([])
  })

  it('has nothing of a door that is gone', () => {
    const found = new Set([...serverActions(), ...routes(), ...pages()].map(({ name }) => name))
    const gone = headings
      .filter(({ file }) => file !== 'sign-in.txt' && file !== 'other-ways-in.txt')
      .filter(({ name }) => !found.has(name))
    expect(gone).toEqual([])
  })

  it('finds no server action hidden inside a function', () => {
    expect(hiddenActions()).toEqual([])
    const inside = (body: string) => hidesAction('x.tsx', body)
    expect(inside("const save = async () => { 'use server'; await write() }")).toBe(true)
    expect(inside("'use server'\nexport async function save() {}")).toBe(false)
    expect(inside("const save = async () => { 'use strict'; 'use server'; await write() }")).toBe(
      true,
    )
  })

  it("sees 'use server' after another directive, and nowhere else at the top of a file", () => {
    const offers = (text: string) => isServerActions('x.ts', text)
    expect(offers("'use server'\nexport async function save() {}")).toBe(true)
    expect(offers("// Saves.\n'use strict'\n'use server'\nexport async function save() {}")).toBe(
      true,
    )
    expect(offers("import 'server-only'\n'use server'")).toBe(false)
    expect(offers("const words = 'use server'")).toBe(false)
  })

  it('finds no door in a file it does not read: write it in TypeScript, in the web app', () => {
    expect(doorsOutOfReach()).toEqual([])
    const action = "'use strict'\n'use server'\nexport async function save() {}"
    const hidden = "export const save = async () => { 'use server'; await write() }"
    for (const file of ['src/server/save.js', 'src/save.jsx', 'app/save.mjs', 'app/save.mts']) {
      expect(isOutOfReach(file, action), file).toBe(true)
      expect(isOutOfReach(file, hidden), file).toBe(true)
      expect(isOutOfReach(file, 'export const words = 1'), file).toBe(false)
    }
    for (const file of ['app/api/x/route.js', 'app/route.mjs', 'app/x/page.jsx', 'app/layout.js']) {
      expect(isOutOfReach(file, 'export const words = 1'), file).toBe(true)
    }
    for (const file of ['core/src/menu/save.ts', 'faces/one/src/save.tsx', 'core/src/save.js']) {
      expect(isOutOfReach(`packages/${file}`, action), file).toBe(true)
      expect(isOutOfReach(`packages/${file}`, hidden), file).toBe(true)
      expect(isOutOfReach(`packages/${file}`, 'export const words = 1'), file).toBe(false)
    }
    expect(isOutOfReach('src/server/save.ts', action)).toBe(false)
    expect(isOutOfReach('app/api/x/route.ts', 'export async function GET() {}')).toBe(false)
  })

  it('finds a door however its file exports it, and refuses an export with no names', () => {
    const names = (text: string) => exportsOf('route.ts', text)
    expect(names('export async function GET() {}\nexport function POST() {}')).toEqual([
      'GET',
      'POST',
    ])
    expect(names('export const { GET, POST: PUT } = handlers')).toEqual(['GET', 'PUT'])
    expect(names('export { GET, handle as POST, type Body }')).toEqual(['GET', 'POST'])
    expect(names("export { GET } from './other'")).toEqual(['GET'])
    expect(names('export default async function save() {}')).toEqual(['save'])
    expect(names('export type A = string\nexport interface B {}\nconst c = 1')).toEqual([])
    expect(() => names("export * from './other'")).toThrow('name each export')
  })
})
