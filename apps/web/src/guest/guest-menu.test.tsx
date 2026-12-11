// @vitest-environment jsdom
// The guest page end to end in a page-like environment, with a fake `fetch` standing in for the
// CDN: the loading skeleton, the menu, the table banner from #t=, the language from ?lang=, and the
// friendly notices. The page may only ask for files under /cdn (rule 4). The address is
// `/m/<slug>-<code>` (D68): only the code finds the venue, and the page corrects the slug.
import { createHash } from 'node:crypto'
import type { MenuSnapshot } from '@restro/core'
import * as shell from '@restro/shell'
import { fixture } from '@restro/shell/testing'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_FACE_ID, faceEntry } from '@/faces/registry'

import { languageCookieName } from './context'
import { GuestMenu } from './guest-menu'
import { files } from './load'

// The template's code loads on demand (SH-04). Load it once before the tests, so its first,
// cold transform on a busy machine does not count against the first test's wait for the menu.
beforeAll(async () => {
  await faceEntry(DEFAULT_FACE_ID).load()
}, 60_000)

/** What the page reported for the night (D142), by table code: the events client is not what these tests are about. */
const reported = vi.hoisted(() => [] as { code: string; fact: { kind: string; itemId?: string } }[])
vi.mock('./use-guest-events', async () => {
  const { useCallback } = await import('react')
  return {
    useGuestEvents: (code: string | null) =>
      useCallback(
        (fact: { kind: string; itemId?: string }) => {
          if (code !== null) reported.push({ code, fact })
        },
        [code],
      ),
  }
})

// The real shell, watched: what the page tells it about the table is what these tests are about.
vi.mock('@restro/shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@restro/shell')>()
  return { ...actual, buildViewModel: vi.fn(actual.buildViewModel) }
})

/** The table codes the page has given the shell so far, one per view model it built. */
const tableTokensGiven = () =>
  vi.mocked(shell.buildViewModel).mock.calls.map(([, , context]) => context.tableToken)

const TOKEN = 'tb_0123456789ABCDEFGHIJKL'
/** A table code's file is named after its SHA-256 (#70). */
const sha = (code: string) => createHash('sha256').update(code).digest('hex')
const CODE = 'k3x9p2m7qa1z'
const SLUG = 'demo-club'
/** The canonical route parameter and path of the venue. */
const PARAM = `${SLUG}-${CODE}`
const PATH = `/m/${PARAM}`

/** The published files of the fixture menu; `look` changes the snapshot's look and template. */
function published(look: Partial<MenuSnapshot> = {}) {
  const snapshot: MenuSnapshot = { ...fixture('tags-dietary').snapshot, ...look }
  const index = {
    venue_id: snapshot.snapshot.venue_id,
    menu_id: snapshot.snapshot.menu_id,
    slug: SLUG,
  }
  const pointer = {
    snapshot_id: snapshot.snapshot.id,
    version: snapshot.snapshot.version,
    hash: snapshot.snapshot.hash,
  }
  return new Map<string, unknown>([
    [files.index('/cdn', CODE), index],
    [files.current('/cdn', index), pointer],
    [files.snapshot('/cdn', pointer), snapshot],
    [files.live('/cdn', index), { version: pointer.version, items: {} }],
    [
      files.table('/cdn', sha(TOKEN)),
      { venue_public_id: CODE, venue_slug: SLUG, table_label: '12' },
    ],
  ])
}

let requested: string[]

function serve(bodies: Map<string, unknown>) {
  requested = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      requested.push(url)
      const body = bodies.get(url)
      if (body instanceof Response) return body
      return body === undefined ? new Response(null, { status: 404 }) : Response.json(body)
    }),
  )
}

/**
 * Opens the page. `languages` is the guest's own earlier pick at this venue (its cookie, P11): the
 * venue's default language comes before the browser's, so a test that wants a language names it
 * the way a guest would. The browser reports the same list.
 */
function visit(search: string, languages = ['bg-BG'], param = PARAM) {
  window.history.replaceState(null, '', `/m/${param}${search}`)
  vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(languages)
  const pick = languages[0]?.split('-')[0]
  if (pick !== undefined) document.cookie = `${languageCookieName(CODE)}=${pick}; Path=/m`
}

beforeEach(() => {
  reported.length = 0
  document.title = ''
  document.cookie = `${languageCookieName(CODE)}=; Path=/m; Max-Age=0`
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  // The table code a page kept for its tab must not reach the next test.
  window.sessionStorage.clear()
})

