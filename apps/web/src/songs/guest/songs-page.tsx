'use client'

// The guest's song page `/m/<organisation>/<venue>/songs` (#524; D170: a venue-level address, for
// the menu's own link and for a code on the club's screens). Like the booking page it is a static
// shell over the published files (rule 4): the organisation's index finds the venue and its ids, the
// menu's snapshot gives the venue's Style and language. The renderer draws the screen (D105, D128);
// a renderer with no song screen shows "no song requests here".
//
// The host keeps what the screen must not decide (D72): it asks the server what the venue takes and
// his own requests (`/api/songs`), sends the ask and the withdrawal, follows the card step by its
// handle and mounts the provider's card form into the slot the screen gives, only through
// `apps/web/src/connectors/` (D127). The screen shows a request only once the server's own read
// says it is his. The search is the one server action. The page corrects the address bar to the
// current names, as the menu page does. The venue's own privacy notice, when it gave one, comes
// from its booking file and is linked beside Restro's two notices (#1136).

import { guestSongsPath, type Locale, localeToBcp47, type MenuSnapshot } from '@restro/core'
import {
  buildViewModel,
  type SongsHostProps,
  songStringsFor,
  stringsFor,
  type VenueLegal,
} from '@restro/shell'
import { type ComponentType, useEffect, useMemo, useState } from 'react'

import { MenuNotice, MenuSkeleton } from '@/faces/notices'
import { faceEntry, songsLoader } from '@/faces/registry'
import { FONT_STACKS } from '@/fonts'
import { cleanAddressBar } from '../../connectors/card-forms'
import { CDN_BASE } from '../../guest/cdn'
import { buildContext, chooseLocale } from '../../guest/context'
import {
  type GuestAddress,
  GuestLoadError,
  type LoadDeps,
  type LoadFailure,
  loadPointer,
  loadSnapshot,
  loadVenuePrivacyUrl,
  resolveGuestAddress,
} from '../../guest/load'
import { useVenueThemeColor } from '../../guest/theme-color'
import { cardLookFor } from './look'
import { useSongPayForm } from './use-song-pay-form'
import { useSongs } from './use-songs'

/** The one face (D128). */
const RENDERER = faceEntry(null)

interface Loaded {
  readonly organizationId: string
  readonly venueId: string
  readonly canonical: GuestAddress
  readonly snapshot: MenuSnapshot
  /** The venue's public code and its own privacy notice (#1136). */
  readonly legal: VenueLegal
}

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly reason: LoadFailure }
  | { readonly kind: 'ready'; readonly loaded: Loaded }

async function load(deps: LoadDeps, address: GuestAddress): Promise<Loaded> {
  const resolved = await resolveGuestAddress(deps, address)
  const [snapshot, privacyUrl] = await Promise.all([
    loadPointer(deps, resolved.index).then((pointer) => loadSnapshot(deps, pointer)),
    loadVenuePrivacyUrl(deps, resolved.index.venue_id),
  ])
  return {
    organizationId: resolved.organizationId,
    venueId: resolved.index.venue_id,
    canonical: resolved.canonical,
    snapshot,
    legal: { venue: resolved.publicId, privacyUrl },
  }
}

