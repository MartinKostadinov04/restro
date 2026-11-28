// The venue's General look for the provider's card form (D130, "Stripe's Payment Element"): read
// from the published snapshot's view model on the guest page, never from the database (rule 4). A
// pure function, so a plain unit test shows what reaches the form. Each provider maps the look to
// its own options in `connectors/<kind>/appearance.ts`; this file names none.

import type { ViewModel } from '@restro/shell'

import type { CardFormLook } from '../connectors/card-form-types'

/**
 * The look of the view's General (colours of both screens, the screen policy, the body font, the
 * corners, the density, the text size) and Sheets (the colour of the sheet the form sits on).
 * `fontStack` turns the body font's family into a stack the provider's frame can read (no CSS
 * variables).
 */
export function cardFormLookOf(
  view: Pick<ViewModel, 'theme' | 'design'>,
  fontStack: (family: string) => string,
): CardFormLook {
  const { theme, design } = view
  return {
    colors: theme.colors,
    colorsDark: theme.colorsDark,
    scheme: theme.scheme,
    fontFamily: fontStack(theme.font),
    radius: theme.radius,
    density: design.general.density,
    textSize: design.general.text_size,
    sheet: design.sheets.sheets,
  }
}

/** The font files `next/font` serves, and only those (the folder and the extension of `font-headers.ts`). */
const FONT_FILE_PATH = /^\/_next\/static\/media\/[^/]+\.woff2$/

type FontFiles = NonNullable<CardFormLook['fontFiles']>

/** The first family of a CSS font stack, unquoted (`'__Lora_a1b2c3', '__Lora_Fallback_a1b2c3'`). */
function firstFamily(stack: string): string {
  return (stack.split(',')[0] ?? '').trim().replace(/^['"]|['"]$/g, '')
}

/**
 * The body font's files, as the provider's frame can fetch them (#281). `next/font` does not export
 * the addresses of the files it serves, so they are read from the page's own `@font-face` rules: the
 * variable of the venue's font (`--font-lora`) names the family `next/font` generated, and the rules
 * of that family hold one file per subset (Latin, Cyrillic) with its `unicode-range`. Only files on
 * this page's own origin under the folder `font-headers.ts` opens, and only at https (the file must
 * be hosted on https, Stripe's rule); anything else gives none and the provider's own face draws.
 * Runs in the browser, when the page builds the look; with no document it gives none.
 */
export function fontFilesOf(
  document: Document | undefined,
  family: string,
  variable: string | null,
): FontFiles {
  const view = document?.defaultView
  if (document === undefined || view == null || variable === null) return []
  const generated = firstFamily(
    view.getComputedStyle(document.documentElement).getPropertyValue(variable),
  )
  if (generated === '') return []
  const files: Array<FontFiles[number]> = []
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      continue // a sheet from another origin cannot be read
    }
    for (const rule of Array.from(rules)) {
      if (rule.type !== 5) continue // CSSRule.FONT_FACE_RULE
      const style = (rule as CSSFontFaceRule).style
      if (firstFamily(style.getPropertyValue('font-family')) !== generated) continue
      const written = /url\(\s*["']?([^"')\s]+)["']?\s*\)/.exec(style.getPropertyValue('src'))?.[1]
      if (written === undefined) continue
      let url: URL
      try {
        url = new URL(written, document.baseURI)
      } catch {
        continue
      }
      if (url.protocol !== 'https:' || url.origin !== view.location.origin) continue
      if (!FONT_FILE_PATH.test(url.pathname)) continue
      const weight = style.getPropertyValue('font-weight')
      const range = style.getPropertyValue('unicode-range')
      files.push({
        family,
        src: `url(${url.href})`,
        ...(weight === '' ? {} : { weight }),
        ...(range === '' ? {} : { unicodeRange: range }),
      })
    }
  }
  return files
}
