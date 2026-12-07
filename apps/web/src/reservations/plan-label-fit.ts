import { PLAN_GRID } from '@restro/core'

import { nameWidthPx } from './spot-label-fit'

/** Fit a room name inside its own box, leaving space around it in both orientations. */
export function planLabelSize(label: {
  readonly width: number
  readonly height: number
  readonly text: string
  readonly vertical: boolean
}): number {
  const inline = label.vertical ? label.height : label.width
  const block = label.vertical ? label.width : label.height
  const ems = Math.max(1, nameWidthPx(label.text, 1) - 1)
  // The cap keeps a large WC or kitchen from dominating the bookable places. Type still grows
  // with the room when zooming, because these are plan units, rather than screen pixels.
  return Math.min(PLAN_GRID * 0.014, block * 0.3, (inline * 0.8) / ems)
}