export function SongsPage({ address }: { readonly address: GuestAddress }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [search, setSearch] = useState('')
  const [browser, setBrowser] = useState<readonly string[]>([])
  const [now] = useState(() => new Date())
  const [Screen, setScreen] = useState<ComponentType<SongsHostProps> | null | undefined>(undefined)
  const deps = useMemo<LoadDeps>(() => ({ fetch: (url) => fetch(url), base: CDN_BASE }), [])
  const { organization, venue } = address

  useEffect(() => {
    setSearch(window.location.search)
    setBrowser(navigator.languages?.length > 0 ? navigator.languages : [navigator.language])
    // A guest back from his bank's check: the provider's values come out of the address first.
    cleanAddressBar(window.location, window.history)
  }, [])

  // The renderer's song screen, or null for a renderer that has none.
  useEffect(() => {
    let cancelled = false
    const loader = songsLoader(RENDERER.id)
    if (loader === undefined) {
      setScreen(null)
      return
    }
    loader().then(
      (component) => {
        if (!cancelled) setScreen(() => component)
      },
      () => {
        if (!cancelled) setPhase({ kind: 'error', reason: 'failed' })
      },
    )
    return () => {
      cancelled = true
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only re-runs the load
  useEffect(() => {
    let cancelled = false
    setPhase({ kind: 'loading' })
    load(deps, { organization, venue }).then(
      (loaded) => {
        if (!cancelled) setPhase({ kind: 'ready', loaded })
      },
      (error: unknown) => {
        const reason = error instanceof GuestLoadError ? error.reason : 'failed'
        if (!cancelled) setPhase({ kind: 'error', reason })
      },
    )
    return () => {
      cancelled = true
    }
  }, [deps, organization, venue, attempt])

  const loaded = phase.kind === 'ready' ? phase.loaded : null

  // The address corrects itself to the current names (D84), with no redirect.
  const canonicalOrganization = loaded?.canonical.organization ?? null
  const canonicalVenue = loaded?.canonical.venue ?? null
  useEffect(() => {
    if (canonicalOrganization === null || canonicalVenue === null) return
    const canonical = guestSongsPath({
      organization: canonicalOrganization,
      venue: canonicalVenue,
    })
    if (window.location.pathname === canonical) return
    const url = new URL(window.location.href)
    url.pathname = canonical
    window.history.replaceState(null, '', url)
  }, [canonicalOrganization, canonicalVenue])

  const snapshot = loaded?.snapshot ?? null
  const locale: Locale = chooseLocale({
    search,
    browser,
    remembered: null,
    available: snapshot?.locales.available ?? [],
    menuDefault: snapshot?.locales.default ?? null,
  })
  const view = useMemo(
    () =>
      snapshot === null
        ? null
        : buildViewModel(
            snapshot,
            null,
            buildContext({ locale, now, tableToken: null, manifest: RENDERER.manifest }),
          ),
    [snapshot, locale, now],
  )
  // The phone's status bar takes the venue's background (#816).
  useVenueThemeColor(view?.theme ?? null)
  const look = useMemo(
    () => (snapshot === null ? null : cardLookFor(snapshot, locale)),
    [snapshot, locale],
  )

  const songs = useSongs(
    loaded === null ? null : { organization: loaded.organizationId, venue: loaded.venueId },
  )
  const payForm = useSongPayForm(songs, look)

  // The page around the template is ours, as on the menu page (globals.css).
  useEffect(() => {
    const root = document.documentElement
    root.dataset.guestPage = ''
    return () => {
      delete root.dataset.guestPage
    }
  }, [])

  const shownLocale = view?.locale ?? locale
  const lang = localeToBcp47(shownLocale)
  const guest = stringsFor(shownLocale).guest
  const words = songStringsFor(shownLocale)
  useEffect(() => {
    document.documentElement.lang = lang
    document.title = words.title
  }, [lang, words.title])

  if (phase.kind === 'error') {
    const text =
      phase.reason === 'unknown_venue'
        ? { title: guest.notFoundTitle, text: guest.notFoundText }
        : phase.reason === 'not_published'
          ? { title: guest.notPublishedTitle, text: guest.notPublishedText }
          : { title: guest.loadFailedTitle, text: guest.loadFailedText }
    return (
      <MenuNotice
        {...text}
        lang={lang}
        {...(phase.reason === 'unknown_venue'
          ? {}
          : { actionLabel: guest.retry, onAction: () => setAttempt((n) => n + 1) })}
      />
    )
  }
  if (Screen === null) {
    return <MenuNotice title={words.unavailable.title} text={words.unavailable.text} lang={lang} />
  }
  if (view === null || Screen === undefined || loaded === null) {
    return <MenuSkeleton label={guest.loading} lang={lang} />
  }
  const { cardReturned: _returned, markRedirect: _redirect, ...bound } = songs
  return (
    <Screen
      view={view}
      songs={{ ...bound, ...(payForm === undefined ? {} : { payForm }) }}
      assetBase={CDN_BASE}
      fontStacks={FONT_STACKS}
      scheme={view.theme.scheme}
      legal={loaded.legal}
    />
  )
}
