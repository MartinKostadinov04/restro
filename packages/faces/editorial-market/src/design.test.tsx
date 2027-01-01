// The renderer against the design contract (D128, D130):
//   - the never-list on every fixture at every value of every option it draws and at every Style
//     (Basic, Editorial, Soft, Classic and Club: a Style added to `PREMADE_STYLES` joins the sweep
//     and the stored renderings here with no edit to this file);
//   - every Style on every fixture against its stored rendering (`__renderings__/<style>/`), so a
//     new option can never change an existing look;
//   - Editorial against today's look (`__renderings__/today/`, written from the face as it stood
//     before it became the renderer): the only differences are the Style file's departures.
//
// A stored rendering is written once and read from then on. When a change means to move a look,
// `vitest -u` rewrites the files and the diff shows what moved; a new option at its first value
// moves nothing.

import { join } from 'node:path'
import type { ViewModel } from '@restro/shell'
import {
  BASIC_DESIGN_VALUES,
  type ContractHost,
  designCases,
  designView,
  type Fixture,
  fingerprint,
  firstDesignAttributes,
  neverListFixtures,
  parseHtml,
  resolvedCss,
  runDesignContract,
  storedRendering,
  stubServices,
  styleCases,
  textOf,
  withAttribute,
  withDesign,
} from '@restro/shell/testing'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { EDITORIAL_CSS } from './css'
import { EditorialMarketFace } from './face'
import { EDITORIAL_MARKET_MANIFEST } from './manifest'
import { SERVICES_CSS } from './services/services-css'
import { richFixture } from './test-views'

/** What the renderer draws (tickets 3 to 6): General, the browsing pages, the five screens and the staged options. */
const DRAWN = {
  general: [
    'screen',
    'body_font',
    'heading_font',
    'heading_weight',
    'corners',
    'depth',
    'density',
    'text_size',
    'buttons',
  ],
  header: ['band', 'arrangement', 'title_size', 'logo_size'],
  navigation: ['marker', 'band'],
  sections: ['header', 'title_size', 'title_case', 'strip_card_size'],
  items: [
    'frame',
    'name_size',
    'name_weight',
    'name_case',
    'price_place',
    'portion_place',
    'description_lines',
    'layout',
    'guest_switch',
  ],
  photos: ['shape', 'fit', 'backdrop', 'frame', 'corners'],
  labels: ['labels', 'allergens'],
  dish: ['kind', 'photo'],
  sheets: ['sheets'],
  call: ['kinds'],
  bill: ['rows', 'lines'],
  order: ['add_control', 'order_bar', 'line_photos'],
  pay: ['tip'],
  receipt: ['venue_block'],
} as const

/** The tokens the options' values set on the root. */
const TOKENS = [
  '--rm-font-heading',
  '--rm-heading-weight',
  '--rm-subheading-weight',
  '--rm-full',
  '--rm-depth',
  '--rm-depth-up',
  '--rm-space',
  '--rm-type',
  '--rm-button',
  '--rm-on-button',
  '--rm-button-mark',
  '--rm-on-button-mark',
  '--rm-ink',
  '--rm-page',
  '--rm-panel',
  '--rm-title-size',
  '--rm-title-narrow',
  '--rm-title-leading',
  '--rm-logo-width',
  '--rm-logo-height',
  '--rm-nav-weight',
  '--rm-section-title',
  '--rm-section-title-narrow',
  '--rm-strip-card',
  '--rm-strip-card-max',
  '--rm-strip-card-wide',
  '--rm-strip-card-narrow',
  '--rm-item-rule',
  '--rm-name-text',
  '--rm-name-list',
  '--rm-name-one',
  '--rm-name-two',
  '--rm-name-two-narrow',
  '--rm-name-strip',
  '--rm-name-weight',
  '--rm-name-case',
  '--rm-name-tracking',
  '--rm-price-photo',
  '--rm-price-strip',
  '--rm-photo-shape',
  '--rm-photo-fit',
  '--rm-photo-backdrop',
  '--rm-photo-pad',
  '--rm-photo-pad-two',
  '--rm-photo-pad-two-narrow',
  '--rm-dish-photo-pad',
  '--rm-photo-box-corners',
  '--rm-photo-corners',
  '--rm-mark-offset',
  '--rm-mark-room',
]

const CSS = `${EDITORIAL_CSS}\n${SERVICES_CSS}`
const ROOT = '.rm'
const here = join(__dirname, '__renderings__')