describe('the guest menu page', () => {
  it('shows a skeleton, then the menu in the browser language, reading only /cdn files', async () => {
    serve(published())
    visit('', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    expect(screen.getByTestId('menu-skeleton')).toBeTruthy()

    expect(await screen.findByRole('heading', { level: 1 })).toBeTruthy()
    expect(screen.queryByTestId('menu-skeleton')).toBeNull()
    expect(screen.getByText('Negroni')).toBeTruthy()
    expect(document.documentElement.lang).toBe('en-US')
    expect(requested.every((url) => url.startsWith('/cdn/'))).toBe(true)
    expect(requested.some((url) => url.includes('/api/') || url.includes('/venues'))).toBe(false)
  })

  it('marks the page as the guest page while it is on screen (the page rules are ours, not the template’s)', async () => {
    serve(published())
    visit('', ['en-GB'])
    const { unmount } = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Negroni')).toBeTruthy()
    expect(document.documentElement.dataset.guestPage).toBe('')
    unmount()
    expect(document.documentElement.dataset.guestPage).toBeUndefined()
  })

  it('takes the language from ?lang= over the browser, and switching it updates the address', async () => {
    serve(published())
    visit('?lang=bg', ['en-US'])
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: 'EN' }))
    expect(await screen.findByText('Negroni')).toBeTruthy()
    expect(new URLSearchParams(window.location.search).get('lang')).toBe('en')
  })

  it('shows the table banner for a known table code (#t=) and keeps the code in the fragment', async () => {
    serve(published())
    visit(`#t=${TOKEN}`)
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    expect(window.location.hash).toBe(`#t=${TOKEN}`)
    // Only the code's hash went over the wire (#70).
    expect(requested.some((url) => url.includes(TOKEN))).toBe(false)
  })

  it('keeps the table through a reload on a dish page, whose address carries no code', async () => {
    serve(published())
    visit(`#t=${TOKEN}`)
    const first = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    first.unmount()
    // The dish page took the fragment; the reload finds the code this tab kept.
    visit('#item-nd_anything')
    const reloaded = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    reloaded.unmount()
    // A new code in the address replaces it; an unknown one leaves no table behind.
    visit('#t=tb_ZZZZZZZZZZZZZZZZZZZZZZ')
    const unknown = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    expect(screen.queryByText(/Маса/)).toBeNull()
    unknown.unmount()
    visit('')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    expect(screen.queryByText(/Маса/)).toBeNull()
  })

  it('opens a share’s invite (#t=…&pay) at the table’s bill, keeping the table (#987 item 1)', async () => {
    serve(published())
    visit(`#t=${TOKEN}&pay`)
    const invited = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    // The pay sheet's own address, with the table this tab now keeps.
    expect(window.location.hash).toBe('#pay')
    expect(window.sessionStorage.getItem(`restro.table.${CODE}`)).toBe(TOKEN)
    // The invite of a code the files do not know opens nothing.
    invited.unmount()
    visit('#t=tb_ZZZZZZZZZZZZZZZZZZZZZZ&pay')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    expect(window.location.hash).toBe('#t=tb_ZZZZZZZZZZZZZZZZZZZZZZ&pay')
  })

  it('moves the code of an older link (?t=) into the fragment, keeping ?lang=', async () => {
    serve(published())
    visit(`?t=${TOKEN}&lang=bg`)
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    expect(window.location.search).toBe('?lang=bg')
    expect(window.location.hash).toBe(`#t=${TOKEN}`)
  })

  it('leaves the banner out for an unknown table code, the menu still shows', async () => {
    serve(published())
    visit('#t=tb_ZZZZZZZZZZZZZZZZZZZZZZ')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    expect(screen.queryByText(/Маса/)).toBeNull()
  })

  it('gives the shell a table code only once the published table file confirmed it (A5-F5)', async () => {
    vi.mocked(shell.buildViewModel).mockClear()
    const bodies = published()
    const tableFile = files.table('/cdn', sha(TOKEN))
    // The table file's answer is held back until the menu is on the screen.
    let release: () => void = () => {}
    const gate = new Promise<void>((open) => {
      release = open
    })
    requested = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requested.push(url)
        if (url === tableFile) await gate
        const body = bodies.get(url)
        return body === undefined ? new Response(null, { status: 404 }) : Response.json(body)
      }),
    )
    visit(`#t=${TOKEN}`)
    render(<GuestMenu venue={PARAM} />)

    // The table's file may name the menu the code opens (D95), so the page waits for it: while
    // the lookup is out nothing is drawn and the shell has not been given the code.
    await waitFor(() => expect(requested).toContain(tableFile))
    await new Promise((done) => setTimeout(done, 50))
    expect(screen.queryByText('Негрони')).toBeNull()
    expect(tableTokensGiven()).toEqual([])

    release()
    expect(await screen.findByText('Негрони')).toBeTruthy()
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    expect(tableTokensGiven().at(-1)).toBe(TOKEN)
  })

  it('treats a well-formed but unknown table code like no code at all (A5-F5)', async () => {
    vi.mocked(shell.buildViewModel).mockClear()
    serve(published())
    visit('#t=tb_ZZZZZZZZZZZZZZZZZZZZZZ')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    // The lookup went out (the file is not there) ...
    await waitFor(() =>
      expect(requested).toContain(files.table('/cdn', sha('tb_ZZZZZZZZZZZZZZZZZZZZZZ'))),
    )
    await new Promise((done) => setTimeout(done, 50))
    // ... and the shell never heard of the code, before or after the answer.
    expect(tableTokensGiven().length).toBeGreaterThan(0)
    expect(tableTokensGiven().every((token) => token === null)).toBe(true)
  })

  it('does not accept a code that belongs to another venue (A5-F5)', async () => {
    vi.mocked(shell.buildViewModel).mockClear()
    const bodies = published()
    // The file names another venue by its public code (the slug alone proves nothing).
    bodies.set(files.table('/cdn', sha(TOKEN)), {
      venue_public_id: 'zzzzzzzzzzzz',
      venue_slug: SLUG,
      table_label: '7',
    })
    serve(bodies)
    visit(`#t=${TOKEN}`)
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    await waitFor(() => expect(requested).toContain(files.table('/cdn', sha(TOKEN))))
    await new Promise((done) => setTimeout(done, 50))
    expect(screen.queryByText(/Маса/)).toBeNull()
    expect(tableTokensGiven().every((token) => token === null)).toBe(true)
  })

  it('says the venue is unknown (no retry button) when there is no index for the code', async () => {
    serve(new Map())
    visit('', ['bg-BG'], `nowhere-${'0'.repeat(12)}`)
    render(<GuestMenu venue={`nowhere-${'0'.repeat(12)}`} />)
    expect(await screen.findByText('Това меню не е налично')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says the venue is unknown, without asking anyone, for an address with no code', async () => {
    serve(published())
    // The older address, a slug alone: no longer a way in.
    visit('', ['bg-BG'], SLUG)
    render(<GuestMenu venue={SLUG} />)
    expect(await screen.findByText('Това меню не е налично')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(requested).toEqual([])
  })

  it('says the venue is unknown for an upper-case code, without asking anyone', async () => {
    serve(published())
    const param = `${SLUG}-${CODE.toUpperCase()}`
    visit('', ['bg-BG'], param)
    render(<GuestMenu venue={param} />)
    expect(await screen.findByText('Това меню не е налично')).toBeTruthy()
    expect(requested).toEqual([])
  })

  it('says the menu is not published yet when the venue has no pointer', async () => {
    const bodies = published()
    bodies.delete(files.current('/cdn', bodies.get(files.index('/cdn', CODE)) as never))
    serve(bodies)
    visit('')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Менюто още не е публикувано')).toBeTruthy()
  })

  describe('an overlay made for another snapshot version (S3-10)', () => {
    const { snapshot } = fixture('tags-dietary')
    const version = snapshot.snapshot.version
    const [negroni = '', hummus = ''] = Object.keys(snapshot.items)
    const index = {
      venue_id: snapshot.snapshot.venue_id,
      menu_id: snapshot.snapshot.menu_id,
      slug: SLUG,
    }
    const plain = files.live('/cdn', index)
    const bust = (attempt: number) => files.live('/cdn', index, { version, attempt })
    const marks = (...ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { sold_out: true as const }]))
    const bustedRequests = () => requested.filter((url) => url.includes('?v='))

    it('applies the mismatched overlay at once, then asks again with ?v= and shows the matching one', async () => {
      const bodies = published()
      bodies.set(plain, { version: version + 1, items: marks(hummus) })
      bodies.set(bust(1), { version, items: marks(negroni) })
      serve(bodies)
      visit('', ['en-GB'])
      render(<GuestMenu venue={PARAM} />)

      // The overlay fetched again with ?v= wins: Negroni leaves the menu (D131), Hummus is back.
      await waitFor(() => expect(screen.queryByText('Negroni')).toBeNull())
      expect(await screen.findByText('Hummus')).toBeTruthy()
      expect(bustedRequests()).toEqual([bust(1)])
    })

    it('keeps applying the mismatched overlay when no matching one comes, trying at most three times', async () => {
      const bodies = published()
      bodies.set(plain, { version: version + 1, items: marks(hummus) })
      serve(bodies)
      visit('', ['en-GB'])
      render(<GuestMenu venue={PARAM} />)

      // The overlay of the other version takes Hummus off the menu: it applies, it is not ignored.
      expect(await screen.findByText('Negroni')).toBeTruthy()
      await waitFor(() => expect(bustedRequests()).toEqual([bust(1)]))
      // Nothing matching arrived: what was on the screen stays.
      expect(screen.queryByText('Hummus')).toBeNull()
      expect(bustedRequests().length).toBeLessThanOrEqual(3)
    })

    it('does not ask again when the overlay is for the snapshot on the screen', async () => {
      serve(published())
      visit('', ['en-GB'])
      render(<GuestMenu venue={PARAM} />)
      expect(await screen.findByText('Hummus')).toBeTruthy()
      // Give an unwanted refetch time to show up.
      await new Promise((done) => setTimeout(done, 100))
      expect(bustedRequests()).toEqual([])
      expect(requested.filter((url) => url.includes('live.json'))).toEqual([plain])
    })
  })

  it('applies the sold-out marks of an overlay file that has a key this page does not know (A5-F2)', async () => {
    const { snapshot } = fixture('tags-dietary')
    const index = {
      venue_id: snapshot.snapshot.venue_id,
      menu_id: snapshot.snapshot.menu_id,
      slug: SLUG,
    }
    const [, hummus = ''] = Object.keys(snapshot.items)
    const bodies = published()
    // A producer that is ahead of this page: a new top-level block next to `version` and `items`.
    bodies.set(files.live('/cdn', index), {
      version: snapshot.snapshot.version,
      items: { [hummus]: { sold_out: true } },
      ordering: { state: 'on' },
    })
    serve(bodies)
    visit('', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)

    expect(await screen.findByText('Negroni')).toBeTruthy()
    // The file is not taken for "no overlay": the sold-out dish leaves the menu (D131).
    await waitFor(() => expect(screen.queryByText('Hummus')).toBeNull())
  })

  describe('the address in the browser (D68)', () => {
    it('is left alone when it is already canonical', async () => {
      serve(published())
      visit(`?lang=bg#t=${TOKEN}`)
      const replace = vi.spyOn(window.history, 'replaceState')
      render(<GuestMenu venue={PARAM} />)
      expect(await screen.findByText('Маса 12')).toBeTruthy()
      expect(replace).not.toHaveBeenCalled()
      expect(window.location.pathname).toBe(PATH)
      expect(window.location.search).toBe('?lang=bg')
      expect(window.location.hash).toBe(`#t=${TOKEN}`)
    })

    it('is corrected when the slug is stale (a renamed venue), keeping #t= and ?lang=', async () => {
      serve(published())
      const stale = `old-name-${CODE}`
      visit(`?lang=bg#t=${TOKEN}`, ['bg-BG'], stale)
      expect(window.location.pathname).toBe(`/m/${stale}`)
      const push = vi.spyOn(window.history, 'pushState')
      render(<GuestMenu venue={stale} />)
      expect(await screen.findByText('Маса 12')).toBeTruthy()
      await waitFor(() => expect(window.location.pathname).toBe(PATH))
      expect(window.location.search).toBe('?lang=bg')
      expect(window.location.hash).toBe(`#t=${TOKEN}`)
      // Replaced, not pushed: the stale address is not left in the history.
      expect(push).not.toHaveBeenCalled()
    })

    it('is corrected when it is the bare code, and the menu loads from the code alone', async () => {
      serve(published())
      visit('?lang=en', ['bg-BG'], CODE)
      render(<GuestMenu venue={CODE} />)
      expect(await screen.findByText('Negroni')).toBeTruthy()
      await waitFor(() => expect(window.location.pathname).toBe(PATH))
      expect(window.location.search).toBe('?lang=en')
      expect(requested[0]).toBe(files.index('/cdn', CODE))
    })

    it('is not touched when the venue is unknown', async () => {
      serve(new Map())
      const unknown = `old-name-${CODE}`
      visit('', ['bg-BG'], unknown)
      render(<GuestMenu venue={unknown} />)
      expect(await screen.findByText('Това меню не е налично')).toBeTruthy()
      expect(window.location.pathname).toBe(`/m/${unknown}`)
    })
  })

  it('offers a retry when the load fails, and loads the menu when it works again', async () => {
    const bodies = published()
    let broken = true
    requested = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requested.push(url)
        if (broken) return new Response(null, { status: 503 })
        const body = bodies.get(url)
        return body === undefined ? new Response(null, { status: 404 }) : Response.json(body)
      }),
    )
    visit('', ['en-US'])
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('The menu could not be loaded')).toBeTruthy()

    broken = false
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByText('Negroni')).toBeTruthy())
  })
})

