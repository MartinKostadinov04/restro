// A reviewable update for the existing club, not a demo reseed. No I/O, sign-in or writes here.
// The host reads the venue's current editor view, reviews these commands, then runs them through
// runSettingsCommand(scope, command, { own: true }) as a person with settings.reservations.
// Do not run while another person edits the drawing: spot.save carries the complete read row.
//
// A one-club script helper, so it lives beside the seeds and never in the app: the app does not load
// the club's scenery. A script never imports the service write path itself (dependency-cruiser's
// `core-service-only-from-service-callers`), so the plan and its spots are typed from the editor's
// read as Settings sees it, and each command is checked through the seed bridge.
import { checkSpotPlace, type PlanScenery, type SpotPlace } from '@restro/core'

import { readsAsServiceCommand } from '../../src/server/seed/service'
import type { ReservationsView } from '../../src/server/settings/reservations-view'
import { clubBiadFloor } from './club-biad-plan'

/** A plan as the editor reads it. */
export type EditorPlan = ReservationsView['plan']['plans'][number]
/** A spot as the editor reads it. */
export type EditorSpot = ReservationsView['plan']['spots'][number]

/** The two commands a restoration sends, in the shape the service write path reads. */
export type RestoreCommand =
  | {
      readonly type: 'plan.save'
      readonly planId: string
      readonly name: string
      readonly scenery: PlanScenery
    }
  | ({
      readonly type: 'spot.save'
      readonly spotId: string
      readonly planId: string
      readonly name: string
      readonly kind: string
      readonly seats: EditorSpot['seats']
      readonly tableId: EditorSpot['tableId']
    } & SpotPlace)

type Restoration =
  | { readonly ok: true; readonly commands: readonly RestoreCommand[] }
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
  const shapeCommands: RestoreCommand[] = []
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
  const commands: RestoreCommand[] = [
    { type: 'plan.save', planId: plan.id, name: plan.name, scenery },
    ...shapeCommands,
  ]
  if (!commands.every(readsAsServiceCommand)) {
    return { ok: false, problems: ['invalid_restoration_command'] }
  }
  return { ok: true, commands }
}