// Vite's own file reader, as a face's package may not use `fs`: the rendering of today, as text.
declare global {
  interface ImportMeta {
    glob(
      pattern: string,
      options: { eager: true; query: '?raw'; import: 'default' },
    ): Record<string, string>
  }
}
const TODAY = import.meta.glob('./__renderings__/today/*.snap', {
  eager: true,
  query: '?raw',
  import: 'default',
})

const render = (view: ViewModel, host?: ContractHost) =>
  renderToStaticMarkup(
    <EditorialMarketFace view={view} languages={host?.languages} services={stubServices()} />,
  )

/** The browsing page as a Style draws it: the stored renderings hold no service control. */
const renderBrowsing = (view: ViewModel) =>
  renderToStaticMarkup(<EditorialMarketFace view={view} />)

/** The attributes on the root for a design. */
const rootOf = (html: string) => {
  const tag = /<div [^>]*data-face=[^>]*>/.exec(html)?.[0] ?? ''
  return Object.fromEntries(
    [...tag.matchAll(/ ([\w-]+)="([^"]*)"/g)].map((match) => [match[1], match[2]]),
  ) as Record<string, string>
}

const fixtures = [richFixture(), ...neverListFixtures()]
const editorial = styleCases().find((style) => style.id === 'style:editorial')

/** A fixture's rendering in the form it is stored. Only the 300-item menu is kept as a fingerprint. */
function stored(html: string, name: string, first = firstDesignAttributes()): string {
  const text = storedRendering(html, first)
  return name === 'big-menu' ? `${fingerprint(text)}\n` : text
}