describe('the template the venue chose (SH-04)', () => {
  const theme = fixture('tags-dietary').snapshot.theme

  /** The face on the page, once its code has loaded (the skeleton has the same `data-face` marker). */
  const faceRoot = (face: string) =>
    waitFor(() => {
      const root = document.querySelector(`[data-face="${face}"]:not([data-testid])`)
      expect(root, `${face} is on the page`).toBeTruthy()
      return root as HTMLElement
    })

  it('draws the Editorial Market when the snapshot names no template, following the guest’s screen', async () => {
    serve(published())
    visit('', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    const root = await faceRoot('editorial-market')
    expect(root.dataset.scheme).toBe('auto')
    // A snapshot without the menu's layout (D92) looks as before: two columns.
    expect(root.dataset.layout).toBe('two')
    expect(screen.queryByTestId('menu-skeleton')).toBeNull()
  })

  it('draws the menu layout the snapshot carries (D92)', async () => {
    serve(published({ layout: { default: 'one', guest_switch: false } }))
    visit('', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    const root = await faceRoot('editorial-market')
    expect(root.dataset.layout).toBe('one')
    // The menu does not let guests switch: no switch on the page.
    expect(root.querySelector('[data-slot="menu.layout_switch"]')).toBeNull()
  })

  it('draws the renderer whatever an old snapshot’s presentation names, without a word (D128)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const face of ['qr-phone', 'a-template-from-the-future']) {
      serve(published({ presentation: { face, options: {} } }))
      visit('', ['en-GB'])
      const { unmount } = render(<GuestMenu venue={PARAM} />)
      await faceRoot('editorial-market')
      expect(await screen.findByText('Negroni')).toBeTruthy()
      unmount()
    }
    expect(warn.mock.calls.filter(([line]) => String(line).includes('unknown_face'))).toEqual([])
  })

  it('forces the scheme the snapshot carries onto the template', async () => {
    serve(published({ theme: { ...theme, scheme: 'dark' } }))
    visit('', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    expect((await faceRoot('editorial-market')).dataset.scheme).toBe('dark')
  })

  it('gives the template our own copy of the font the venue chose, first in its stack', async () => {
    serve(published({ theme: { ...theme, font: 'Playfair Display' } }))
    visit('', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    const root = await faceRoot('editorial-market')
    expect(root.style.getPropertyValue('--rm-font')).toMatch(
      /^var\(--font-playfair-display\), "Playfair Display", /,
    )
  })

  it('draws the template with the confirmed table and the languages of the menu', async () => {
    serve(published())
    visit(`#t=${TOKEN}`, ['bg-BG'])
    render(<GuestMenu venue={PARAM} />)
    await faceRoot('editorial-market')
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'EN' })).toBeTruthy()
  })
})

