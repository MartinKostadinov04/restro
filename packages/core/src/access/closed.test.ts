import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as closedFile from './closed'
import {
  type AccessInput,
  Can,
  type HeldRole,
  makeAccess,
  makeAuthority,
  makeHeld,
  makeNoAccess,
  makeRestroAccess,
  makeRestroHeld,
  type Need,
  type Where,
} from './closed'
import type { Access, Held } from './index'
import * as folder from './index'
import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type PersonWayIn,
  proves,
  TABLET_PERMISSIONS,
} from './index'
import { systemAuthority } from './system-authority'

const A = 'venue-a'
const B = 'venue-b'
const VENUES = [A, B]
const ON = { ordering: true, reservations: true, song_requests: true }
const who = { kind: 'person', staffMemberId: 'staff-1', userId: 'user-1' } as const
const OWNER: HeldRole = { kind: 'owner', venueId: null }
const FRESH: PersonWayIn = { way: 'session', fresh: true }

const VENUE_KEYS = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place === 'venue')
const ORG_KEYS = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place === 'org')
const RESTRO_KEYS = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place === 'restro')

/** Asks for a key only known when the test runs. */
const at = (venueId: string | null) => ({ venueId }) as Where<PermissionKey>

const club = (venueId: string | null, ...keys: string[]): HeldRole => ({
  kind: null,
  venueId,
  keys,
})
const held = (...roles: HeldRole[]) => makeHeld({ tenantId: 'org-1', venueIds: VENUES, roles })
const access = (roles: HeldRole[], wayIn: PersonWayIn = FRESH, more: Partial<AccessInput> = {}) =>
  makeAccess({
    tenantId: 'org-1',
    venues: VENUES.map((venueId) => ({ venueId, modules: ON })),
    roles,
    wayIn,
    who,
    ...more,
  })
/** Everything `it` answers yes to at one place. */
const yes = (it: Held | Access, venueId: string | null) =>
  PERMISSION_KEYS.filter((key) => it.holds(key, at(venueId)))

const anyKeys = fc.subarray([...PERMISSION_KEYS])
const anyPlace = fc.constantFrom(A, B, null)
const anyRole = fc.oneof(
  fc.record({ kind: fc.constant(null), venueId: anyPlace, keys: anyKeys }),
  fc.constant(OWNER),
)
const anyRoles = fc.array(anyRole, { maxLength: 4 })
const anyWayIn: fc.Arbitrary<PersonWayIn> = fc.constantFrom<PersonWayIn>(
  { way: 'session', fresh: true },
  { way: 'session', fresh: false },
  { way: 'tablet', venueId: A, keys: TABLET_PERMISSIONS },
  { way: 'tablet_pin', venueId: A, keys: TABLET_PERMISSIONS },
  { way: 'telegram' },
  { way: 'set_for_later' },
)

