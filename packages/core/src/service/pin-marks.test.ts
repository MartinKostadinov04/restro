// Who has been shown a person's PIN, and when that means another one (the permissions plan, §5;
// #1278), through the same write path the web app uses. Skipped without a database.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { openTeamRows } from '../testing/team-world'
import type { ServiceCommand } from './commands'
import { readLog, readSeenPins } from './index'
import { withCommands } from './team-testing'
import { saveTicks } from './testing/old-ticks'

const openTeamWorld = async (name: string) => withCommands(await openTeamRows(name))
type TeamWorld = Awaited<ReturnType<typeof openTeamWorld>>
type Person = Awaited<ReturnType<TeamWorld['person']>>

describe.skipIf(!hasDatabase)('who has been shown a PIN (as the restro_app role)', () => {
  let world: TeamWorld
  let first: string
  let second: string
  let owner: Person
  let team: Awaited<ReturnType<TeamWorld['operator']>>
  /** Sees PINs, and holds what the little role holds. */
  let seeing: `rl_${string}`
  let little: `rl_${string}`
  /** More than `seeing` holds. */
  let bigger: `rl_${string}`

  beforeAll(async () => {
    world = await openTeamWorld('pin-marks')
    ;({ first, second } = world)
    owner = await world.everywhere('owner')
    team = await world.operator()
    seeing = await world.role(['people.see', 'people.pin', 'tonight.see'])
    little = await world.role(['tonight.see'])
    bigger = await world.role(['tonight.see', 'menu.item_price'])
  })
  afterAll(() => world?.close())

  const pinOf = async ({ id }: Pick<Person, 'id'>) => {
    const { rows } = await world.owner.query<{ pin: string | null; seen: string[] }>(
      'select pin_hmac as pin, pin_seen_by as seen from restro.staff_members where id = $1',
      [id],
    )
    return rows[0] ?? { pin: null, seen: [] }
  }
  /** Somebody with these roles and a PIN nobody has been shown. */
  const withPin = async (...held: [role: string, at: string | null][]) => {
    const person = await world.person(...held)
    const venueId = held[0]?.[1] ?? first
    await world.accepted({ type: 'pin.reset', staffMemberId: person.id }, owner.as, { venueId })
    return person
  }
  const reveal = (who: Person, by: Person | { as: typeof team }, venueId = first) =>
    world.accepted({ type: 'pin.reveal', staffMemberIds: [who.id] }, by.as, { venueId })
  const give = (who: Person, roleId: `rl_${string}`, where: 'organization' | string[]) =>
    world.accepted(
      { type: 'staff.give_role', staffMemberId: who.id, roleId, where } as Parameters<
        TeamWorld['run']
      >[0],
      owner.as,
    )
  const lastOf = async (who: Person, kind: string) =>
    (await world.logOf('staffMemberId', who.id)).filter((entry) => entry.kind === kind).at(-1)
  const marked = async (viewer: Person, venueId = first) => {
    const answer = await readSeenPins(world.app, {
      tenantId: world.tenantId,
      venueId,
      actor: viewer.as,
    })
    if (!answer.ok) throw new Error(answer.code)
    return answer.people
  }

  it('marks each PIN with whoever was shown it, once, and not with its own person', async () => {
    const seer = await withPin([seeing, first])
    const who = await withPin([little, first])
    await reveal(who, seer)
    await reveal(who, seer)
    await reveal(who, owner)
    expect((await pinOf(who)).seen).toEqual([seer.id, owner.id])
    await reveal(seer, seer)
    expect((await pinOf(seer)).seen).toEqual([])
    // Restro's team holds everything a club can hold.
    await reveal(seer, { as: team })
    expect((await pinOf(seer)).seen).toEqual([])
    // A new PIN has been shown to nobody.
    await world.accepted({ type: 'pin.reset', staffMemberId: who.id }, seer.as)
    expect((await pinOf(who)).seen).toEqual([])
  })

  it('draws another when they are given more and somebody who holds less has seen it', async () => {
    const seer = await world.person([seeing, first])
    const who = await withPin([little, first])
    await reveal(who, seer)
    const before = await pinOf(who)
    expect(await give(who, bigger, [first])).toEqual({ staffMemberId: who.id, newPin: true })
    const after = await pinOf(who)
    expect(after.pin).not.toBe(before.pin)
    expect(after.seen).toEqual([])
    expect(await lastOf(who, 'pin.changed')).toMatchObject({
      to_state: 'reset',
      details: { because: 'given_more', seenBy: seer.id },
    })
  })

  it('does the same through the people page’s own command', async () => {
    const seer = await world.person([seeing, first])
    const who = await withPin([little, first])
    await reveal(who, seer)
    const before = await pinOf(who)
    const command = { type: 'staff.assign', staffMemberId: who.id } as const
    expect(await world.accepted({ ...command, roleId: bigger }, owner.as)).toMatchObject({
      newPin: true,
    })
    const after = await pinOf(who)
    expect(after.pin).not.toBe(before.pin)
    // Back to the role they had: the new PIN stays.
    expect(await world.accepted({ ...command, roleId: little }, owner.as)).not.toHaveProperty(
      'newPin',
    )
    expect((await pinOf(who)).pin).toBe(after.pin)
  })

  it('draws none when nobody who saw it holds less, or they gain nothing', async () => {
    const seer = await world.person([seeing, first])
    const who = await withPin([little, first])
    await reveal(who, owner)
    const before = await pinOf(who)
    expect(await give(who, bigger, [first])).not.toHaveProperty('newPin')
    expect((await pinOf(who)).pin).toBe(before.pin)

    const same = await withPin([little, first])
    await reveal(same, seer)
    const kept = await pinOf(same)
    const again = await world.role(['tonight.see'])
    expect(await give(same, again, [first])).not.toHaveProperty('newPin')
    expect(await pinOf(same)).toEqual(kept)
  })

  it('compares every venue: the same role at one more venue is more', async () => {
    const seer = await world.person([seeing, first])
    const who = await withPin([little, first])
    await reveal(who, seer)
    expect(await give(who, little, [second])).toMatchObject({ newPin: true })
  })

  it('counts somebody who has left as holding nothing', async () => {
    const seer = await world.person([seeing, first])
    const who = await withPin([little, first])
    await reveal(who, seer)
    await world.accepted({ type: 'staff.archive', staffMemberId: seer.id }, owner.as)
    expect((await marked(owner)).map(({ id }) => id)).toContain(who.id)
    await world.owner.query(
      `update restro.staff_members set pin_seen_by = '{gone}' where id = $1`,
      [who.id],
    )
    expect((await marked(owner)).map(({ id }) => id)).toContain(who.id)
    expect(await give(who, bigger, [first])).toMatchObject({ newPin: true })
  })

  it('leaves the PINs alone when a role is edited, and names the people until they get new ones', async () => {
    const seer = await world.person([seeing, first])
    const role = await world.role(['tonight.see'])
    const one = await withPin([role, first])
    const two = await withPin([role, first])
    for (const who of [one, two]) await reveal(who, seer)
    const here = async (viewer = owner) =>
      (await marked(viewer)).filter(({ id }) => id === one.id || id === two.id)
    expect(await here()).toEqual([])
    const before = [await pinOf(one), await pinOf(two)]
    await world.accepted(
      await saveTicks(world.owner, world.tenantId, role, ['sold_out', 'tables.open_close']),
      owner.as,
    )
    expect([await pinOf(one), await pinOf(two)]).toEqual(before)
    const named = await here()
    expect(named.map(({ id }) => id).sort()).toEqual([one.id, two.id].sort())
    expect(named.every(({ mayReset }) => mayReset)).toBe(true)
    // Whoever holds less than they do now learns who they are, and can't draw for them.
    expect((await here(seer)).every(({ mayReset }) => !mayReset)).toBe(true)
    const command: ServiceCommand = {
      type: 'pin.reset_many',
      staffMemberIds: [one.id, two.id],
    }
    expect(await world.run(command, seer.as)).toMatchObject({ code: 'permission_denied' })

    await world.accepted(command, owner.as)
    expect(await here()).toEqual([])
    for (const [index, who] of [one, two].entries()) {
      expect((await pinOf(who)).pin).not.toBe(before[index]?.pin)
      expect(await lastOf(who, 'pin.changed')).toMatchObject({ to_state: 'reset' })
    }
  })

  it('names them when whoever saw the PIN is given less', async () => {
    const more = await world.role(['people.see', 'people.pin', 'tonight.see', 'menu.item_price'])
    const seer = await world.person([more, first])
    const who = await withPin([bigger, first])
    await reveal(who, seer)
    expect((await marked(owner)).map(({ id }) => id)).not.toContain(who.id)
    const before = await pinOf(who)
    await world.accepted({ type: 'staff.assign', staffMemberId: seer.id, roleId: seeing }, owner.as)
    expect((await marked(owner)).map(({ id }) => id)).toContain(who.id)
    expect(await pinOf(who)).toEqual(before)
  })

  it('names the same people while a venue is deleted and once it is back', async () => {
    const gone = await world.thirdVenue()
    const viewer = await world.person([seeing, null], [bigger, gone.id])
    const equal = await withPin([little, first], [bigger, gone.id])
    await reveal(equal, viewer)
    const more = await withPin([little, first], [bigger, gone.id])
    await reveal(more, await world.person([seeing, null], [bigger, gone.id]))
    const { seen } = await pinOf(more)
    await world.accepted(
      {
        type: 'staff.end_role',
        staffMemberId: seen[0] as `sm_${string}`,
        roleId: bigger,
        where: [gone.id],
      },
      owner.as,
    )
    const names = async () => {
      const ids = (await marked(owner)).map(({ id }) => id)
      return [equal, more].map(({ id }) => ids.includes(id))
    }
    expect(await names()).toEqual([false, true])
    await gone.remove()
    expect(await names()).toEqual([false, true])
    await gone.bringBack()
    expect(await names()).toEqual([false, true])
    await gone.remove()
  })

  it('draws new PINs for all of them or for nobody', async () => {
    const actor = await world.person([seeing, first])
    const may = await withPin([little, first])
    for (const other of [
      await withPin([bigger, first]),
      await withPin([little, second]),
      await withPin([little, first], [little, second]),
    ]) {
      const before = await pinOf(may)
      const answer = await world.run(
        { type: 'pin.reset_many', staffMemberIds: [may.id, other.id] },
        actor.as,
      )
      expect(answer.status).toBe('refused')
      expect(await pinOf(may)).toEqual(before)
    }
  })

  it('tells only about people of a venue the viewer may see', async () => {
    const seer = await world.person([seeing, second])
    const who = await withPin([little, second])
    await reveal(who, seer, second)
    await world.accepted({ type: 'staff.archive', staffMemberId: seer.id }, owner.as, {
      venueId: second,
    })
    const viewer = await world.person([seeing, first])
    expect((await marked(viewer)).map(({ id }) => id)).not.toContain(who.id)
    expect((await marked(owner, second)).map(({ id }) => id)).toContain(who.id)
    for (const [as, venueId, code] of [
      [viewer.as, second, 'permission_denied'],
      [(await world.person([little, first])).as, first, 'permission_denied'],
      [owner.as, 'vn_nowhere', 'venue_missing'],
    ] as const) {
      expect(
        await readSeenPins(world.app, {
          tenantId: world.tenantId,
          venueId,
          actor: as,
        }),
      ).toEqual({ ok: false, code })
    }
  })

  it('leaves no PIN shown to somebody who holds less, when both happen at once', async () => {
    for (let turn = 0; turn < 6; turn += 1) {
      const seer = await world.person([seeing, first])
      const who = await withPin([little, first])
      const before = await pinOf(who)
      const [shown, given] = await Promise.all([
        world.run({ type: 'pin.reveal', staffMemberIds: [who.id] }, seer.as),
        give(who, bigger, [first]),
      ])
      const after = await pinOf(who)
      // Shown first: they have another one now. Given first: it was not shown at all.
      if (shown.status === 'accepted') expect(given).toMatchObject({ newPin: true })
      else expect(after.pin).toBe(before.pin)
      expect(after.seen).toEqual([])
    }
  })

  it('says in the Log whose PINs were shown together', async () => {
    const people = [await withPin([little, first]), await withPin([little, first])]
    await world.accepted(
      { type: 'pin.reveal', staffMemberIds: people.map(({ id }) => id) },
      owner.as,
    )
    const { rows } = await world.owner.query<{ details: Record<string, unknown> }>(
      `select details from restro.log_entries
        where tenant_id = $1 and kind = 'pin.revealed' order by seq desc limit 1`,
      [world.tenantId],
    )
    expect(rows[0]?.details).toEqual({
      count: 2,
      staffMemberIds: people
        .map(({ id }) => id)
        .sort()
        .join(','),
    })
    const log = await readLog(world.app, {
      tenantId: world.tenantId,
      venueId: first,
      actor: owner.as,
    })
    if (!log.ok) throw new Error(log.code)
    const names = await world.owner.query<{ name: string }>(
      'select display_name as name from restro.staff_members where id = any($1) order by id',
      [people.map(({ id }) => id)],
    )
    const line = log.page.rows.find(({ kind }) => kind === 'pin.revealed')
    expect(line?.subject).toBe(names.rows.map(({ name }) => name).join(', '))
  })
})
