// The venue's General look for the provider's card form (#258, D130): read from the view model the
// page builds from the published snapshot, so it holds the venue's own colours, font, corners,
// density, text size and sheet colour, and needs no database (rule 4).

import { buildViewModel, type ViewModel } from '@restro/shell'
import { fixture } from '@restro/shell/testing'
import { describe, expect, it } from 'vitest'

import { fontVariableOfFamily, plainFontStack } from '../fonts'
import { cardFormLookOf, fontFilesOf } from './card-form-look'

const f = fixture('no-images')
const view = buildViewModel(f.snapshot, f.overlay, f.context)

describe('the look the card form is given', () => {
  it("is the view's colours of both screens, the screen policy, the corners and the design's values", () => {
    const look = cardFormLookOf(view, (family) => `stack of ${family}`)
    expect(look.colors).toBe(view.theme.colors)
    expect(look.colorsDark).toBe(view.theme.colorsDark)
    expect(look.scheme).toBe(view.theme.scheme)
    expect(look.radius).toBe(view.theme.radius)
    expect(look.fontFamily).toBe(`stack of ${view.theme.font}`)
    expect(look.density).toBe(view.design.general.density)
    expect(look.textSize).toBe(view.design.general.text_size)
    expect(look.sheet).toBe(view.design.sheets.sheets)
  })

  it('follows the venue’s choices, not a default', () => {
    const chosen: ViewModel = {
      ...view,
      theme: { ...view.theme, scheme: 'dark', radius: 22 },
      design: {
        ...view.design,
        general: { ...view.design.general, density: 'spacious', text_size: 'large' },
        sheets: { sheets: 'ink' },
      },
    }
    expect(cardFormLookOf(chosen, plainFontStack)).toMatchObject({
      scheme: 'dark',
      radius: 22,
      density: 'spacious',
      textSize: 'large',
      sheet: 'ink',
    })
  })

  it('carries a font stack the provider’s frame can read: no CSS variable', () => {
    const look = cardFormLookOf(view, plainFontStack)
    expect(look.fontFamily).not.toContain('var(')
    expect(look.fontFamily).toContain(`"${view.theme.font}"`)
  })
})

describe('the body font’s files for the card form (#281)', () => {
  // jsdom drops `src` and `unicode-range` from @font-face rules, so the page is a small stand-in
  // with the parts `fontFilesOf` reads: the root's variable, the style sheets and the address.
  const face = (family: string, file: string, range: string) => {
    const declared: Record<string, string> = {
      'font-family': `"${family}"`,
      'font-weight': '400 700',
      src: `url("${file}") format("woff2")`,
      'unicode-range': range,
    }
    return { type: 5, style: { getPropertyValue: (name: string) => declared[name] ?? '' } }
  }
  const pageWith = (rules: unknown[], variable = "'__Lora_a1b2', '__Lora_Fallback_a1b2'") =>
    ({
      baseURI: 'https://restro.example/m/venue',
      styleSheets: [{ cssRules: rules }],
      documentElement: {},
      defaultView: {
        location: { origin: 'https://restro.example' },
        getComputedStyle: () => ({ getPropertyValue: () => variable }),
      },
    }) as unknown as Document

  it('reads them from the page’s @font-face rules, under the family the variable names', () => {
    const doc = pageWith([
      face('__Lora_a1b2', '/_next/static/media/cyr.woff2', 'U+0400-045F'),
      face('__Lora_a1b2', '/_next/static/media/lat.woff2', 'U+0000-00FF'),
      face('__Inter_zzzz', '/_next/static/media/other.woff2', 'U+0000-00FF'),
    ])
    expect(fontFilesOf(doc, 'Lora', '--font-lora')).toEqual([
      {
        family: 'Lora',
        src: 'url(https://restro.example/_next/static/media/cyr.woff2)',
        weight: '400 700',
        unicodeRange: 'U+0400-045F',
      },
      {
        family: 'Lora',
        src: 'url(https://restro.example/_next/static/media/lat.woff2)',
        weight: '400 700',
        unicodeRange: 'U+0000-00FF',
      },
    ])
  })

  it('gives none when the file is elsewhere, not a woff2 under next/font’s folder, or the page is on http', () => {
    const rules = [
      face('__Lora_a1b2', 'https://cdn.example/_next/static/media/x.woff2', 'U+0000-00FF'),
      face('__Lora_a1b2', '/_next/static/media/pic.png', 'U+0000-00FF'),
      face('__Lora_a1b2', '/elsewhere/x.woff2', 'U+0000-00FF'),
    ]
    expect(fontFilesOf(pageWith(rules), 'Lora', '--font-lora')).toEqual([])
    const http = pageWith([
      face('__Lora_a1b2', 'http://h.example/_next/static/media/x.woff2', 'U+0'),
    ])
    expect(fontFilesOf(http, 'Lora', '--font-lora')).toEqual([])
  })

  it('gives none with no document, no variable or no family set', () => {
    expect(fontFilesOf(undefined, 'Lora', '--font-lora')).toEqual([])
    expect(fontFilesOf(pageWith([]), 'Lora', null)).toEqual([])
    expect(fontFilesOf(pageWith([], ''), 'Lora', '--font-lora')).toEqual([])
  })

  it('names the variable of one of the six fonts, none for another', () => {
    expect(fontVariableOfFamily('Lora')).toBe('--font-lora')
    expect(fontVariableOfFamily('Comic Sans')).toBeNull()
  })
})
