// Whether a spot's name fits on its tile (#492, R5 of the 11-18 screen review).
//
// A name the tile cuts is worse than none: spot «15» cut to «1…» reads as spot 1. So a tile shows
// the whole name or no name (its shape, surface and state symbol still say what it is, and the
// screen reader and the sheet always have the name). The kind's symbol goes first when only the
// name fits, because the name is what a hostess reads.
//
// Pure arithmetic over the tile's drawn size, so it is unit tested: the widths are the tile's own
// classes in `plan-shape.tsx` (`border-2 px-1`, the `size-3.5` symbol, `gap-1`, `text-xs`), and the
// text is estimated from its characters in Inter, a little wide, so a name is never shown on the
// strength of an estimate that comes up short. Everything set in rem grows with the browser's text
// size (`fontScale`: the root font over 16 px), so at 200 % text a name is measured at 24 px; the
// borders are pixels and do not grow.

/** The tile's two borders (`border-2`), in pixels at any text size. */
const BORDERS_PX = 2 * 2
/** The tile's two paddings (`px-1`, 0.25 rem each), in pixels at the default text size. */
const PADDING_PX = 2 * 4
/** The kind's symbol (`size-3.5`) and the gap after it (`gap-1`), at the default text size. */
const SYMBOL_PX = 14 + 4
/** The name's type size (`text-xs`), at the default text size. */
const NAME_FONT_PX = 12
/** The lowest a tile may be drawn and still hold a line of `text-xs`, at the default text size. */
const NAME_FROM_HEIGHT_PX = 20

/** Joiners and variation selectors: drawn as part of the character before them. */
const ZERO_WIDTH: ReadonlySet<number> = new Set([0x200b, 0x200c, 0x200d, 0xfe0e, 0xfe0f])
/** Emoji and the wide CJK, Hangul and full-width forms: about 1.2 em each. */
const VERY_WIDE =
  /[\p{Extended_Pictographic}\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u
/** Narrow characters: spaces, stops, a capital I, a lower-case i, j, l. */
const NARROW = /[\s.,·:;'’|!iIjl]/u
/** Wide characters: M, W and the wide Cyrillic letters, in both cases. */
const WIDE = /[MWmwМШЩЖЮФЫмшщжюфы]/u

/** How wide one character is drawn, in em, estimated a little wide. */
function emsOf(char: string): number {
  if (ZERO_WIDTH.has(char.codePointAt(0) ?? 0)) return 0
  if (VERY_WIDE.test(char)) return 1.2
  if (NARROW.test(char)) return 0.32
  if (WIDE.test(char)) return 0.95
  if (char !== char.toLowerCase()) return 0.74
  return 0.64
}

/** The width of a name in medium Inter at `fontPx`, estimated a little wide, in pixels. */
export function nameWidthPx(name: string, fontPx = NAME_FONT_PX): number {
  let ems = 0
  for (const char of name) ems += emsOf(char)
  // One pixel of rounding, so a name that only just fits is not cut by the browser.
  return ems * fontPx + 1
}

/** How a tile labels its spot: with the kind's symbol, the name alone, or not at all. */
export type SpotLabelFit = 'symbol' | 'bare' | 'none'

/**
 * How the name of a spot fits a tile drawn `drawn` px: whole with the kind's symbol before it, whole
 * without it, or not at all. `fontScale` is the browser's text size over the default (the root
 * font over 16 px). Before the frame is measured (`null`) the tile shows everything, as it did
 * before zoom existed.
 */
export function spotLabelFit(
  name: string,
  drawn: { readonly width: number; readonly height: number } | null,
  fontScale = 1,
): SpotLabelFit {
  if (drawn === null) return 'symbol'
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1
  if (drawn.height < NAME_FROM_HEIGHT_PX * scale) return 'none'
  const room = drawn.width - BORDERS_PX - PADDING_PX * scale
  const text = nameWidthPx(name, NAME_FONT_PX * scale)
  if (text + SYMBOL_PX * scale <= room) return 'symbol'
  if (text <= room) return 'bare'
  return 'none'
}

/** The browser's text size over the default: the root element's font size over 16 px. */
export function rootFontScale(rootFontSize: string): number {
  const px = Number.parseFloat(rootFontSize)
  return Number.isFinite(px) && px > 0 ? px / 16 : 1
}
