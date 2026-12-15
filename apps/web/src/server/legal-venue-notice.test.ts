// The venue's own privacy notice for Restro's notice page (#1136): `?venue=<code>` only picks which
// published files are read. The code must lead to a published venue's `v/<code>.json`, then its
// `b/<venue id>.json`; anything else is no notice, and a value that is not a public code is never
// looked up at all. The source here is an in-memory store of made-up files.
import { describe, expect, it, vi } from 'vitest'

import { VENUE_NOTICE_TTL_MS, venueNoticeReader } from './legal-venue-notice'
import type { TokenSource } from './publish/table-token'

vi.mock('./log', () => ({ logError: vi.fn() }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const CODE = 'abcdefgh2345'
const PRIVACY = 'https://club.example/privacy'

const venueIndex = {
  venue_id: VENUE,
  menu_id: 'nd_0123456789ABCDEFGHIJKL',
  slug: 'club-night',
  organization: 'night-group',
}

const bookingFile = (privacyUrl?: string) => ({
  venue_id: VENUE,
  name: 'Club Night',
  on: false,
  time_zone: 'Europe/Sofia',
  day_ends_at: '07:00',
  hours: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
  closed_dates: [],
  ...(privacyUrl === undefined ? {} : { privacy_url: privacyUrl }),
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

describe('venueNoticeReader', () => {
  it("gives the venue's name and notice address from its published files", async () => {
    const { source, reads } = storeOf({
      [`v/${CODE}.json`]: venueIndex,
      [`b/${VENUE}.json`]: bookingFile(PRIVACY),
    })
    const read = venueNoticeReader({ source: async () => source })
    expect(await read(CODE)).toEqual({ name: 'Club Night', url: PRIVACY })
    expect(reads).toEqual([`v/${CODE}.json`, `b/${VENUE}.json`])
  })

  it('gives none for a venue without an address, an unknown code or a withdrawn venue', async () => {
    const without = storeOf({
      [`v/${CODE}.json`]: venueIndex,
      [`b/${VENUE}.json`]: bookingFile(),
    })
    expect(await venueNoticeReader({ source: async () => without.source })(CODE)).toBeNull()
    // A deleted venue's `v/` file is withdrawn while its booking file stays: no notice.
    const withdrawn = storeOf({ [`b/${VENUE}.json`]: bookingFile(PRIVACY) })
    expect(await venueNoticeReader({ source: async () => withdrawn.source })(CODE)).toBeNull()
    expect(withdrawn.reads).toEqual([`v/${CODE}.json`])
    const unpublished = storeOf({ [`v/${CODE}.json`]: venueIndex })
    expect(await venueNoticeReader({ source: async () => unpublished.source })(CODE)).toBeNull()
  })

  it('never looks up a value that is not a public code', async () => {
    const { source, reads } = storeOf({
      [`v/${CODE}.json`]: venueIndex,
      [`b/${VENUE}.json`]: bookingFile(PRIVACY),
    })
    const read = venueNoticeReader({ source: async () => source })
    for (const value of [
      undefined,
      '',
      VENUE,
      CODE.toUpperCase(),
      `${CODE}x`,
      '../b/vn_0123456789ABCDEFGHIJKL',
      PRIVACY,
      [CODE, CODE],
    ]) {
      expect(await read(value), String(value)).toBeNull()
    }
    expect(reads).toEqual([])
  })

  it('gives none when a file does not fit or the store is down', async () => {
    const broken = storeOf({
      [`v/${CODE}.json`]: venueIndex,
      [`b/${VENUE}.json`]: { ...bookingFile(), privacy_url: 'http://club.example/privacy' },
    })
    expect(await venueNoticeReader({ source: async () => broken.source })(CODE)).toBeNull()
    expect(await venueNoticeReader({ source: async () => null })(CODE)).toBeNull()
    const down: TokenSource = {
      async get() {
        throw new Error('down')
      },
    }
    expect(await venueNoticeReader({ source: async () => down })(CODE)).toBeNull()
  })

  it("keeps one code's notice for the files' 30 seconds", async () => {
    const { source, reads } = storeOf({
      [`v/${CODE}.json`]: venueIndex,
      [`b/${VENUE}.json`]: bookingFile(PRIVACY),
    })
    let at = 0
    const read = venueNoticeReader({ source: async () => source, now: () => at })
    await read(CODE)
    at = VENUE_NOTICE_TTL_MS - 1
    await read(CODE)
    expect(reads).toHaveLength(2)
    at = VENUE_NOTICE_TTL_MS
    await read(CODE)
    expect(reads).toHaveLength(4)
  })
})
