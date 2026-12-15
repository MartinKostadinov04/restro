'use client'

// The guest phone page: loads the published files (never the database, rule 4), builds the shell's
// view model for the guest's language and draws it with the renderer (D128). It keeps itself fresh
// while visible: the pointer every 30 seconds (a new publish swaps the snapshot) and the sold-out
// overlay every 15 seconds. An overlay made for another snapshot version still applies (marks belong
// to the service day) and is fetched again at once with a cache-busting query. States: a loading
// skeleton, and a friendly notice for an unknown venue, a menu that is not published yet, or a
// failed load.
//
// The address is `/m/<organisation>/<venue>` (D84), read from the organisation's published file,
// which also knows the old names of the organisation and of its venues. The address of before,
// `/m/<slug>-<code>` (D68), still works: the code finds the venue (`parseMenuParam`) and its file
// names the organisation. In both cases the page replaces what the address bar says with the
// canonical path through the History API, keeping `?t=`, `?lang=` and the rest. There is no
// redirect and no server read: the page stays a static shell over published files (rule 4).
// A table's code in `?t=` may name the menu it opens (D95); the loader reads that one.

import {
  guestMenuPath,
  guestSongsPath,
  type LiveOverlay,
  type Locale,
  localeToBcp47,
  menuPath,
  parseMenuParam,
} from '@restro/core'
import { buildViewModel, itemsById, stringsFor } from '@restro/shell'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { ChosenFace, preloadFace } from '@/faces/chosen-face'
import { MenuNotice, MenuSkeleton } from '@/faces/notices'
import { faceEntry } from '@/faces/registry'
import { FONT_STACKS, fontVariableOfFamily, plainFontStack } from '@/fonts'
import { cleanAddressBar } from '../connectors/card-forms'
import { cardFormLookOf, fontFilesOf } from './card-form-look'
import { CDN_BASE } from './cdn'
import {
  buildContext,
  chooseLocale,
  confirmedTable,
  hasTableService,
  invitesToPay,
  langParam,
  languageCookie,
  readLanguageCookie,
  readTableToken,
  rememberedTable,
  rememberTable,
  tableToKeep,
  tabStorage,
  withCodeInFragment,
} from './context'
import {
  type GuestAddress,
  GuestLoadError,
  type LoadDeps,
  type LoadedMenu,
  type LoadFailure,
  loadLive,
  loadMenu,
  loadMenuAt,
  loadPointer,
  loadSnapshot,
  refetchLiveForSnapshot,
} from './load'
import { PAY_RETURNED_KEY } from './services-client'
import { useVenueThemeColor } from './theme-color'
import { useGuestEvents } from './use-guest-events'
import { SHARED_ORDER_FACES, useTableServices } from './use-table-services'

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly reason: LoadFailure }
  | { readonly kind: 'ready'; readonly menu: LoadedMenu }

/** How often the pointer, the overlay and the clock are looked at while the page is visible. */
const POINTER_EVERY_MS = 30_000
const LIVE_EVERY_MS = 15_000
const CLOCK_EVERY_MS = 60_000

/** Runs `callback` every `ms` while the page is visible, and once when it becomes visible again. */
function useVisibleInterval(callback: () => void, ms: number, enabled: boolean): void {
  const latest = useRef(callback)
  useEffect(() => {
    latest.current = callback
  })
  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (timer === null) timer = setInterval(() => latest.current(), ms)
    }
    const stop = () => {
      if (timer !== null) clearInterval(timer)
      timer = null
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        latest.current()
        start()
      } else {
        stop()
      }
    }
    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [ms, enabled])
}

/**
 * What the page is opened with: the two parts of `/m/<organisation>/<venue>` (D84), or the one
 * part of the address of before, `/m/<slug>-<code>` (or the bare code).
 */
export type GuestMenuProps = { readonly address: GuestAddress } | { readonly venue: string }

/** The one face (D128): a venue's look is the snapshot's design block, not another face. */
const RENDERER = faceEntry(null)

