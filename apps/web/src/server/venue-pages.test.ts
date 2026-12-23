// Every page of a venue asks the guard (#460, plan K1): `venue-page-guard.test.ts` holds what the
// guard answers each visitor at each screen; this checks that each screen's page calls it with its
// own screen, and that no page under a venue is left out.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { VENUE_SCREEN_PATHS, VENUE_SCREENS } from '@restro/core'
import { describe, expect, it } from 'vitest'

const APP = fileURLToPath(new URL('../../app/', import.meta.url))
const VENUE = 'venues/[venueId]'

/** Every page under a venue's address, by its path below `/venues/<id>` ('' for the venue's own). */
function venuePages(): Map<string, string> {
  const pages = new Map<string, string>()
  for (const file of readdirSync(APP, { recursive: true, encoding: 'utf8' })) {
    const path = file.replaceAll('\\', '/')
    const at = path.indexOf(`${VENUE}/`)
    if (at === -1 || !path.endsWith('/page.tsx')) continue
    const below = path.slice(at + VENUE.length + 1, -'page.tsx'.length).replace(/\/$/, '')
    pages.set(below, readFileSync(join(APP, file), 'utf8'))
  }
  return pages
}

/** Pages under a venue that are no screen, and what answers for each instead of its screen's guard. */
const NOT_SCREENS: Readonly<Record<string, RegExp>> = {
  // The venue's own address sends on to a screen, through that screen's guard.
  '': /venuePageGuard\(\(await params\)\.venueId, target\.screen\)/,
  // A frame of the Design page reads no data; what it draws comes from the page around it.
  'design/frame': /reads no data/,
  // What somebody with nothing to open is told (#1265, #1305): a guard of its own, the first thing asked.
  'songs/off': /await nothingToOpenGuard\(\(await params\)\.venueId\)/,
}

describe('every venue page calls the guard with its screen (#460)', () => {
  const pages = venuePages()

  it.each(VENUE_SCREENS)('%s', (screen) => {
    const source = pages.get(VENUE_SCREEN_PATHS[screen])
    expect(source, `no page at /venues/<id>/${VENUE_SCREEN_PATHS[screen]}`).toBeDefined()
    expect(source).toMatch(
      new RegExp(`venuePageGuard\\(\\s*\\(await params\\)\\.venueId,\\s*'${screen}',?\\s*\\)`),
    )
  })

  it('has no page under a venue that is neither a screen nor named here', () => {
    const screens = new Set<string>(Object.values(VENUE_SCREEN_PATHS))
    const others = [...pages.keys()].filter((below) => !screens.has(below))
    expect(others.sort()).toEqual(Object.keys(NOT_SCREENS).sort())
    for (const below of others) expect(pages.get(below)).toMatch(NOT_SCREENS[below] as RegExp)
  })
})

describe('every page of the organisation’s Settings calls its guard (D157)', () => {
  const SETTINGS = join(APP, '(admin)', 'settings')
  const pages = readdirSync(SETTINGS, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file === 'page.tsx' || file.endsWith('/page.tsx'))

  it('finds the Settings pages', () => {
    expect(pages.sort()).toEqual([
      'deleted-venues/page.tsx',
      'general/page.tsx',
      'integrations/page.tsx',
      'page.tsx',
    ])
  })

  it.each(pages)('%s', (page) => {
    const source = readFileSync(join(SETTINGS, page), 'utf8')
    expect(source).toMatch(/await organizationSettingsGuard\(\)/)
    // The guard reads the session itself; a page that also asked `requireTenant` could read first.
    expect(source).not.toMatch(/requireTenant\(/)
  })
})

describe('a shared device is sent to its venue, never left on the organisation’s pages (#467)', () => {
  const sendsToItsVenue = /redirect\(venuePath\(device\.venueId\)\)/

  it.each([
    ['venues/page.tsx', '(admin)/venues/page.tsx'],
    ['settings/layout.tsx', '(admin)/settings/layout.tsx'],
  ])('%s', (_name, file) => {
    expect(readFileSync(join(APP, file), 'utf8')).toMatch(sendsToItsVenue)
  })
})
