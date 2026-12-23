// Asks every action and route made through the wrapper with a permission, by the record's own
// questions (`access-record/`) and on the real server code. Only what the person may do is chosen
// here, one permission at a time, as no role of today can hold it:
//
// - everything but its own permission: refused;
// - its own and what that one needs, nothing else: the same answer the owner gets;
// - its own at another venue, somebody of another organisation, a weaker sign-in: refused.
//
// A door that moves is asked from then on with no line here. Whoever writes a door for a new
// permission adds its question to the record first, which `doors.test.ts` asks for.
import '../access-record/fakes'

import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from '@restro/core'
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

const chosen = vi.hoisted(() => ({ standing: null as Standing | null }))
vi.mock('@restro/core/service', async (original) => {
  const real = await original<typeof import('@restro/core/service')>()
  return {
    ...real,
    readStanding: async (...args: Parameters<typeof real.readStanding>) =>
      chosen.standing ?? real.readStanding(...args),
  }
})

const doors = [...serverActions(), ...routes()].flatMap((door) => {
  const says = saysOf(door)
  return says !== undefined && 'permission' in says
    ? [{ ...door, door, permission: says.permission }]
    : []
})

const CLUB = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')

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

  describe.each(doors)('$name ($permission)', ({ name, door, permission }) => {
    const { place, signIn } = PERMISSION_LIST[permission]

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

    /** Somebody of the club with these permissions: everywhere, or at one venue. */
    const club = (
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
      for (const question of asked()) {
        chosen.standing = standing
        said.push(await ask(question, person))
      }
      chosen.standing = null
      return said
    }

    const allRefused = async (got: Outcome[], ...why: Refusal[]) => {
      const no = await refusal(...why)
      expect(no.said).not.toBe('ok')
      expect(got.map(({ said }) => said)).toEqual(got.map(() => no.said))
    }

    it('refuses somebody with every permission but its own', async () => {
      const others = CLUB.filter((key) => key !== permission)
      await allRefused(await answers(club(others)), 'not_allowed')
    })

    it('gives somebody with only its own what the owner gets', async () => {
      const only =
        place === 'restro'
          ? standingOfRestro({
              ...organisation(),
              fresh: signIn === 'fresh',
              userId: insider().userId,
            })
          : club([...withNeeds(permission)])
      const owners = (await answers(null)).map(({ said }) => said)
      expect(owners).not.toContain((await refusal('not_allowed')).said)
      expect((await answers(only)).map(({ said }) => said)).toEqual(owners)
    })

    it.skipIf(place !== 'venue')('refuses somebody who has it at another venue', async () => {
      const [, other] = insider().world.venues
      const elsewhere = club([...withNeeds(permission)], { at: other.id })
      await allRefused(await answers(elsewhere), 'not_allowed')
    })

    it('refuses the owner of another organisation', async () => {
      const { world: theirs, drawnIn } = insider()
      const stranger = { ...somebody('another organisation'), world: theirs, drawnIn }
      // An owner holds every permission a club can, only not here; Restro's own they never do.
      const why: Record<typeof place, Refusal[]> = {
        org: ['other_organization'],
        venue: ['venue_missing'],
        restro: ['venue_missing', 'not_allowed'],
      }
      await allRefused(await answers(null, stranger), ...why[place])
    })

    it.skipIf(signIn === 'tap')('refuses a weaker sign-in', async () => {
      const [{ id: venueId }] = insider().world.venues
      const keys = [...withNeeds(permission)]
      if (signIn === 'fresh') {
        const earlier = club(keys, { wayIn: { way: 'session', fresh: false } })
        await allRefused(await answers(earlier), 'sign_in_again')
      }
      const tablet = club(keys, { wayIn: { way: 'tablet', venueId } })
      if (signIn === 'pin') return allRefused(await answers(tablet), 'pin_required')
      await allRefused(await answers(tablet), 'own_sign_in_required')
      if (place === 'restro') return
      const byPin = club(keys, { wayIn: { way: 'tablet_pin', venueId } })
      await allRefused(await answers(byPin), 'own_sign_in_required')
    })
  })
})