describe('what a person holds', () => {
  it('never answers for another venue or the whole organisation from a role at one venue', () => {
    fc.assert(
      fc.property(anyKeys, (keys) => {
        const here = held(club(A, ...keys))
        expect(yes(here, A)).toEqual(keys.filter((key) => PERMISSION_LIST[key].place === 'venue'))
        expect(yes(here, B)).toEqual([])
        expect(yes(here, null)).toEqual([])
        const may = access([club(A, ...keys)], { way: 'set_for_later' })
        expect(yes(may, A)).toEqual(yes(here, A))
        expect(yes(may, B)).toEqual([])
        expect(yes(may, null)).toEqual([])
      }),
    )
  })

  it('answers at every venue from a role for the whole organisation, and at no other', () => {
    const everywhere = held(club(null, 'menu.see', 'styles.save'))
    expect(yes(everywhere, A)).toEqual(['menu.see'])
    expect(yes(everywhere, B)).toEqual(['menu.see'])
    expect(yes(everywhere, null)).toEqual(['styles.save'])
    expect(yes(everywhere, 'venue-of-another-organisation')).toEqual([])
    expect(yes(held(club('gone', 'menu.see')), 'gone')).toEqual([])
  })

  it('gives an owner everything a club can hold and nothing of Restro’s', () => {
    const owner = held(OWNER)
    expect(yes(owner, A)).toEqual(VENUE_KEYS)
    expect(yes(owner, null)).toEqual(ORG_KEYS)
  })

  it('grants nothing for a key it does not know, one of Restro’s, or an owner at one venue', () => {
    expect(yes(held(club(A, 'tables.open_close', 'constructor', ...RESTRO_KEYS)), A)).toEqual([])
    expect(yes(held(club(null, ...RESTRO_KEYS)), A)).toEqual([])
    const malformed = { kind: 'owner', venueId: A } as unknown as HeldRole
    expect(yes(held(malformed), A)).toEqual([])
  })

  it('holds everywhere only what is held for the whole organisation', () => {
    expect(held(club(null, 'menu.see')).holdsEverywhere('menu.see')).toBe(true)
    expect(held(club(A, 'menu.see'), club(B, 'menu.see')).holdsEverywhere('menu.see')).toBe(false)
    expect(held(OWNER).holdsEverywhere('restro.module_open')).toBe(false)
  })

  it('covers another only where it holds as much, place by place', () => {
    expect(held(club(A, 'menu.see')).covers(held(club(A, 'menu.see')))).toBe(true)
    expect(held(club(A, 'menu.see')).covers(held(club(B, 'menu.see')))).toBe(false)
    expect(held(club(null, 'menu.see')).covers(held(club(B, 'menu.see')))).toBe(true)
    // Every venue there is today is not the whole organisation.
    const each = held(club(A, 'menu.see'), club(B, 'menu.see'))
    expect(each.covers(held(club(null, 'menu.see')))).toBe(false)
    const elsewhere = makeHeld({ tenantId: 'org-2', venueIds: VENUES, roles: [] })
    expect(held(OWNER).covers(elsewhere)).toBe(false)
    const restro = makeRestroHeld({ tenantId: 'org-1', venueIds: VENUES })
    expect(restro.covers(held(OWNER))).toBe(true)
    expect(held(OWNER).covers(restro)).toBe(false)
  })

  it('covers exactly when no single question is answered better by the other', () => {
    fc.assert(
      fc.property(anyRoles, anyRoles, (mine, theirs) => {
        const [me, them] = [held(...mine), held(...theirs)]
        expect(me.covers(me)).toBe(true)
        if (!me.covers(them)) return
        for (const place of [A, B, null]) {
          expect(yes(me, place)).toEqual(expect.arrayContaining(yes(them, place)))
        }
      }),
    )
  })
})

