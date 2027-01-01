// Asks every action and route made through the wrapper with a permission, by the record's own
// questions (`access-record/`) and on the real server code. Only what the person may do is chosen
// here, one permission at a time, as no role of today can hold it:
//
// - everything but its own permission: refused;
// - its own and what that one needs, nothing else: the same answer the owner gets;
// - its own at another venue, somebody of another organisation, a weaker sign-in: refused.
//
// Restro's own permissions are not given out one by one: their team holds them all, and nobody else
// any. So a door of theirs is refused to an owner who holds everything an organisation can, and the
// second line only shows that the team gets in.
//
// A door that moves is asked from then on with no line here. Whoever writes a door for a new
// permission adds its question to the record first, which `doors.test.ts` asks for.
import '../access-record/fakes'

import { ACTION_SIGN_IN, PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from '@restro/core'
import type { Standing } from '@restro/core/service'
import { standingOfPerson, standingOfRestro } from '@restro/core/service/access-testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type Outcome, outcomeOf } from '../access-record/answer'
import { routes, serverActions } from '../access-record/doors'
import { load, questions } from '../access-record/questions'
import { openRecordWorld } from '../access-record/runner'
import type { Person } from '../access-record/world'
import { hasDatabase } from '../test-database'
import { exportOf, saysOf } from './declared'
import { declarationOf, type Refusal } from './index'

const chosen = vi.hoisted(() => ({
  standing: null as Standing | null,
  /** Whose standing the doors asked for since it was chosen. */
  readFor: [] as { tenantId: string; actor: object }[],
}))
vi.mock('@restro/core/service', async (original) => {
  const real = await original<typeof import('@restro/core/service')>()
  return {
    ...real,
    readStanding: async (...args: Parameters<typeof real.readStanding>) => {
      if (chosen.standing === null) return real.readStanding(...args)
      chosen.readFor.push(args[1])
      return chosen.standing
    },
  }
})

const doors = [...serverActions(), ...routes()].flatMap((door) => {
  const says = saysOf(door)
  return says !== undefined && 'permission' in says
    ? [
        {
          ...door,
          door,
          permission: says.permission,
          act: says.act,
          alternatives: [says.alternative ?? []].flat(),
          anywhere: says.anywhere === true,
        },
      ]
    : []
})

/** What an organisation can give its people: everything but Restro's own. */
const GIVEN = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')

/** A permission with everything it needs, and what those need. */
function withNeeds(key: PermissionKey, into = new Set<PermissionKey>()): Set<PermissionKey> {
  if (into.has(key)) return into
  into.add(key)
  const { needs }: { needs: readonly PermissionKey[] } = PERMISSION_LIST[key]
  for (const need of needs) withNeeds(need, into)
  return into
}

type PersonInput = Parameters<typeof standingOfPerson>[0]
const FRESH: PersonInput['wayIn'] = { way: 'session', fresh: true }

describe.skipIf(!hasDatabase)('an action asks for its own permission and nothing else', () => {
  const { world, ask } = openRecordWorld()

  afterEach(() => {
    chosen.standing = null
  })

  it('has one of each kind to ask', () => {
    expect(new Set(doors.map(({ file }) => file.split('/')[0]))).toEqual(new Set(['src', 'app']))
  })

  // A check that does not apply to a door is not declared for it, so a skipped test in this file
  // always means one that should have run.
  describe.each(doors)('$name ($permission)', (asks) => {
    const { name, door, permission, act, alternatives, anywhere } = asks
    const { place } = PERMISSION_LIST[permission]
    // An action of the permission with a sign-in level of its own asks that one.
    const { signIn } = act === undefined ? PERMISSION_LIST[permission] : ACTION_SIGN_IN[act]

    const somebody = (who: string): Person => {
      const found = world().people.find((one) => one.name === who && one.way === 'own sign-in')
      if (found === undefined) throw new Error(`the record has no ${who}`)
      return found
    }
    const insider = () => somebody(place === 'restro' ? "Restro's team" : 'owner')

    const asked = () => {
      const found = questions(insider()).filter((question) => question.name === name)
      if (found.length === 0) throw new Error(`the record has no question for ${name}`)
      return found
    }

    /** Their organisation, with every module on. */
    const organisation = () => {
      const { tenantId, venues } = insider().world
      const modules = { ordering: true, reservations: true, song_requests: true }
      return { tenantId, venues: venues.map(({ id }) => ({ venueId: id, modules })) }
    }

    /** Somebody of the organisation with these permissions: everywhere, or at one venue. */
    const member = (
      keys: readonly PermissionKey[],
      { at = null, wayIn = FRESH }: { at?: string | null; wayIn?: PersonInput['wayIn'] } = {},
    ) =>
      standingOfPerson(
        {
          ...organisation(),
          roles: [{ kind: null, venueId: at, keys }],
          wayIn,
          who: { kind: 'person', staffMemberId: null, userId: insider().userId },
        },
        wayIn.way !== 'session' || wayIn.fresh,
      )

    const team = (fresh: boolean) =>
      standingOfRestro({ ...organisation(), fresh, userId: insider().userId })

    /** What the door answers for these reasons, as the door itself says them. */
    const refusal = async (...why: Refusal[]): Promise<Outcome> => {
      const made = ((await load(door)) as Record<string, object>)[exportOf(door)]
      const says = made === undefined ? undefined : declarationOf(made)
      if (says === undefined || 'public' in says) throw new Error(`${name} names no permission`)
      return outcomeOf(says.refused(why))
    }

    /** Asks every question of the door with these permissions, or the person's own. */
    async function answers(standing: Standing | null, person = insider()): Promise<Outcome[]> {
      const said: Outcome[] = []
      chosen.readFor = []
      for (const question of asked()) {
        chosen.standing = standing
        said.push(await ask(question, person))
      }
      chosen.standing = null
      if (standing !== null) {
        // The standing is chosen here, so the door has to have asked for the right person's.
        const { userId, world: theirs } = person
        const right = { tenantId: theirs.tenantId, actor: expect.objectContaining({ userId }) }
        expect(chosen.readFor).toEqual(asked().map(() => expect.objectContaining(right)))
      }
      return said
    }

    const allRefused = async (got: Outcome[], ...why: Refusal[]) => {
      const no = await refusal(...why)
      expect(no.said).not.toBe('ok')
      expect(got.map(({ said }) => said)).toEqual(got.map(() => no.said))
    }

    it('refuses somebody with every permission but its own', async () => {
      const others = GIVEN.filter((key) => key !== permission && !alternatives.includes(key))
      await allRefused(await answers(member(others)), 'not_allowed')
    })

    it('gives somebody with only its own what the owner gets', async () => {
      const only =
        place === 'restro' ? team(signIn === 'fresh') : member([...withNeeds(permission)])
      const owners = (await answers(null)).map(({ said }) => said)
      expect(owners).not.toContain((await refusal('not_allowed')).said)
      expect((await answers(only)).map(({ said }) => said)).toEqual(owners)
    })

    for (const alternative of alternatives) {
      it(`lets in somebody with only the other one (${alternative})`, async () => {
        const only = member([...withNeeds(alternative)])
        const owners = (await answers(null)).map(({ said }) => said)
        expect((await answers(only)).map(({ said }) => said)).toEqual(owners)
      })

      if (PERMISSION_LIST[alternative].signIn === 'fresh') {
        it(`asks somebody with only ${alternative} to sign in again, not for another role`, async () => {
          const earlier = member([...withNeeds(alternative)], {
            wayIn: { way: 'session', fresh: false },
          })
          const got = (await answers(earlier)).map(({ said }) => said)
          const { said } = await refusal('sign_in_again')
          expect(said).not.toBe((await refusal('not_allowed')).said)
          expect(got).toEqual(got.map(() => said))
        })
      }
    }

    if (anywhere) {
      it('lets in somebody who has it at one venue alone', async () => {
        const [, other] = insider().world.venues
        const owners = (await answers(null)).map(({ said }) => said)
        const there = await answers(member([...withNeeds(permission)], { at: other.id }))
        expect(there.map(({ said }) => said)).toEqual(owners)
      })
    } else if (place === 'venue') {
      it('refuses somebody who has it at another venue', async () => {
        const [, other] = insider().world.venues
        const elsewhere = member([...withNeeds(permission)], { at: other.id })
        await allRefused(await answers(elsewhere), 'not_allowed')
      })
    }

    // What belongs to no venue is asked of the person's own organisation: no other can be named.
    if (!anywhere)
      it('refuses the owner of another organisation', async () => {
        const { world: theirs, drawnIn } = insider()
        const stranger = { ...somebody('another organisation'), world: theirs, drawnIn }
        // An owner holds every permission an organisation can, only not here; Restro's own they never do.
        const why: Record<typeof place, Refusal[]> = {
          org: ['other_organization'],
          venue: ['venue_missing'],
          restro: ['venue_missing', 'not_allowed'],
        }
        await allRefused(await answers(null, stranger), ...why[place])
      })

    if (signIn !== 'tap') {
      it('refuses a weaker sign-in', async () => {
        const [{ id: venueId }] = insider().world.venues
        const keys = [...withNeeds(permission)]
        if (signIn === 'fresh') {
          const earlier =
            place === 'restro'
              ? team(false)
              : member(keys, { wayIn: { way: 'session', fresh: false } })
          await allRefused(await answers(earlier), 'sign_in_again')
        }
        const tablet = member(keys, { wayIn: { way: 'tablet', venueId, keys } })
        if (signIn === 'pin') return allRefused(await answers(tablet), 'pin_required')
        await allRefused(await answers(tablet), 'own_sign_in_required')
        if (place === 'restro') return
        const byPin = member(keys, { wayIn: { way: 'tablet_pin', venueId, keys } })
        await allRefused(await answers(byPin), 'own_sign_in_required')
      })
    }
  })
})
