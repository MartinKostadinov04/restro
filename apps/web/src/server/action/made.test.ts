// Every server action and route names its permission, or says why anybody may call it (the
// permissions plan, §9). Those from before the wrapper are in `not-moved.json`, which only shrinks:
// here a line has to go once its action has moved, and `scripts/not-moved.mjs` lets CI refuse a
// line the base branch doesn't have. Needs no database.
//
// What each door needs is written out in `permissions/`, one file for each area, so a change of it
// is seen in a review:
//   pnpm vitest run --project apps/web apps/web/src/server/action/made.test.ts -u
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { type Door, routes, serverActions } from '../access-record/doors'
import { areaOf } from '../access-record/questions'
import { type Says, saysInFile, saysOf } from './declared'
import notMoved from './not-moved.json'

const PERMISSIONS = fileURLToPath(new URL('./permissions/', import.meta.url))

const at = ({ name, file }: Door) => `${name}, in ${file}`
const doors = [...serverActions(), ...routes()]
const listed = new Set(
  Object.entries(notMoved).flatMap(([file, names]) => names.map((name) => at({ name, file }))),
)
const made = doors.flatMap((door) => {
  const says = saysOf(door)
  return says === undefined ? [] : [{ door, says }]
})
const isMade = new Set(made.map(({ door }) => at(door)))

describe('every action goes through the wrapper', () => {
  it('names a permission or a reason, unless it is on the list of those not moved yet', () => {
    const unnamed = doors.map(at).filter((door) => !isMade.has(door) && !listed.has(door))
    expect(unnamed, 'make it with action() or route() from @/server/action').toEqual([])
  })

  it('leaves the list once it has moved, or is gone', () => {
    const found = new Set(doors.map(at))
    const stale = [...listed].filter((door) => isMade.has(door) || !found.has(door))
    expect(stale, 'take these lines out of not-moved.json').toEqual([])
  })

  it('has what each of them needs written out, area by area', async () => {
    const byArea = new Map<string, string[]>()
    for (const { door, says } of made) {
      const area = door.file.startsWith('app/') ? 'routes' : areaOf(door.file)
      const needs =
        'permission' in says
          ? [says.permission, says.alternative ?? []].flat().join(' or ') +
            (says.anywhere === true ? ', at any venue' : '') +
            (says.act === undefined ? '' : `, as ${says.act}`)
          : `anybody: ${says.public}`
      byArea.set(area, [...(byArea.get(area) ?? []), `${door.name} | ${needs} | ${door.file}`])
    }
    for (const [area, lines] of byArea) {
      await expect(`${lines.sort().join('\n')}\n`).toMatchFileSnapshot(`${PERMISSIONS}${area}.txt`)
    }
    expect(readdirSync(PERMISSIONS).sort()).toEqual(
      [...byArea.keys()].map((a) => `${a}.txt`).sort(),
    )
  })
})

describe('what a door says of itself', () => {
  const FILE = 'src/server/songs/actions.ts'
  const says = (code: string, from = '@/server/action'): Says | undefined =>
    saysInFile(FILE, `import { action, route as handler } from '${from}'\n${code}`).get('save')

  it('is its permission or its reason, by whatever name the wrapper is imported', () => {
    expect(says("export const save = action({ permission: 'songs.play' }, work)")).toEqual({
      permission: 'songs.play',
    })
    expect(
      says(
        "export const save = action({ permission: 'owner.venue_delete', act: 'venue.restore' }, work)",
      ),
    ).toEqual({ permission: 'owner.venue_delete', act: 'venue.restore' })
    const two = "['songs.see', 'songs.refuse']"
    expect(
      says(
        `export const save = action({ permission: 'songs.play', alternative: ${two}, anywhere: true }, work)`,
      ),
    ).toEqual({
      permission: 'songs.play',
      alternative: ['songs.see', 'songs.refuse'],
      anywhere: true,
    })
    expect(says("export const save = handler({ public: 'A guide.' }, work)", '../action')).toEqual({
      public: 'A guide.',
    })
  })

  it.each([
    [
      'a second permission that is not written there',
      "export const save = action({ permission: 'songs.play', alternative }, work)",
    ],
    [
      'a list of other permissions of which one is not written there',
      "export const save = action({ permission: 'songs.play', alternative: ['songs.see', other] }, work)",
    ],
    [
      'an empty list of other permissions',
      "export const save = action({ permission: 'songs.play', alternative: [] }, work)",
    ],
    [
      'a place worked out when it runs',
      "export const save = action({ permission: 'songs.play', anywhere }, work)",
    ],
    [
      'an act and a second permission, of which only one would be asked',
      "export const save = action({ permission: 'owner.venue_delete', act: 'venue.restore', alternative: 'songs.play' }, work)",
    ],
    ['no permission and no reason', 'export const save = action({ input }, work)'],
    ['a blank reason', "export const save = action({ public: ' ' }, work)"],
    [
      'a permission nobody has in the list',
      "export const save = action({ permission: 'x' }, work)",
    ],
    ['a permission that is not written there', 'export const save = action({ permission }, work)'],
    [
      'something mixed in that may change it',
      "export const save = action({ permission: 'songs.play', ...more }, work)",
    ],
    [
      'both a permission and a reason',
      "export const save = action({ permission: 'songs.play', public: 'A' }, work)",
    ],
    [
      'a reason that is not written there',
      "export const save = action({ permission: 'songs.play', public: why }, work)",
    ],
    [
      'a name worked out when it runs',
      "export const save = action({ permission: 'songs.play', ['public']: 'A' }, work)",
    ],
    ['a plain function', 'export async function save() {}'],
    ['another function round the wrapper', "export const save = f(action({ public: 'A' }, work))"],
  ])('is nothing with %s', (_, code) => {
    expect(says(code)).toBeUndefined()
  })

  it('is nothing when the maker is not the wrapper', () => {
    const code = "export const save = action({ public: 'A guide.' }, work)"
    expect(says(code, './action')).toBeUndefined()
    expect(says(code, 'some-package')).toBeUndefined()
  })
})