describe('what somebody may do now', () => {
  it('is never more than their roles, except the tablet’s own list at its own venue', () => {
    fc.assert(
      fc.property(anyRoles, anyWayIn, (roles, wayIn) => {
        const may = access(roles, wayIn)
        const all = held(...roles)
        for (const place of [A, B, null]) {
          const own = 'venueId' in wayIn && wayIn.venueId === place ? TABLET_PERMISSIONS : []
          for (const key of yes(may, place)) {
            expect(all.holds(key, at(place)) || own.some((listed) => listed === key), key).toBe(
              true,
            )
          }
        }
      }),
    )
  })

  it('is cut by the modules of each venue', () => {
    const venues = [
      { venueId: A, modules: { ...ON, reservations: false } },
      { venueId: B, modules: ON },
    ]
    const may = access([OWNER], FRESH, { venues })
    expect(may.holds('bookings.see', { venueId: A })).toBe(false)
    expect(may.holds('bookings.see', { venueId: B })).toBe(true)
    expect(may.holds('tonight.see', { venueId: A })).toBe(true)
    const team = makeRestroAccess({ tenantId: 'org-1', venues, fresh: true, userId: 'u' })
    expect(team.holds('bookings.see', { venueId: A })).toBe(false)
  })

  it('is cut by how they signed in', () => {
    const owner = (wayIn: PersonWayIn) => access([OWNER], wayIn)
    const signIn = (key: PermissionKey) => PERMISSION_LIST[key].signIn
    expect(yes(owner(FRESH), A)).toEqual(VENUE_KEYS)
    expect(yes(owner({ way: 'session', fresh: false }), A)).toEqual(
      VENUE_KEYS.filter((key) => signIn(key) !== 'fresh'),
    )
    expect(yes(owner({ way: 'set_for_later' }), null)).toEqual(ORG_KEYS)
    expect(yes(owner({ way: 'telegram' }), A)).toEqual(['calls.alert_done'])
    expect(yes(access([club(A, 'menu.see')], { way: 'telegram' }), A)).toEqual([])
  })

  it('leaves Owner and Admin out of a PIN, and counts the person’s other roles', () => {
    const pin: PersonWayIn = { way: 'tablet_pin', venueId: A, keys: TABLET_PERMISSIONS }
    const admin: HeldRole = { kind: 'admin', venueId: null, keys: [...PERMISSION_KEYS] }
    expect(yes(access([OWNER, admin], pin), A)).toEqual([...TABLET_PERMISSIONS])
    const sold = { kind: 'staff', venueId: A, keys: ['menu.item_sold_out', 'menu.see'] } as const
    expect(yes(access([OWNER, sold], pin), A).sort()).toEqual(
      [...TABLET_PERMISSIONS, 'menu.item_sold_out'].sort(),
    )
    // A role for the whole organisation counts, at this tablet's venue only.
    const everywhere = access([club(null, 'records.log', 'styles.save')], pin)
    expect(everywhere.holds('records.log', { venueId: A })).toBe(true)
    expect(everywhere.holds('records.log', { venueId: B })).toBe(false)
    expect(yes(everywhere, null)).toEqual([])
  })

  it('gives a tablet with nobody named what its own role holds, whatever its account does', () => {
    const tablet = access([OWNER], { way: 'tablet', venueId: A, keys: TABLET_PERMISSIONS })
    expect(yes(tablet, A)).toEqual([...TABLET_PERMISSIONS])
    expect(yes(tablet, B)).toEqual([])
    // Only what a tap reaches counts, whatever is on the role, and nothing nobody has heard of.
    const wide = ['tonight.see', 'menu.item_sold_out', 'no.such_thing']
    expect(yes(access([], { way: 'tablet', venueId: A, keys: wide }), A)).toEqual(['tonight.see'])
    expect(yes(access([], { way: 'tablet', venueId: A, keys: [] }), A)).toEqual([])
  })

  it('says for whom something is meant, whatever its module and however old the sign-in', () => {
    const venues = [{ venueId: A, modules: { ...ON, ordering: false } }]
    const here = { venueId: A } as const
    const keys = ['calls.see', 'payments.storno', 'tables.pos_tables'] as const
    const of = (wayIn: PersonWayIn) => {
      const may = access([club(A, ...keys)], wayIn, { venues })
      return keys.filter((key) => may.inRole(key, here))
    }
    expect(of({ way: 'session', fresh: false })).toEqual([...keys])
    expect(access([club(A, ...keys)], FRESH, { venues }).holds('calls.see', here)).toBe(false)
    // A tablet reaches no further than what a PIN opens, and with nobody named than a tap.
    expect(of({ way: 'tablet_pin', venueId: A, keys: [] })).toEqual([
      'calls.see',
      'payments.storno',
    ])
    expect(of({ way: 'tablet', venueId: A, keys })).toEqual(['calls.see'])
    expect(access([OWNER], FRESH, { venues }).inRole('calls.see', { venueId: B })).toBe(false)
  })

  it('gives Restro’s team everything, its own permissions included, by the same sign-in', () => {
    const venues = VENUES.map((venueId) => ({ venueId, modules: ON }))
    const team = (fresh: boolean) =>
      makeRestroAccess({ tenantId: 'org-1', venues, fresh, userId: 'user-9' })
    expect(yes(team(true), A)).toEqual([...VENUE_KEYS, ...RESTRO_KEYS])
    expect(yes(team(true), null)).toEqual(ORG_KEYS)
    expect(team(false).holds('restro.module_open', { venueId: A })).toBe(false)
    expect(team(true).covers(access([OWNER]))).toBe(true)
    expect(access([OWNER]).covers(team(true))).toBe(false)
    const elsewhere = makeRestroAccess({ tenantId: 'org-2', venues, fresh: true, userId: 'u' })
    expect(elsewhere.covers(access([]))).toBe(false)
  })

  it('refuses a guest, the system, a POS integration, and a way in that is not on the list', () => {
    const nobody = makeNoAccess('org-1')
    expect([...yes(nobody, A), ...yes(nobody, null)]).toEqual([])
    expect(nobody.check('tonight.see', { venueId: A })).toBeNull()
    const unheardOf = access([OWNER], { way: 'fax' } as unknown as PersonWayIn)
    expect([...yes(unheardOf, A), ...yes(unheardOf, null)]).toEqual([])
  })

  it('answers a list of needs only when each is held where it is asked', () => {
    const may = access([club(A, 'menu.see', 'menu.item_price'), club(B, 'menu.see')])
    const price: Need = { key: 'menu.item_price', venueId: A }
    expect(may.holdsAll([price, { key: 'menu.see', venueId: B }])).toBe(true)
    expect(may.holdsAll([price, { key: 'menu.item_price', venueId: B }])).toBe(false)
    expect(may.holdsAll([])).toBe(false)
  })
})

