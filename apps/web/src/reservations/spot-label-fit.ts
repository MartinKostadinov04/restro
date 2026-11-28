// Whether a spot's name fits on its tile (#492, R5 of the 11-18 screen round).
//
// A name the tile cuts is worse than none: spot «15» cut to «1…» reads as spot 1. So a tile shows
// the whole name or no name (its shape, surface and state symbol still say what it is, and the
// screen reader and the sheet always have the name). The kind's symbol goes first when only the
// name fits, because the name is what a hostess reads.
//
// Pure arithmetic over the tile's drawn size, so it is unit tested: the widths are the tile's own
// classes in `plan-shape.tsx` (`border-2 px-1`, the `size-3.5` symbol, `gap-1`, `text-xs`), and the
// text is estimated from its characters in Inter, a little wide, so a name is never shown on the
// strength of an estimate that comes up short.

/** The tile's own room around the name, in pixels: two borders of 2 and two paddings of 4. */
const TILE_EDGES_PX = 2 * 2 + 2 * 4
/** The kind's symbol (`size-3.5`) and the gap after it (`gap-1`). */
const SYMBOL_PX = 14 + 4
/** The name's type size (`text-xs`). */
const NAME_FONT_PX = 12
/** The tallest a tile may be drawn and still not hold a line of `text-xs`. */
const NAME_FROM_HEIGHT_PX = 20

/** Narrow characters: spaces, stops, a capital I, a lower-case i, j, l. */
const NARROW = /[\s.,·:;'’|!iIjlі]/u
/** Wide characters: M, W and the wide Cyrillic letters, in both cases. */
const WIDE = /[MWmwМШЩЖЮФЫмшщжюфы]/u

/** The width of a name in `text-xs` medium Inter, estimated a little wide, in pixels. */
export function nameWidthPx(name: string, fontPx = NAME_FONT_PX): number {
  let ems = 0
  for (const char of name) {
    if (NARROW.test(char)) ems += 0.32
    else if (WIDE.test(char)) ems += 0.95
    else if (char !== char.toLowerCase()) ems += 0.74
    else ems += 0.64
  }
  // One pixel of rounding, so a name that only just fits is not cut by the browser.
  return ems * fontPx + 1
}

/** How a tile labels its spot: with the kind's symbol, the name alone, or not at all. */
export type SpotLabelFit = 'symbol' | 'bare' | 'none'

/**
 * How the name of a spot fits a tile drawn `drawn` px: whole with the kind's symbol before it, whole
 * without it, or not at all. Before the frame is measured (`null`) the tile shows everything, as it
 * did before zoom existed.
 */
export function spotLabelFit(
  name: string,
  drawn: { readonly width: number; readonly height: number } | null,
): SpotLabelFit {
  if (drawn === null) return 'symbol'
  if (drawn.height < NAME_FROM_HEIGHT_PX) return 'none'
  const room = drawn.width - TILE_EDGES_PX
  const text = nameWidthPx(name)
  if (text + SYMBOL_PX <= room) return 'symbol'
  if (text <= room) return 'bare'
  return 'none'
}
