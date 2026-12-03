// The club's own websites for the booking page's framing rule (#609): read through the published
// files (rule 4), renames followed, kept for the booking file's 30 seconds, and none whenever
// anything is missing or wrong. The source here is an in-memory store of made-up files.
import { describe, expect, it, vi } from 'vitest'

import { bookingAddressOf, FRAME_SITES_TTL_MS, frameSitesReader } from './booking-frame-sites'
import type { TokenSource } from './publish/table-token'

vi.mock('./log', () => ({ logError: vi.fn() }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const ORGANIZATION = 'tn_0123456789ABCDEFGHIJKL'

const organizationFile = {
  organization_id: ORGANIZATION,
  slug: 'night-group',
  venues: {
    'club-night': {
      venue_id: VENUE,
      menu_id: 'nd_0123456789ABCDEFGHIJKL',
      public_id: 'abcdefgh2345',
    },
  },
  old_names: { 'old-night': 'club-night' },
}

const bookingFile = (websites?: readonly string[]) => ({
  venue_id: VENUE,
  name: 'Club Night',
  on: true,
  time_zone: 'Europe/Sofia',
  day_ends_at: '07:00',
  hours: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
  closed_dates: [],
  ...(websites === undefined ? {} : { websites }),
})

/** A store of JSON files by path, counting its reads. */
function storeOf(files: Record<string, unknown>) {
  const reads: string[] = []
  const source: TokenSource = {
    async get(path) {
      reads.push(path)
      const file = files[path]
      return file === undefined ? null : new TextEncoder().encode(JSON.stringify(file))
    },
  }
  return { source, reads }
}

const ADDRESS = { organization: 'night-group', venue: 'club-night' }

describe('bookingAddressOf', () => {
  it('reads the venue of the booking page and of a guest’s own link', () => {
    expect(bookingAddressOf('/book/night-group/club-night')).toEqual(ADDRESS)
    expect(bookingAddressOf(`/book/night-group/club-night/${'Ab0_'.repeat(10)}Ab0`)).toEqual(
      ADDRESS,
    )
  })

  it('names no venue for any other path', () => {
    for (const path of [
      '/book/night-group',
      '/book/night-group/club-night/token/more',
      '/book/Night_Group/club-night',
      '/book/night-group/../x',
      '/m/night-group/club-night',
    ]) {
      expect(bookingAddressOf(path), path).toBeNull()
    }
  })
})

describe('frameSitesReader', () => {
  it("names the venue's websites from its booking file, through the organisation's file", async () => {
    const { source } = storeOf({
      'o/night-group.json': organizationFile,
      [`b/${VENUE}.json`]: bookingFile(['https://club.example']),
    })
    const read = frameSitesReader({ source: async () => source })
    expect(await read(ADDRESS)).toEqual(['https://club.example'])
    // A venue's old name leads to the same file.
    expect(await read({ organization: 'night-group', venue: 'old-night' })).toEqual([
      'https://club.example',
    ])
  })

  it('names none where the venue names none, the address leads nowhere or a file does not fit', async () => {
    const none = storeOf({
      'o/night-group.json': organizationFile,
      [`b/${VENUE}.json`]: bookingFile(),
    })
    expect(await frameSitesReader({ source: async () => none.source })(ADDRESS)).toEqual([])
    expect(
      await frameSitesReader({ source: async () => none.source })({
        organization: 'night-group',
        venue: 'elsewhere',
      }),
    ).toEqual([])
    const unpublished = storeOf({ 'o/night-group.json': organizationFile })
    expect(await frameSitesReader({ source: async () => unpublished.source })(ADDRESS)).toEqual([])
    const bad = storeOf({
      'o/night-group.json': organizationFile,
      [`b/${VENUE}.json`]: bookingFile(['http://club.example']),
    })
    expect(await frameSitesReader({ source: async () => bad.source })(ADDRESS)).toEqual([])
    expect(await frameSitesReader({ source: async () => null })(ADDRESS)).toEqual([])
  })

  it('names none when the store fails', async () => {
    const source: TokenSource = {
      get: async () => {
        throw new Error('down')
      },
    }
    expect(await frameSitesReader({ source: async () => source })(ADDRESS)).toEqual([])
  })

  it('keeps what it read for the booking file’s 30 seconds, then reads again', async () => {
    const files: Record<string, unknown> = {
      'o/night-group.json': organizationFile,
      [`b/${VENUE}.json`]: bookingFile(['https://club.example']),
    }
    const { source, reads } = storeOf(files)
    let now = 1_000_000
    const read = frameSitesReader({ source: async () => source, now: () => now })
    await Promise.all([read(ADDRESS), read(ADDRESS)])
    expect(reads).toHaveLength(2)
    files[`b/${VENUE}.json`] = bookingFile(['https://www.club.example'])
    now += FRAME_SITES_TTL_MS - 1
    expect(await read(ADDRESS)).toEqual(['https://club.example'])
    now += 1
    expect(await read(ADDRESS)).toEqual(['https://www.club.example'])
    expect(reads).toHaveLength(4)
  })
})