describe('the proof of a passed check', () => {
  const where = { tenantId: 'org-1', venueId: A }
  const may = access([club(A, 'tables.table_edit')])

  it('comes from a check that passed, and names who and where', () => {
    const can = may.check('tables.table_edit', { venueId: A })
    expect(can).toMatchObject({ key: 'tables.table_edit', ...where, who })
    expect(may.check('tables.table_edit', { venueId: B })).toBeNull()
    expect(may.check('tables.area_edit', { venueId: A })).toBeNull()
  })

  it('proves its own permission at its own place, and nothing made elsewhere proves any', () => {
    const can = may.check('tables.table_edit', { venueId: A })
    expect(proves(can, 'tables.table_edit', where)).toBe(true)
    expect(proves(can, 'tables.table_edit', { ...where, venueId: B })).toBe(false)
    expect(proves(can, 'tables.table_edit', { ...where, tenantId: 'org-2' })).toBe(false)
    expect(proves(can, 'tables.area_edit', where)).toBe(false)
    expect(proves({ key: 'tables.table_edit', ...where, who }, 'tables.table_edit', where)).toBe(
      false,
    )
    expect(proves({ ...can }, 'tables.table_edit', where)).toBe(false)
    expect(proves(null, 'tables.table_edit', where)).toBe(false)
  })
})

describe('the authority a writer asks', () => {
  const stated = { tenantId: 'org-1', source: 'manual', actor: 'user:user-1' }
  const price: Need = { key: 'menu.item_price', venueId: A }
  const priceAtB: Need = { key: 'menu.item_price', venueId: B }
  const authority = (may: Access) =>
    makeAuthority({
      purpose: 'edit',
      tenantId: 'org-1',
      venueId: A,
      signs: (source, actor) => source === 'manual' && actor === 'user:user-1',
      asks: { access: async () => may },
    })
  const priced = authority(access([club(A, 'menu.item_price')]))

  it('answers with the author every row carries, once everything asked is held', async () => {
    const signed = await priced.check(null, stated, [[price]])
    expect(signed).toMatchObject({ ...stated, who })
    expect(Object.isFrozen(signed)).toBe(true)
    expect(Object.isFrozen(priced)).toBe(true)
    expect(priced.isSystem).toBe(false)
  })

  it('needs every entry, and only one permission inside an entry', async () => {
    expect(await priced.check(null, stated, [[price], [priceAtB]])).toBeNull()
    expect(await priced.check(null, stated, [[priceAtB, price]])).not.toBeNull()
    expect(await priced.check(null, stated, [[price], []])).toBeNull()
  })

  it('never passes a person nothing was asked of, nor somebody unknown', async () => {
    expect(await priced.check(null, stated, [])).toBeNull()
    expect(await authority(makeNoAccess('org-1')).check(null, stated, [[price]])).toBeNull()
  })

  it.each([
    { tenantId: 'org-2' },
    { source: 'integration:in_x' },
    { actor: 'user:user-2' },
    { actor: 'system' },
  ])('signs nothing that states another author: %o', async (other) => {
    expect(priced.signs({ ...stated, ...other })).toBe(false)
    expect(await priced.check(null, { ...stated, ...other }, [[price]])).toBeNull()
  })

  it('a job signs with its reason, and only its own source and author', async () => {
    const [sync, upload, stock] = (['sync', 'catalogue_upload', 'stock'] as const).map((reason) =>
      systemAuthority({ tenantId: 'org-1', reason }),
    )
    for (const [job, reason] of [
      [sync, 'sync'],
      [upload, 'catalogue_upload'],
      [stock, 'stock'],
    ] as const) {
      expect(job?.isSystem).toBe(true)
      const ways = ['manual', 'till:in_x', 'till:in_y'].flatMap((source) =>
        ['user:user-1', 'operator:user-1', 'system', 'integration:in_x'].map((actor) => ({
          tenantId: 'org-1',
          source,
          actor,
        })),
      )
      const signed = ways.filter((way) => job?.signs(way))
      expect(signed.length).toBeGreaterThan(0)
      // No job writes as a person of the organisation.
      expect(signed.filter(({ actor }) => actor === 'user:user-1')).toEqual([])
      for (const way of signed) {
        expect((await job?.check(null, way, []))?.who).toEqual({ kind: 'system', reason })
        expect(await job?.check(null, { ...way, tenantId: 'org-2' }, [])).toBeNull()
      }
    }
  })
})