describe('the dish page at a table, and the tab’s title', () => {
  /** The tab's title once the page has named it after the menu (its heading). */
  const titleOfMenu = async () => {
    const heading = (await screen.findByRole('heading', { level: 1 })).textContent ?? ''
    expect(heading).not.toBe('')
    await waitFor(() => expect(document.title).toBe(heading))
    return heading
  }
  const openedItems = () =>
    reported.filter(({ fact }) => fact.kind === 'item.opened').map(({ fact }) => fact.itemId)

  it('reports a dish the guest taps open, and names the tab after it while it is open (C1, S13)', async () => {
    serve(published())
    visit(`#t=${TOKEN}`)
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    const menuTitle = await titleOfMenu()
    await userEvent.click(screen.getByRole('button', { name: /^Негрони/ }))
    const itemId = decodeURIComponent(window.location.hash.replace(/^#item-/, ''))
    expect(itemId).toMatch(/^nd_/)
    await waitFor(() => expect(openedItems()).toEqual([itemId]))
    expect(reported.every(({ code }) => code === TOKEN)).toBe(true)
    await waitFor(() => expect(document.title).toBe(`Негрони · ${menuTitle}`))
    // Back to the menu: the title follows; a second open is a second report.
    await act(async () => {
      window.history.back()
    })
    await waitFor(() => expect(document.title).toBe(menuTitle))
    await userEvent.click(screen.getByRole('button', { name: /^Негрони/ }))
    await waitFor(() => expect(openedItems()).toEqual([itemId, itemId]))
  })

  it('reports nothing without a table, but still names the tab after the dish', async () => {
    serve(published())
    visit('')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    const menuTitle = await titleOfMenu()
    await userEvent.click(screen.getByRole('button', { name: /^Негрони/ }))
    await waitFor(() => expect(document.title).toBe(`Негрони · ${menuTitle}`))
    expect(reported).toEqual([])
  })

  it('keeps the table through a reload whose table file could not be read (C2)', async () => {
    serve(published())
    visit(`#t=${TOKEN}`)
    const first = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    first.unmount()
    // A reload on a dish page while the table's file fails once: no table this time …
    const failing = published()
    failing.set(files.table('/cdn', sha(TOKEN)), new Response('x', { status: 503 }))
    serve(failing)
    visit('#item-nd_anything')
    const unreadable = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    await waitFor(() => expect(requested).toContain(files.table('/cdn', sha(TOKEN))))
    expect(screen.queryByText(/Маса/)).toBeNull()
    unreadable.unmount()
    // … but the tab did not forget it: the next reload finds the table again.
    serve(published())
    visit('')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
  })

  it('forgets the old table when a new code in the address cannot be read', async () => {
    const other = 'tb_ZZZZZZZZZZZZZZZZZZZZZZ'
    serve(published())
    visit(`#t=${TOKEN}`)
    const first = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Маса 12')).toBeTruthy()
    first.unmount()
    // The guest scans another table's code, and its file fails: no table now …
    const failing = published()
    failing.set(files.table('/cdn', sha(other)), new Response('x', { status: 503 }))
    serve(failing)
    visit(`#t=${other}`)
    const scanned = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    await waitFor(() => expect(requested).toContain(files.table('/cdn', sha(other))))
    scanned.unmount()
    // … and a reload on a dish page (no code in the address) does not bring the first table back.
    serve(published())
    visit('#item-nd_anything')
    render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByText('Негрони')).toBeTruthy()
    expect(screen.queryByText(/Маса/)).toBeNull()
    expect(requested).not.toContain(files.table('/cdn', sha(TOKEN)))
  })

  it('names the tab in the page’s language before the menu loads and when it fails (R4)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    )
    visit('')
    const bulgarian = render(<GuestMenu venue={PARAM} />)
    await waitFor(() => expect(document.title).toBe('Меню'))
    bulgarian.unmount()
    visit('?lang=en', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    await waitFor(() => expect(document.title).toBe('Menu'))
  })

  it('keeps the word in the page’s language when the load fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 500 })),
    )
    visit('')
    const bulgarian = render(<GuestMenu venue={PARAM} />)
    expect(await screen.findByRole('button', { name: /Опитай|Опитайте/ })).toBeTruthy()
    expect(document.title).toBe('Меню')
    bulgarian.unmount()
    // In English, even when the server's streamed title lands over the page's own (Next.js puts
    // the metadata title in after the page has started): the settled page says it again.
    let fail: (response: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (fail = resolve))),
    )
    visit('?lang=en', ['en-GB'])
    render(<GuestMenu venue={PARAM} />)
    await waitFor(() => expect(document.title).toBe('Menu'))
    document.title = 'Меню'
    await act(async () => fail(new Response(null, { status: 500 })))
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy()
    expect(document.title).toBe('Menu')
  })
})
