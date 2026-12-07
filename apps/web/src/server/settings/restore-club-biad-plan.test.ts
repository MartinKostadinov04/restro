import type { EditorSpot } from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import { clubBiadFloor } from '../../../scripts/lib/club-biad-plan'
import { restoreClubBiadPlan } from './restore-club-biad-plan'

const plan = { id: 'fp_0000000000000000000000', name: 'Existing Biad plan' }
const existing = (): EditorSpot[] =>
  clubBiadFloor().spots.map((spot, index) => ({
    id: `sp_${String(index).padStart(22, '0')}`,
    planId: plan.id,
    name: spot.name,
    kind: spot.kind,
    place: {
      shape: spot.kind === 'booth' ? 'booth' : spot.shape,
      x: spot.x,
      y: spot.y,
      width: spot.width,
      height: spot.height,
      rotation: 0,
    },
    seats: index + 1,
    tableId: spot.takesOrders ? `tb_${String(index).padStart(22, '0')}` : null,
    bookings: index,
  }))

describe('a targeted Biad drawing restoration', () => {
  it('updates existing shapes while preserving ids, geometry and every operational field', () => {
    const spots = existing()
    const result = restoreClubBiadPlan(plan, spots)
    if (!result.ok) throw new Error(result.problems.join(','))
    expect(result.commands.filter((cmd) => cmd.type === 'spot.save')).toHaveLength(16)
    for (const command of result.commands) {
      expect(['plan.save', 'spot.save']).toContain(command.type)
      if (command.type !== 'spot.save') continue
      const before = spots.find((spot) => spot.id === command.spotId)
      expect(before).toBeDefined()
      expect(command).toMatchObject({
        spotId: before?.id,
        planId: before?.planId,
        name: before?.name,
        kind: before?.kind,
        x: before?.place.x,
        y: before?.place.y,
        width: before?.place.width,
        height: before?.place.height,
        rotation: before?.place.rotation,
        seats: before?.seats,
        tableId: before?.tableId,
      })
      expect(command.shape).toBe('circle')
    }
  })

  it('preserves new places and scenery, and does not duplicate restored scenery on a second review', () => {
    const spots = existing()
    const extra = spots[0]
    if (extra === undefined) throw new Error('missing fixture')
    spots.push({ ...extra, id: 'sp_new', name: 'New addition' })
    const addition = { kind: 'fixture' as const, x: 1, y: 1, width: 20, height: 20 }
    const once = restoreClubBiadPlan({ ...plan, scenery: [addition] }, spots)
    if (!once.ok) throw new Error('refused')
    expect(once.commands.some((cmd) => cmd.type === 'spot.save' && cmd.spotId === 'sp_new')).toBe(
      false,
    )
    const save = once.commands[0]
    if (save?.type !== 'plan.save' || save.scenery === undefined) throw new Error('missing scenery')
    expect(save.scenery).toContainEqual(addition)
    const twice = restoreClubBiadPlan({ ...plan, scenery: save.scenery }, spots)
    if (!twice.ok) throw new Error('refused repeat')
    expect(twice.commands[0]).toEqual(save)
  })

  it('refuses missing, ambiguous or incompatible places before producing any write', () => {
    const spots = existing()
    const first = spots[0]
    if (first === undefined) throw new Error('missing fixture')
    expect(restoreClubBiadPlan(plan, spots.slice(1))).toMatchObject({ ok: false })
    expect(restoreClubBiadPlan(plan, [...spots, { ...first, id: 'sp_duplicate' }])).toMatchObject({
      ok: false,
    })
    expect(
      restoreClubBiadPlan(
        plan,
        spots.map((spot) => ({ ...spot, planId: 'fp_other' })),
      ),
    ).toMatchObject({ ok: false })
    spots[0] = { ...first, place: { ...first.place, width: first.place.width + 1 } }
    expect(restoreClubBiadPlan(plan, spots)).toMatchObject({
      ok: false,
      problems: [`incompatible_geometry:${first.name}`],
    })
  })

  it('refuses a command with an invalid stored identifier before returning any writes', () => {
    expect(
      restoreClubBiadPlan(
        { ...plan, id: 'bad' },
        existing().map((spot) => ({ ...spot, planId: 'bad' })),
      ),
    ).toMatchObject({ ok: false })
  })
})