describe('closed', () => {
  const may = access([OWNER])
  const can = may.check('menu.see', { venueId: A })

  it('shows no names, however it is looked at', () => {
    for (const closed of [held(OWNER), may]) {
      expect(Reflect.ownKeys(closed)).toEqual([])
      expect(JSON.stringify(closed)).toBe('{}')
      expect(Object.isFrozen(closed)).toBe(true)
    }
    expect(Object.isFrozen(can)).toBe(true)
  })

  it('leaves the folder without its makers or its classes', () => {
    const hidden = /^make|^(Held|Access|Can|Authority|Signed)$/
    expect(Object.keys(folder).filter((name) => hidden.test(name))).toEqual([])
    const closed = Object.keys(closedFile).filter((name) => name in folder)
    expect(closed).toEqual(['proves'])
  })

  it('cannot be made from one that exists', () => {
    for (const closed of [held(OWNER), may, can]) {
      const Class = (closed as object).constructor as new (...given: unknown[]) => unknown
      expect(() => new Class(Symbol('access'), 'org-1')).toThrow('only a passed check')
    }
    expect(Can.isProof(Object.create(Can.prototype))).toBe(false)
  })

  it('does not compile when made by hand, asked at the wrong place, or used for another key', () => {
    const notRun = () => {
      // @ts-expect-error nothing but the makers gives a Held
      const byHand: Held = { holds: () => true, holdsEverywhere: () => true, covers: () => true }
      const accessByHand: Access = {
        holds: () => true,
        holdsAll: () => true,
        covers: () => true,
        check: () => null,
        // @ts-expect-error nothing but the makers gives an Access
        extra: true,
      }
      // @ts-expect-error nothing but a passed check gives a Can
      const canByHand: Can<'menu.see'> = { key: 'menu.see', ...where, who }
      // @ts-expect-error a Held is not an Access
      const wrongQuestion: Access = held(OWNER)
      // @ts-expect-error a venue's permission is asked at a venue
      may.holds('menu.see', { venueId: null })
      // @ts-expect-error the whole organisation's permission is asked for the whole organisation
      may.holds('styles.save', { venueId: A })
      // @ts-expect-error a key that is not on the list
      may.holds('menu.everything', { venueId: A })
      // @ts-expect-error a need names the place its permission has
      const need: Need = { key: 'menu.see', venueId: null }
      // @ts-expect-error a proof for one permission is not one for another
      const other: Can<'menu.item_price'> | null = may.check('menu.see', { venueId: A })
      return [byHand, accessByHand, canByHand, wrongQuestion, need, other]
    }
    expect(notRun).toBeTypeOf('function')
  })
  const where = { tenantId: 'org-1', venueId: A }
})