describe('the never-list (D130)', () => {
  it('holds on every fixture, at every value of every option drawn and at every Style', async () => {
    const report = await runDesignContract({
      manifest: EDITORIAL_MARKET_MANIFEST,
      render,
      css: CSS,
      drawn: DRAWN,
      rootSelector: ROOT,
      tokens: TOKENS,
      inkValues: ['var(--rm-text)', 'inherit', 'currentColor'],
      fixtures,
    })
    expect(report.failures).toEqual([])
    // Guards against a sweep that checks nothing: the five Styles and every value off Basic's.
    expect(report.cases).toBe(designCases(DRAWN).length)
    expect(report.cases).toBeGreaterThanOrEqual(84)
    expect(styleCases()).toHaveLength(5)
    expect(report.renders).toBe(report.cases * fixtures.length)
  }, 900_000)

  it('inverts an ink button on an ink sheet: page fill, ink writing (D130)', () => {
    expect(EDITORIAL_CSS).toMatch(
      /\.rm\[data-buttons="ink"\] \.rm-overlay-panel:not\(\.is-detail\) \{\s*--rm-button: var\(--rm-bg\);\s*--rm-on-button: var\(--rm-text\);/,
    )
  })
})

describe('the root carries the design (D130)', () => {
  it('has one data attribute per option, and the theme tokens follow the values', () => {
    const view = designView(
      withDesign(richFixture(), BASIC_DESIGN_VALUES),
      EDITORIAL_MARKET_MANIFEST,
    )
    const attrs = rootOf(render(view))
    for (const [attribute, value] of Object.entries(firstDesignAttributes())) {
      expect(attrs[attribute], attribute).toBe(value)
    }
    expect(attrs['data-style']).toBeUndefined()
    expect(attrs['data-colours']).toBeUndefined()
    expect(attrs.style).toContain('Inter')
  })
})

describe('a new option never changes an existing look (D130)', () => {
  for (const style of styleCases()) {
    const name = style.id.replace('style:', '')
    for (const fixture of fixtures) {
      it(`${name} on ${fixture.name} equals its stored rendering`, async () => {
        const view = designView(withDesign(fixture, style.values), EDITORIAL_MARKET_MANIFEST)
        await expect(stored(renderBrowsing(view), fixture.name)).toMatchFileSnapshot(
          join(here, name, `${fixture.name}.html.snap`),
        )
      })
    }
    it(`${name}'s stylesheet, as it draws it, equals its stored rendering`, async () => {
      const view = designView(withDesign(richFixture(), style.values), EDITORIAL_MARKET_MANIFEST)
      const css = resolvedCss(CSS, ROOT, rootOf(render(view)), TOKENS)
      await expect(css).toMatchFileSnapshot(join(here, `${name}.css.snap`))
    })
  }

  /** Basic and the throwaway option, as a test would add it to the contract. */
  const withThrowaway = (value: string) => ({
    ...BASIC_DESIGN_VALUES,
    general: { ...BASIC_DESIGN_VALUES.general, throwaway: value },
  })
  const THROWAWAY_CSS = `${CSS}\n.rm[data-throwaway="second"] { --rm-type: 2; }\n`
  const first = firstDesignAttributes({ ...BASIC_DESIGN_VALUES.general, throwaway: 'first' })
  const basic = designView(
    withDesign(richFixture(), BASIC_DESIGN_VALUES),
    EDITORIAL_MARKET_MANIFEST,
  )
  const added = (value: string) => ({
    ...basic,
    design: withThrowaway(value) as ViewModel['design'],
  })

  it('leaves the stored renderings equal when an option comes with its first value', () => {
    const html = renderBrowsing(added('first'))
    expect(rootOf(html)['data-throwaway']).toBe('first')
    expect(stored(html, 'x', first)).toBe(stored(renderBrowsing(basic), 'x'))
    expect(resolvedCss(THROWAWAY_CSS, ROOT, rootOf(html), TOKENS)).toBe(
      resolvedCss(CSS, ROOT, rootOf(renderBrowsing(basic)), TOKENS),
    )
  })

  it('does show when the option leaves its first value: the comparison can see', () => {
    const html = renderBrowsing(added('second'))
    expect(stored(html, 'x', first)).not.toBe(stored(renderBrowsing(basic), 'x'))
    expect(resolvedCss(THROWAWAY_CSS, ROOT, rootOf(html), TOKENS)).not.toBe(
      resolvedCss(CSS, ROOT, rootOf(renderBrowsing(basic)), TOKENS),
    )
  })
})

describe('a tag shows only its name in the language the guest reads (D220)', () => {
  // Three tags: one named in both languages, one in English only, one in neither.
  const tagged = neverListFixtures().find((candidate) => candidate.name === 'tags-dietary')
  if (tagged === undefined) throw new Error('no fixture with tags')
  const shown = { bg_BG: ['Фирмено'], en_US: ['Signature', 'Spicy'] } as const

  for (const style of styleCases()) {
    for (const locale of ['bg_BG', 'en_US'] as const) {
      it(`${style.id.replace('style:', '')} in ${locale}`, () => {
        const fixture = { ...tagged, context: { ...tagged.context, locale } }
        const view = designView(withDesign(fixture, style.values), EDITORIAL_MARKET_MANIFEST)
        const html = renderBrowsing(view)
        // One slot, on the first dish: the second has only the tag with no name in either language.
        const slots = withAttribute(parseHtml(html), 'data-slot', 'item.tags')
        expect(slots.map((slot) => textOf(slot))).toEqual([shown[locale].join('')])
        expect(view.filters.tags.map((tag) => tag.label.text)).toEqual(shown[locale])
        expect(html).not.toContain('Hausgemacht')
      })
    }
  }
})

/** True when an item outside the strips has a photo, the rule the shell sets `guestSwitch` by. */
const hasPhoto = (sections: ViewModel['sections']): boolean =>
  sections.some(
    (section) =>
      (section.hints.layout !== 'horizontal' &&
        section.items.some((item) => item.image !== null)) ||
      hasPhoto(section.sections),
  )

/**
 * #1038 and #1154: a menu with no photo outside its strips draws no layout switch (today it drew
 * one that changed nothing), so today's file for such a menu is expected without its one switch
 * block. The block must be there, once, so this can never silently do nothing. Any other menu is
 * compared as it is.
 */
function withoutLayoutSwitch(html: string): string {
  const start = '<div class="rm-layout"'
  const count = html.split(start).length - 1
  if (count !== 1) throw new Error(`expected one layout switch block, found ${count}`)
  const from = html.indexOf(start)
  const close = '\n</div>\n'
  const end = html.indexOf(close, from) + close.length
  return html.slice(0, from) + html.slice(end)
}

/**
 * D220: a tag with no name in the page's language is not drawn (today it was, in another language),
 * so today's file for the fixture that has one is expected without it. It must be there, once.
 */
function withoutUntranslatedTag(html: string): string {
  const tag = '<span lang="en-US">Spicy</span>\n'
  const count = html.split(tag).length - 1
  if (count !== 1) throw new Error(`expected one untranslated tag, found ${count}`)
  return html.replace(tag, '')
}

describe("Editorial against today's look (D128)", () => {
  const today = (name: string) => TODAY[`./__renderings__/today/${name}`] ?? ''

  /** Today's file of the test menu is with every dish on sale: today a sold-out one was drawn greyed. */
  const everyItemOnSale = (fixture: Fixture): Fixture =>
    fixture.name !== 'editorial-market-rich'
      ? fixture
      : {
          ...fixture,
          snapshot: {
            ...fixture.snapshot,
            items: Object.fromEntries(
              Object.entries(fixture.snapshot.items).map(([id, item]) => [
                id,
                { ...item, availability: { ...item.availability, state: 'available' as const } },
              ]),
            ),
          },
        }
  /**
   * `horizontal-sections` got a photo in an ordinary section after today's file was written
   * (#1154): today's file is compared with the menu without it. It must be there to take out.
   */
  const withoutAddedPhoto = (fixture: Fixture): Fixture => {
    if (fixture.name !== 'horizontal-sections') return fixture
    const { sections, menu, items } = fixture.snapshot
    const first = menu.sections[0]
    const id = first === undefined ? undefined : sections[first]?.items[0]
    const item = id === undefined ? undefined : items[id]
    if (id === undefined || item === undefined || item.image === null) {
      throw new Error('expected the photo added to the first section')
    }
    return {
      ...fixture,
      snapshot: { ...fixture.snapshot, items: { ...items, [id]: { ...item, image: null } } },
    }
  }
  const values = editorial?.values ?? BASIC_DESIGN_VALUES

  /** Today had neither the design's attributes on its root nor the parts' markers. */
  const designAttributeNames = Object.keys(firstDesignAttributes())
  const asToday = (html: string) =>
    storedRendering(html, {})
      .replace(/ data-design-part="[^"]*"/g, '')
      // The arrow's own span after a name (S11): today the arrow was the button's ::after.
      .replace(
        /<span class="rm-item-arrow" aria-hidden="true">\n<\/span>\n<\/button>/g,
        '</button>',
      )
      .replace(/<div [^>]*data-face=[^>]*>/, (root) =>
        designAttributeNames.reduce(
          (text, attribute) => text.replace(new RegExp(` ${attribute}="[^"]*"`), ''),
          root,
        ),
      )

  for (const fixture of fixtures.filter((candidate) => candidate.name !== 'big-menu')) {
    it(`draws ${fixture.name} with today's markup`, () => {
      const view = designView(
        withDesign(withoutAddedPhoto(everyItemOnSale(fixture)), values),
        EDITORIAL_MARKET_MANIFEST,
      )
      const file = today(`${fixture.name}.html.snap`)
      const switched = hasPhoto(view.sections) ? file : withoutLayoutSwitch(file)
      const expected = fixture.name === 'tags-dietary' ? withoutUntranslatedTag(switched) : switched
      expect(asToday(renderBrowsing(view))).toBe(expected)
    })
  }

  it('compares a menu with a photo against its unmodified today file, switch included', () => {
    const view = designView(
      withDesign(everyItemOnSale(richFixture()), values),
      EDITORIAL_MARKET_MANIFEST,
    )
    expect(hasPhoto(view.sections)).toBe(true)
    expect(today('editorial-market-rich.html.snap')).toContain('<div class="rm-layout"')
    expect(asToday(renderBrowsing(view))).toBe(today('editorial-market-rich.html.snap'))
  })

  it('removes the switch block only when there is exactly one', () => {
    const block = [
      '<div class="rm-layout" role="radiogroup">',
      '<button>',
      '</button>',
      '</div>',
      '',
    ].join('\n')
    expect(withoutLayoutSwitch(['<h2>', block + '</section>'].join('\n'))).toBe(
      ['<h2>', '</section>'].join('\n'),
    )
    expect(() => withoutLayoutSwitch('<h2>\n</section>')).toThrow()
    expect(() => withoutLayoutSwitch(block + block)).toThrow()
  })

  it('accepts only the one .rm-sections line pair, not a third line', () => {
    const was = '.rm-sections { background: color-mix(in srgb, var(--rm-bg) 96%, transparent) }'
    const now = '.rm-sections { background: var(--rm-bg) }'
    expect(unlisted([now], true)).toEqual([])
    expect(unlisted([was], false)).toEqual([])
    expect(unlisted(['.rm-sections { background: var(--rm-bg2) }'], true)).toHaveLength(1)
    expect(unlisted(['.rm-sections { background: var(--rm-bg) !important }'], true)).toHaveLength(1)
    expect(unlisted([was], true)).toHaveLength(1)
    expect(unlisted([now], false)).toHaveLength(1)
  })

  it('differs from today’s stylesheet only by the departures its Style file lists', () => {
    const view = designView(withDesign(richFixture(), values), EDITORIAL_MARKET_MANIFEST)
    const attrs = rootOf(render(view))
    const lines = (css: string) =>
      resolvedCss(css, ROOT, attrs, TOKENS, { '--rm-radius': '8px' }).trimEnd().split('\n')
    const now = lines(CSS)
    const then = lines(today('today.css.snap'))
    const added = now.filter((line) => !then.includes(line))
    const removed = then.filter((line) => !now.includes(line))
    expect({ added: unlisted(added, true), removed: unlisted(removed, false) }).toEqual({
      added: [],
      removed: [],
    })
    // #1038: the strip's background line is swapped, never doubled or kept beside the old one.
    const strip = (css: readonly string[]) =>
      css.filter((line) => line.startsWith('.rm-sections { background:'))
    expect(strip(now)).toEqual(['.rm-sections { background: var(--rm-bg) }'])
    expect(strip(then)).toEqual([
      '.rm-sections { background: color-mix(in srgb, var(--rm-bg) 96%, transparent) }',
    ])
  })
})

describe('every value of every option, as stored (D130)', () => {
  const rendering = designCases(DRAWN).map((one) => {
    const view = designView(withDesign(richFixture(), one.values), EDITORIAL_MARKET_MANIFEST)
    const html = render(view)
    const css = resolvedCss(CSS, ROOT, rootOf(html), TOKENS)
    return `${one.id} ${fingerprint(stored(renderBrowsing(view), 'x'))} ${fingerprint(css)}`
  })

  it('moves only with a change that means to move a look', async () => {
    await expect(`${rendering.join('\n')}\n`).toMatchFileSnapshot(join(here, 'options.snap'))
  })

  it('gives every value a look of its own: the markup or the stylesheet moves', () => {
    const basic = rendering.find((line) => line.startsWith('style:basic')) ?? ''
    const look = (line: string) => line.slice(line.indexOf(' '))
    const same = rendering.filter(
      (line) => !line.startsWith('style:') && look(line) === look(basic),
    )
    // Each value draws differently from Basic, in the markup or the stylesheet (`body_font` and
    // `screen` through the root's own attributes). A value left out of the stylesheet shows here.
    expect(same.map((line) => line.split(' ')[0])).toEqual([])
  })
})

/** The lines of a stylesheet diff that no departure of Editorial's Style file explains. */
function unlisted(lines: readonly string[], added: boolean): readonly string[] {
  return lines.filter((line) => !DEPARTURES.some((departure) => departure(line, added)))
}

const property = (line: string) => /\{ ([\w-]+):/.exec(line)?.[1] ?? ''

/** The arrow's lines of today that go, and the ones that replace them (S11). */
const ARROW_REMOVED: readonly string[] = [
  '.rm-item-open::after { content: "→" }',
  '.rm-item-open::after { content: "→" / "" }',
  '.rm-item-open::after { margin-left: 8px }',
  '.rm-item-open::after { color: var(--rm-muted) }',
  '.rm-item-open::after { font-weight: 500 }',
  '.rm-item:hover .rm-item-open::after { color: var(--rm-text) }',
  '.rm-item-open::after { display: inline-block }',
  '.rm-item-open::after { transition: transform 0.2s }',
  '.rm-item:hover .rm-item-open::after { transform: translateX(4px) }',
  '@media (prefers-reduced-motion: reduce) .rm-photo img, .rm-item-open::after { transition: none !important }',
  '@media (prefers-reduced-motion: reduce) .rm-photo img, .rm-item-open::after { transform: none !important }',
  '.rm[data-layout="two"] .rm-section:not(.is-feature) .rm-item-open::after { display: none }',
]
const ARROW_ADDED: readonly string[] = [
  '.rm-item-open { padding-right: calc(12px + 1em) }',
  '.rm-item-arrow { position: relative }',
  '.rm-item-arrow::after { content: "→" }',
  '.rm-item-arrow::after { content: "→" / "" }',
  '.rm-item-arrow::after { position: absolute }',
  '.rm-item-arrow::after { top: 0 }',
  '.rm-item-arrow::after { left: 8px }',
  '.rm-item-arrow::after { line-height: normal }',
  '.rm-item-arrow::after { color: var(--rm-muted) }',
  '.rm-item-arrow::after { font-weight: 500 }',
  '.rm-item-arrow::after { transition: transform 0.2s }',
  '@media (hover: hover) and (pointer: fine) .rm-item:hover .rm-item-arrow::after { transform: translateX(4px) }',
  '@media (hover: hover) and (pointer: fine) .rm-item:hover .rm-item-arrow::after { color: var(--rm-text) }',
  '@media (prefers-reduced-motion: reduce) .rm-photo img, .rm-item-arrow::after { transition: none !important }',
  '@media (prefers-reduced-motion: reduce) .rm-photo img, .rm-item-arrow::after { transform: none !important }',
  '.rm[data-layout="two"] .rm-section:not(.is-feature) .rm-item-arrow::after { display: none }',
  '.rm[data-layout="two"] .rm-section:not(.is-feature) .rm-item-open { padding-right: 0 }',
]

/** Two columns hold an item without a photo in one column, wrapping inside it (S7). */
const TEXT_CARD = '.rm[data-layout="two"] .rm-section:not(.is-feature) .rm-item.is-text'
const TEXT_CARD_REMOVED: readonly string[] = [`${TEXT_CARD} { grid-column: 1 / -1 }`]
const TEXT_CARD_ADDED: readonly string[] = [
  `${TEXT_CARD} { min-width: 0 }`,
  `${TEXT_CARD} { overflow-wrap: break-word }`,
]

/**
 * A name keeps its words whole (S7): each item is a size container, and a name's own size steps down
 * when its line is too narrow for the longest word of a real menu, never under 12 px; a break only at
 * the line's end, with no hyphen. Editorial draws Inter as its heading font (`same`).
 */
const NAME = ':is(h3, h4)'
const TWO = '.rm[data-layout="two"] .rm-section:not(.is-feature)'
const NARROW = '@media (max-width: 359px) '
const NAME_FIT_REMOVED: readonly string[] = [
  `.rm-item ${NAME} { font-size: 19px }`,
  `.rm-section.is-feature .rm-item ${NAME} { font-size: 22px }`,
  `.rm-section:not(.is-feature) .rm-item.has-photo ${NAME} { font-size: 24px }`,
  `${TWO} .rm-item.has-photo ${NAME} { font-size: 14px }`,
  `${TWO} .rm-item.has-photo ${NAME} { overflow-wrap: anywhere }`,
  `${TWO} .rm-item.has-photo ${NAME} { hyphens: auto }`,
  `${NARROW}${TWO} .rm-item.has-photo ${NAME} { font-size: 12.5px }`,
]
const NAME_FIT_ADDED: readonly string[] = [
  '.rm { --rm-name-fit: 11.8 }',
  '.rm[data-heading-font="same"][data-body-font="inter"] { --rm-name-fit: 7.9 }',
  '.rm[data-items-name-case="capitals"][data-heading-font="same"][data-body-font="inter"] { --rm-name-fit: 9.4 }',
  '.rm-item-copy > [data-slot="item.name"] { min-width: 0 }',
  '.rm-item { container-type: inline-size }',
  '.rm-item { --rm-name-inset: 0px }',
  `.rm-item ${NAME} { --rm-name-size: 19.5px }`,
  `.rm-item ${NAME} { --rm-name-fits: calc((100cqi - var(--rm-name-inset) - 12px) / (var(--rm-name-fit) + 1)) }`,
  `.rm-item ${NAME} { font-size: clamp(12px, var(--rm-name-fits), var(--rm-name-size)) }`,
  `.rm-item ${NAME} { overflow-wrap: break-word }`,
  `.rm-section.is-feature .rm-item ${NAME} { --rm-name-size: 23px }`,
  `.rm-section:not(.is-feature) .rm-item.has-photo ${NAME} { --rm-name-size: 25px }`,
  `${TWO} .rm-item ${NAME} { --rm-name-fits: calc((100cqi - var(--rm-name-inset)) / var(--rm-name-fit)) }`,
  `${TWO} .rm-item-copy > [data-slot="item.name"] { flex-basis: 100% }`,
  `${TWO} .rm-item.has-photo ${NAME} { --rm-name-size: 14px }`,
  `${NARROW}${TWO} .rm-item.has-photo ${NAME} { --rm-name-size: 12.5px }`,
]

/** The lines the widened steps move (Martin 11-24), as today's line and Editorial's now. */
const WIDENED: readonly (readonly [string, string])[] = [
  ['.rm-header { padding: 18px 20px 24px }', '.rm-header { padding: 20.7px 20px 27.6px }'],
  ['.rm-titleblock { padding-top: 26px }', '.rm-titleblock { padding-top: 29.9px }'],
  ['.rm-section { padding: 58px 20px 0 }', '.rm-section { padding: 66.7px 20px 0 }'],
  ['.rm-section-head { margin-bottom: 22px }', '.rm-section-head { margin-bottom: 25.3px }'],
  ['.rm-item { gap: 18px }', '.rm-item { gap: 20.7px }'],
  ['.rm-item { padding: 25px 0 }', '.rm-item { padding: 28.75px 0 }'],
  ['.rm-titleblock h1 { font-weight: 880 }', '.rm-titleblock h1 { font-weight: 900 }'],
  [
    '.rm-section h2, .rm-section h3, .rm-section h4 { font-weight: 880 }',
    '.rm-section h2, .rm-section h3, .rm-section h4 { font-weight: 900 }',
  ],
  ['.rm-item :is(h3, h4) { font-weight: 850 }', '.rm-item :is(h3, h4) { font-weight: 900 }'],
  ['.rm-overlay-head { font-weight: 850 }', '.rm-overlay-head { font-weight: 900 }'],
  ['.rm-detail-title h2 { font-weight: 880 }', '.rm-detail-title h2 { font-weight: 900 }'],
  ['.rm .ro-h { font-weight: 850 }', '.rm .ro-h { font-weight: 900 }'],
  ['.rm .ro-page > h2 { font-weight: 880 }', '.rm .ro-page > h2 { font-weight: 900 }'],
]

/** Each departure of `packages/shell/src/design/styles/editorial.ts`, as the lines it may touch. */
const DEPARTURES: readonly ((line: string, added: boolean) => boolean)[] = [
  // #1038: the one-line header on a phone (Club's, not Editorial's): the title's room under the
  // tools and the narrowest screens' smaller logo. These two new lines only.
  (line, added) =>
    added &&
    /^@media \(max-width: (640|350)px\) \.rm\[data-header-arrangement="compact"\] \.rm-(titleblock \{ padding-top|logo \{ max-width)/.test(
      line,
    ),
  // #1038 S13: the section strip is solid page colour, so cards no longer show through it.
  (line, added) =>
    line ===
    (added
      ? '.rm-sections { background: var(--rm-bg) }'
      : '.rm-sections { background: color-mix(in srgb, var(--rm-bg) 96%, transparent) }'),
  // Amounts on the service screens take tabular numerals (T88): one new rule, service lines only.
  (line, added) =>
    added &&
    line ===
      '.rm .ro-sum > b, .rm .ro-line-head > b, .rm .ro-sent-order li > b { font-variant-numeric: tabular-nums }',
  // Martin 11-24, widened steps: Heavy is 900 (it stood too close to Bold at 850 and 880), and
  // Spacious is 1.15 of the spacing step, not 1. These exact lines, each old value for its new one.
  (line, added) => WIDENED.some(([was, now]) => line === (added ? now : was)),
  // A dish page with no photo starts under the back button (P14, #420): its own new rule.
  (line, added) =>
    added && line.startsWith('.rm-overlay-panel.is-detail .rm-detail-copy:first-child {'),
  // One layout for a line of the Order, with no band (lane 3 S9): its own new rules, and the old
  // price-and-stepper column's rule, which nothing draws any more. Service lines: no browsing look
  // moves.
  (line, added) => added && /\.ro-orderline|\.ro-line-head|\.ro-line-foot/.test(line),
  (line, added) => !added && line.startsWith('.rm .ro-line-side {'),
  // A sent order on the bill is `.ro-sent-order` (#537, the glossary's word): the same rules under the
  // new selector, so each line of the old one goes and its twin comes.
  (line, added) => (added ? /\.ro-sent-order\b/ : /\.ro-round\b/).test(line),
  // The confirmation's note states its size in pixels: 0.9 of the page's 16 px (no departure in look).
  (line) => /\.ro-confirm-note/.test(line) && property(line) === 'font-size',
  // The Privacy link of the location consent is drawn as a link in the sheet's writing (#173, D121).
  (line, added) => added && line.startsWith('.rm [data-slot="location.consent"] a {'),
  // The pay screen's notice links are 44 px wide as well as tall (#812): their own new rule.
  (line, added) => added && line.startsWith('.rm [data-slot="pay.legal"] > a {'),
  // The confirmation's note reads at 4.5:1 on any sheet: its own rule adds an opacity and a colour,
  // and nothing of the earlier rules goes (#173).
  (line, added) =>
    added &&
    line.startsWith('.rm .ro-confirm .ro-confirm-note {') &&
    /^(?:opacity|color)$/.test(property(line)),
  // The headings state the font they used to inherit: `same` draws the same (no departure in look).
  (line, added) => added && line.endsWith('{ font-family: var(--rm-font) }'),
  // The 9–11 px marks, chips, allergen numbers and table label rise to the 12 px floor.
  (line, added) =>
    added
      ? line.endsWith('{ font-size: 12px }')
      : /\{ font-size: (?:9|10|11|11\.5)px \}$/.test(line),
  // The note, email and promo inputs rise from 15 px to the 16 px floor.
  (line) => /\.ro-note textarea/.test(line) && property(line) === 'font-size',
  // Strip crops and the dish photo are 4:3.
  (line) => /\.rm-photo img|\.rm-detail-photo img/.test(line) && property(line) === 'aspect-ratio',
  // A card shows three description lines beside a photo too.
  (line, added) =>
    !added &&
    line.includes('.rm-item.has-photo .rm-description p') &&
    property(line) === '-webkit-line-clamp',
  // The fixed small shadows of sheets, strip cards and the "+" become the `low` depth step.
  (line) =>
    property(line) === 'box-shadow' &&
    /color-mix\(in srgb, var\(--rm-text\) \d+%, transparent\)/.test(line) &&
    !line.includes('inset'),
  // Buttons is `ink` and Send and Pay follow it; on an ink sheet they invert.
  (line) =>
    /\.ro-primary|\.ro-count|\.ro-plus-count/.test(line) &&
    /^(?:background|color)$/.test(property(line)),
  (line, added) =>
    added && line.includes('.rm[data-buttons="ink"] .rm-overlay-panel:not(.is-detail)'),
  // The receipt's dashed rules are ruled rows.
  (line) => line.includes('.ro-receipt') && property(line) === 'border-bottom',
  // Two-column cards draw the choices summary and the extra fields.
  (line, added) =>
    !added && /\.rm-modifiers|\.rm-extra/.test(line) && line.endsWith('{ display: none }'),
  // A dish with no photo starts under the Back button (#174).
  (line, added) => added && line === '.rm-detail-copy:first-child { padding-top: 72px }',
  // A label, a badge and a filter chip with no spaces wrap inside their box (#174).
  (line, added) =>
    added &&
    line.startsWith('.rm-labels span, .rm-badge, .rm-filter-group button {') &&
    /^(?:max-width|overflow-wrap)$/.test(property(line)),
  // A sold-out item is not drawn (D131): the greyed card's rules are gone.
  (line, added) => !added && /data-state="(?:sold_out|unavailable)"/.test(line),
  // The payment number is 48 px at the sheet's full writing colour (#293, DA-11).
  (line, added) => added && line.includes('.ro-pay-number'),
  // The slim line at the top of the menu for a payment that has not settled (#293, DA-24).
  (line, added) => added && line.startsWith('.rm .ro-payline {'),
  // The weak-connection line at the top of the menu (#295, DA-23), and the box over the bar for a
  // notice that carries its own controls (#295, DA-22). Service lines: no browsing look moves.
  (line, added) => added && line.startsWith('.rm .ro-topline {'),
  (line, added) => added && line.startsWith('.rm .ro-barbox'),
  // The scrim behind a sheet and a dish darkens the menu on both screens (R3, 11-18 review).
  (line) =>
    /^\.rm-overlay(?::has\(\.is-detail\))? \{ background: color-mix\(in srgb, var\(--rm-(?:text|d-background)\) (?:72|40)%, transparent\) \}$/.test(
      line,
    ),
  // A ticked line of the pay sheet draws a checkmark (the acceptance walk's cosmetic finding): its own
  // rules, on the ticked checkbox of a line.
  (line, added) => added && line.startsWith('.rm .ro-lines label input[type="checkbox"]:checked'),
  // The arrow after a name is drawn by its own span after the last letter, in room the name keeps
  // free, and nudges only under a real hover (S11, 11-18 review): exactly these lines.
  (line, added) => (added ? ARROW_ADDED : ARROW_REMOVED).includes(line),
  // With ordering off the dish page has no bar at its foot repeating the name and price of its title
  // (#448): the bar's rules go, and a page with no order bar ends at the base's own 52 px.
  (line, added) => !added && /^\.rm-detail-bar(?: span| strong)? \{/.test(line),
  (line, added) => added && line === '.rm-detail-copy:not(.has-order-bar) { padding-bottom: 52px }',
  // Two columns hold the items without a photo too, one column each (S7, 11-18 review): exactly
  // these lines.
  (line, added) => (added ? TEXT_CARD_ADDED : TEXT_CARD_REMOVED).includes(line),
  // A name keeps its words whole, its size stepping down on a narrow line (S7, 11-18 review):
  // exactly these lines.
  (line, added) => (added ? NAME_FIT_ADDED : NAME_FIT_REMOVED).includes(line),
]