export function GuestMenu(props: GuestMenuProps) {
  const address = 'address' in props ? props.address : null
  // The code of the address of before; null for one that names no venue.
  const publicId = 'venue' in props ? parseMenuParam(props.venue) : null
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  // The address and the browser are read after mount, so the first client render equals the server's.
  const [search, setSearch] = useState('')
  const [fragment, setFragment] = useState('')
  const [browser, setBrowser] = useState<readonly string[]>([])
  const [now, setNow] = useState(() => new Date())
  const deps = useMemo<LoadDeps>(() => ({ fetch: (url) => fetch(url), base: CDN_BASE }), [])

  useEffect(() => {
    // Back from a redirect of the card form: its values come out of the address before the
    // page asks for anything (#114, design §11), and the tab notes that the guest came back so the
    // services client sends `pay.returned`.
    if (cleanAddressBar(window.location, window.history)) {
      try {
        tabStorage()?.setItem(PAY_RETURNED_KEY, '1')
      } catch {
        // Nothing kept: the payment's poll still finds where it stands.
      }
    }
    // A table code in the query (a link of before #70) goes into the fragment, out of the address
    // the page's later requests and a shared link would carry.
    const moved = withCodeInFragment(window.location.href)
    if (moved !== null) window.history.replaceState(null, '', moved)
    setSearch(window.location.search)
    setFragment(window.location.hash)
    setBrowser(navigator.languages?.length > 0 ? navigator.languages : [navigator.language])
    // Fetch the renderer's code now, while the menu's files are still on their way.
    preloadFace(RENDERER)
  }, [])

  // --- loading ----------------------------------------------------------------------------
  const [attempt, setAttempt] = useState(0)
  // The snapshot version the overlay was last asked for again (see "the overlay of another version").
  const refetchedFor = useRef<number | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only restarts the load
  useEffect(() => {
    let cancelled = false
    refetchedFor.current = null
    if (address === null && publicId === null) {
      setPhase({ kind: 'error', reason: 'unknown_venue' })
      return
    }
    setPhase({ kind: 'loading' })
    // The table's code in the address goes with the load: its file may name the menu to show.
    // Without one (a reload on a dish page, whose address took the fragment), the code this tab
    // kept for the venue is checked instead.
    const token = readTableToken(window.location.search, window.location.hash)
    const storage = tabStorage()
    const remembered = (venue: string) => rememberedTable(storage, venue)
    const loading =
      address !== null
        ? loadMenuAt(deps, address, token, remembered)
        : loadMenu(deps, publicId ?? '', token, remembered)
    loading.then(
      (menu) => {
        const kept = rememberedTable(storage, menu.publicId)
        rememberTable(storage, menu.publicId, tableToKeep(menu.table, kept))
        // A share's invite (`#t=<code>&pay`) of a table the files know opens its bill at the share
        // (#987 item 1): the address becomes `#pay` before the page draws, so the face's sheet
        // reads it on arrival. The code is kept for the tab above and in the fragment state.
        if (
          !cancelled &&
          menu.table?.kind === 'found' &&
          invitesToPay(window.location.hash) &&
          readTableToken('', window.location.hash) === menu.table.token
        ) {
          window.history.replaceState(null, '', '#pay')
        }
        if (!cancelled) setPhase({ kind: 'ready', menu })
      },
      (error: unknown) => {
        const reason = error instanceof GuestLoadError ? error.reason : 'failed'
        if (!cancelled) setPhase({ kind: 'error', reason })
      },
    )
    return () => {
      cancelled = true
    }
  }, [deps, publicId, address, attempt])

  // The address corrects itself: the files name the organisation's and the venue's current slugs
  // (D84), or, for a venue whose files do not know the organisation yet, the current slug for the
  // address of before. The address bar is replaced (not pushed, no redirect) when it shows another
  // path.
  const loaded = phase.kind === 'ready' ? phase.menu : null
  const canonicalOrganization = loaded?.canonical?.organization ?? null
  const canonicalVenue = loaded?.canonical?.venue ?? null
  const indexSlug = loaded?.index.slug ?? null
  const loadedPublicId = loaded?.publicId ?? null
  useEffect(() => {
    let canonical: string
    if (canonicalOrganization !== null && canonicalVenue !== null) {
      canonical = guestMenuPath({ organization: canonicalOrganization, venue: canonicalVenue })
    } else if (indexSlug !== null && loadedPublicId !== null) {
      canonical = menuPath({ slug: indexSlug, publicId: loadedPublicId })
    } else {
      return
    }
    if (window.location.pathname === canonical) return
    const url = new URL(window.location.href)
    url.pathname = canonical
    window.history.replaceState(null, '', url)
  }, [canonicalOrganization, canonicalVenue, indexSlug, loadedPublicId])

  // The code in the address is a claim until the published `t/<hash>.json` answered for this venue
  // (the loader asked). The banner and the shell's context use the confirmed table only: an
  // unknown code is no code.
  // Without a code in the address, the claim is the one the tab kept, which the load checked.
  const found = loaded?.table?.kind === 'found' ? loaded.table : null
  const requestedToken = readTableToken(search, fragment) ?? found?.token ?? null
  const table = confirmedTable(requestedToken, found)
  const tableToken = table?.token ?? null
  const tableLabel = table?.label ?? null

  // The menu's entry to the venue's song requests (#524): only where the organisation's published
  // index says the venue has them on, and the same with or without a table code (D170). The path is
  // the venue's names, never the table.
  const songLink =
    loaded?.songRequests === true && canonicalOrganization !== null && canonicalVenue !== null
      ? guestSongsPath({ organization: canonicalOrganization, venue: canonicalVenue })
      : null

  // --- keeping fresh ----------------------------------------------------------------------
  const ready = phase.kind === 'ready'
  const index = phase.kind === 'ready' ? phase.menu.index : null
  const currentSnapshotId = phase.kind === 'ready' ? phase.menu.pointer.snapshot_id : null

  useVisibleInterval(
    () => {
      if (index === null) return
      loadPointer(deps, index)
        .then(async (pointer) => {
          if (pointer.snapshot_id === currentSnapshotId) return
          const snapshot = await loadSnapshot(deps, pointer)
          setPhase((current) =>
            current.kind === 'ready'
              ? { kind: 'ready', menu: { ...current.menu, pointer, snapshot } }
              : current,
          )
        })
        // What is on the screen stays; the next tick tries again.
        .catch(() => {})
    },
    POINTER_EVERY_MS,
    ready,
  )
  useVisibleInterval(
    () => {
      if (index === null) return
      loadLive(deps, index)
        .then((live: LiveOverlay | null) =>
          setPhase((current) =>
            current.kind === 'ready' ? { kind: 'ready', menu: { ...current.menu, live } } : current,
          ),
        )
        .catch(() => {})
    },
    LIVE_EVERY_MS,
    ready,
  )
  // Schedules ("from 18:00") follow the clock.
  useVisibleInterval(() => setNow(new Date()), CLOCK_EVERY_MS, ready)

  // The overlay on the screen was made for another snapshot version than the one shown (the CDN
  // still held the old live.json, or the publish had not written the new one yet). It stays
  // applied, since marks belong to the service day and hiding them would show sold-out items as
  // available, and a fresher one is asked for at once with a cache-busting query: up to three
  // tries, two seconds apart (`refetchLiveForSnapshot`). Once per snapshot version; after that the
  // 15-second poll above is all that runs.
  const snapshotVersion = phase.kind === 'ready' ? phase.menu.snapshot.snapshot.version : null
  const liveVersion = phase.kind === 'ready' ? (phase.menu.live?.version ?? null) : null
  const liveForAnotherVersion =
    snapshotVersion !== null && liveVersion !== null && liveVersion !== snapshotVersion
  useEffect(() => {
    if (!liveForAnotherVersion || index === null || snapshotVersion === null) return
    if (refetchedFor.current === snapshotVersion) return
    let cancelled = false
    refetchLiveForSnapshot(deps, index, snapshotVersion, { cancelled: () => cancelled }).then(
      (fresh) => {
        if (cancelled) return
        refetchedFor.current = snapshotVersion
        if (fresh === null) return
        setPhase((current) =>
          current.kind === 'ready' && current.menu.snapshot.snapshot.version === snapshotVersion
            ? { kind: 'ready', menu: { ...current.menu, live: fresh } }
            : current,
        )
      },
    )
    return () => {
      cancelled = true
    }
  }, [deps, index, snapshotVersion, liveForAnotherVersion])

  // --- what the guest sees ----------------------------------------------------------------
  const snapshot = phase.kind === 'ready' ? phase.menu.snapshot : null
  const live = phase.kind === 'ready' ? phase.menu.live : null
  // The guest's pick at this venue, from its cookie (only once the venue is known: no flash).
  const remembered = useMemo(
    () =>
      loadedPublicId === null || typeof document === 'undefined'
        ? null
        : readLanguageCookie(document.cookie, loadedPublicId),
    [loadedPublicId],
  )
  const locale: Locale = chooseLocale({
    search,
    browser,
    remembered,
    available: snapshot?.locales.available ?? [],
    menuDefault: snapshot?.locales.default ?? null,
  })
  // The table's shared order (#75), where the page has a table: the guest API's client, and
  // ordering on in the shell's context (the venue's own switch for
  // ordering, in the snapshot's features, still decides).
  // A venue with every table service off is a menu only: its page never asks the guest API.
  const sharedOrder =
    tableToken !== null &&
    SHARED_ORDER_FACES.has(RENDERER.id) &&
    hasTableService(snapshot?.features)

  // --- what the night is measured by (D142) -----------------------------------------------
  // Only the guest's own side of the phone, and only at a table: the menu opened, a dish page
  // opened, a language chosen. The adds, the Sends and the payments are the service write path's
  // own events, recorded where they happen.
  const report = useGuestEvents(tableToken)
  const openedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || tableToken === null || openedFor.current === tableToken) return
    openedFor.current = tableToken
    report({ kind: 'menu.opened' })
  }, [ready, tableToken, report])
  // The template tells the page which dish page is open (a tap, a shared link, back and forward;
  // `onOpenDishChange`): each open the guest makes is reported (not a dish showing again from
  // under a sheet), and the tab is named after the dish while it is open. A template with no dish
  // page reports none. The item is our own node id; a crafted address is dropped by the client's
  // own check, not by the server. Without a table, `report` sends nothing.
  const [openDishId, setOpenDishId] = useState<string | null>(null)
  const onOpenDishChange = useCallback(
    (itemId: string | null, opened: boolean) => {
      setOpenDishId(itemId)
      if (itemId !== null && opened) report({ kind: 'item.opened', itemId })
    },
    [report],
  )
  const view = useMemo(
    () =>
      snapshot === null
        ? null
        : buildViewModel(
            snapshot,
            live,
            buildContext({ locale, now, tableToken, manifest: RENDERER.manifest, sharedOrder }),
          ),
    [snapshot, live, locale, now, tableToken, sharedOrder],
  )
  // The phone's status bar takes the venue's background (#816).
  useVenueThemeColor(view?.theme ?? null)
  // The card form looks as the venue's General does (#258, D130): from the snapshot's view, so the
  // page reads no database (rule 4).
  const cardLook = useMemo(() => {
    if (view === null) return null
    const look = cardFormLookOf(view, plainFontStack)
    // The body font's files, so the card form draws in it (#281); read in the browser only.
    const fontFiles = fontFilesOf(
      typeof document === 'undefined' ? undefined : document,
      view.theme.font,
      fontVariableOfFamily(view.theme.font),
    )
    return fontFiles.length === 0 ? look : { ...look, fontFiles }
  }, [view])
  const services = useTableServices(sharedOrder ? tableToken : null, cardLook, loadedPublicId)

  const switchLanguage = useCallback(
    (next: Locale) => {
      const url = new URL(window.location.href)
      url.searchParams.set('lang', langParam(next))
      window.history.replaceState(null, '', url)
      setSearch(url.search)
      if (loadedPublicId !== null)
        document.cookie = languageCookie(
          loadedPublicId,
          next,
          window.location.protocol === 'https:',
        )
      report({ kind: 'language.chosen', locale: next })
    },
    [report, loadedPublicId],
  )

  // The page around the template is ours (globals.css, `html[data-guest-page]`): templates never
  // style html or body themselves, so the admin's previews of them stay untouched.
  useEffect(() => {
    const root = document.documentElement
    root.dataset.guestPage = ''
    return () => {
      delete root.dataset.guestPage
    }
  }, [])

  const shownLocale = view?.locale ?? locale
  useEffect(() => {
    const root = document.documentElement
    const previous = root.lang
    root.lang = localeToBcp47(shownLocale)
    return () => {
      root.lang = previous
    }
  }, [shownLocale])
  const strings = stringsFor(shownLocale).guest
  // The tab's title (WCAG 2.4.2): the menu's own title once it is loaded, the word "Menu" in the
  // page's language before that or when it fails, and "<dish> · <menu>" while a dish page is open.
  const title = view?.menu.title?.text ?? strings.menu
  const itemsOfView = useMemo(() => (view === null ? null : itemsById(view)), [view])
  const openDishName =
    openDishId === null ? null : (itemsOfView?.get(openDishId)?.name.text ?? null)
  // Said again whenever the load settles: Next.js streams the address's first title in after the
  // page has started, and it may land over this one.
  const settled = phase.kind
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settled` only re-runs the effect
  useEffect(() => {
    document.title = openDishName === null ? title : `${openDishName} · ${title}`
  }, [title, openDishName, settled])
  if (view === null || snapshot === null) {
    if (phase.kind === 'error') {
      const text =
        phase.reason === 'unknown_venue'
          ? { title: strings.notFoundTitle, text: strings.notFoundText }
          : phase.reason === 'not_published'
            ? { title: strings.notPublishedTitle, text: strings.notPublishedText }
            : { title: strings.loadFailedTitle, text: strings.loadFailedText }
      return (
        <MenuNotice
          {...text}
          lang={localeToBcp47(shownLocale)}
          {...(phase.reason === 'unknown_venue'
            ? {}
            : { actionLabel: strings.retry, onAction: () => setAttempt((n) => n + 1) })}
        />
      )
    }
    return <MenuSkeleton label={strings.loading} lang={localeToBcp47(shownLocale)} />
  }

  return (
    <ChosenFace
      entry={RENDERER}
      strings={strings}
      view={view}
      assetBase={CDN_BASE}
      languages={snapshot.locales.available}
      onLanguageChange={switchLanguage}
      tableLabel={tableLabel}
      fontStacks={FONT_STACKS}
      scheme={view.theme.scheme}
      {...(loadedPublicId === null ? {} : { layoutMemory: loadedPublicId })}
      onOpenDishChange={onOpenDishChange}
      {...(songLink === null ? {} : { venueLinks: { songRequests: songLink } })}
      {...(services === undefined ? {} : { services })}
    />
  )
}
