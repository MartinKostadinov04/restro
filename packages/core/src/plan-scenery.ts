// Non-bookable geometry belongs to a venue's plan, never to the platform's renderer.
// Only bounded rectangles and escaped labels cross this boundary: no paths, URLs or markup.
import { z } from 'zod'

import { PLAN_GRID } from './spot-shapes'

const coordinate = z.number().int().min(0).max(PLAN_GRID)
const size = z.number().int().min(1).max(PLAN_GRID)
const box = { x: coordinate, y: coordinate, width: size, height: size }

export const PlanScenerySchema = z
  .array(
    z.discriminatedUnion('kind', [
      // fixture = any fixed, non-bookable shape that is not a wall, sofa or column (a bar counter, a
      // DJ booth, a stage)
      z.strictObject({ kind: z.enum(['wall', 'sofa', 'column', 'fixture']), ...box }),
      z.strictObject({
        kind: z.literal('label'),
        ...box,
        text: z.string().trim().min(1).max(80),
        vertical: z.boolean(),
      }),
    ]),
  )
  .max(1000)
  .superRefine((items, ctx) => {
    items.forEach((item, index) => {
      if (item.x + item.width > PLAN_GRID || item.y + item.height > PLAN_GRID) {
        ctx.addIssue({ code: 'custom', path: [index], message: 'scenery_outside_plan' })
      }
    })
  })

export type PlanScenery = z.infer<typeof PlanScenerySchema>

/** Old plans have no scenery; malformed stored geometry never becomes drawing instructions. */
export function readPlanScenery(value: unknown): PlanScenery {
  const parsed = PlanScenerySchema.safeParse(value)
  return parsed.success ? parsed.data : []
}
