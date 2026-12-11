'use client'

// Non-bookable venue geometry: fixed rectangles, escaped text, and no pointer targets.
// The same layer is used in the night plan, the table picker and the plan editor, so none of them
// loses its bearings. Every colour is a theme token (`app/globals.css`), so dark mode has its own.
import type { PlanScenery } from '@restro/core'
import { useTranslations } from 'next-intl'

import { planLabelSize } from './plan-label-fit'
import type { PlanBox } from './plan-shape'

const SURFACE = {
  wall: 'fill-muted-foreground/65',
  sofa: 'fill-plan-sofa stroke-plan-sofa-edge',
  column: 'fill-foreground stroke-muted-foreground',
  // fixture = any fixed, non-bookable shape that is not a wall, sofa or column (a bar counter, a DJ
  // booth, a stage)
  fixture: 'fill-muted stroke-muted-foreground',
} as const

export function PlanSceneryLayer({ scenery, box }: { scenery: PlanScenery; box: PlanBox }) {
  if (scenery.length === 0) return null
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full"
      viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
      preserveAspectRatio="none"
      data-testid="rv-plan-scenery"
    >
      {scenery.map((item) =>
        item.kind === 'label' ? (
          <text
            key={JSON.stringify(item)}
            x={item.x + item.width / 2}
            y={item.y + item.height / 2}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={planLabelSize(item)}
            className="fill-muted-foreground font-semibold"
            transform={
              item.vertical
                ? `rotate(-90 ${item.x + item.width / 2} ${item.y + item.height / 2})`
                : undefined
            }
          >
            {item.text}
          </text>
        ) : (
          <rect
            key={JSON.stringify(item)}
            x={item.x}
            y={item.y}
            width={item.width}
            height={item.height}
            className={SURFACE[item.kind]}
            strokeWidth={item.kind === 'wall' ? 0 : 1}
            vectorEffect="non-scaling-stroke"
          />
        ),
      )}
    </svg>
  )
}

export function SceneryLegend({ scenery }: { scenery: PlanScenery }) {
  const t = useTranslations('reservations')
  // Fixtures last: the catch-all comes after the kinds it is not.
  const kinds = ['wall', 'sofa', 'column', 'fixture'] as const
  const shown = kinds.filter((kind) => scenery.some((item) => item.kind === kind))
  if (shown.length === 0) return null
  return (
    <ul
      className="flex flex-wrap gap-x-4 gap-y-2 text-sm text-muted-foreground"
      aria-label={t('p_scenery')}
    >
      {shown.map((kind) => (
        <li key={kind} className="flex items-center gap-1.5">
          <svg aria-hidden className="h-3 w-5" viewBox="0 0 20 12">
            <rect x="1" y="1" width="18" height="10" className={SURFACE[kind]} />
          </svg>
          {t(`p_scenery_${kind}`)}
        </li>
      ))}
    </ul>
  )
}
