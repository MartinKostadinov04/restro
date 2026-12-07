// A reviewable update for the existing club, not a demo reseed. No I/O, sign-in or writes here.
// The host reads the venue's current editor view, reviews these commands, then runs them through
// runSettingsCommand(scope, command, { own: true }) as a person with settings.reservations.
// Do not run while another person edits the drawing: spot.save carries the complete read row.
import { checkSpotPlace, type PlanScenery } from '@restro/core'
import {
  type EditorPlan,
  type EditorSpot,
  type ServiceCommand,
  ServiceCommandSchema,
} from '@restro/core/service'

import { clubBiadFloor } from '../../../scripts/lib/club-biad-plan'

type Restoration =
  | { readonly ok: true; readonly commands: readonly ServiceCommand[] }
  | { readonly ok: false; readonly problems: readonly string[] }

/**
 * Match all 118 known places before producing any write. Newer places and their bookings stay
 * untouched. Only an old shape changes: all coordinates, seat overrides, kinds, table links and
 * ids come from the current row. A custom non-square booth is refused rather than silently moved.
 * Existing scenery is retained; exact copies of the reference primitives are not added twice.
 */
export function restoreClubBiadPlan(
  plan: Pick<EditorPlan, 'id' | 'name'> & { readonly scenery?: PlanScenery },
  spots: readonly EditorSpot[],
): Restoration {
  const floor = clubBiadFloor()
  const own = spots.filter((spot) => spot.planId === plan.id)
  const byName = new Map<string, EditorSpot>()
  const problems: string[] = []
  const ids = new Set<string>()
  for (const spot of own) {
    if (byName.has(spot.name)) problems.push(`duplicate_name:${spot.name}`)
    if (ids.has(spot.id)) problems.push(`duplicate_id:${spot.id}`)
    byName.set(spot.name, spot)
    ids.add(spot.id)
  }
  const shapeCommands: unknown[] = []
  for (const reference of floor.spots) {
    const spot = byName.get(reference.name)
    if (spot === undefined) {
      problems.push(`missing_spot:${reference.name}`)
      continue
    }
    if (spot.place.shape === reference.shape) continue
    const desired = checkSpotPlace({ ...spot.place, shape: reference.shape })
    if (!desired.ok) {
      problems.push(`incompatible_geometry:${spot.name}`)
      continue
    }
    shapeCommands.push({
      type: 'spot.save',
      spotId: spot.id,
      planId: spot.planId,
      name: spot.name,
      kind: spot.kind,
      ...desired.place,
      seats: spot.seats,
      tableId: spot.tableId,
    })
  }
  if (problems.length > 0) return { ok: false, problems }
  const scenery = [...(plan.scenery ?? [])]
  const sceneryKey = (item: PlanScenery[number]): string =>
    JSON.stringify([
      item.kind,
      item.x,
      item.y,
      item.width,
      item.height,
      ...(item.kind === 'label' ? [item.text, item.vertical] : []),
    ])
  const seen = new Set(scenery.map(sceneryKey))
  for (const item of floor.scenery) {
    const key = sceneryKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    scenery.push(item)
  }
  if (scenery.length > 1000) return { ok: false, problems: ['too_much_scenery'] }
  const commands: ServiceCommand[] = []
  for (const candidate of [
    { type: 'plan.save', planId: plan.id, name: plan.name, scenery },
    ...shapeCommands,
  ]) {
    const checked = ServiceCommandSchema.safeParse(candidate)
    if (!checked.success) return { ok: false, problems: ['invalid_restoration_command'] }
    commands.push(checked.data)
  }
  return { ok: true, commands }
}
