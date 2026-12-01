'use client'

// The guest's song page `/m/<organisation>/<venue>/songs` (#524; D170: a venue-level address, for the
// menu's own link and for a code on the club's screens). Like the booking page it is a static shell
// over the published files (rule 4): the organisation's index finds the venue and its ids, the
// menu's snapshot gives the language and the card form's look. It asks the server only for what the
// venue takes and his own requests (`/api/songs`), and searches through the one server action.
//
// The screen's words come from the app's message files, handed in by the server page for both
// languages (the page never ships the admin's messages).

import { type Locale, localeToBcp47, type MenuSnapshot } from '@restro/core'
import { stringsFor } from '@restro/shell'
import { createTranslator } from 'next-intl'
import { useEffect, useMemo, useState } from 'react'

import { MenuNotice, MenuSkeleton } from '@/faces/notices'
import { cleanAddressBar } from '../../connectors/card-forms'
import { CDN_BASE } from '../../guest/cdn'
import { chooseLocale } from '../../guest/context'
import {
  type GuestAddress,
  GuestLoadError,
  type LoadDeps,
  type LoadFailure,
  loadPointer,
  loadSnapshot,
  resolveGuestAddress,
} from '../../guest/load'
import { cardLookFor } from './look'
import { SongsScreen, type SongText } from './songs-screen'
import { useSongs } from './use-songs'

/** The screen's words in both languages (the message files' `songGuest`). */
export interface SongMessages {
  readonly en: Record<string, unknown>
  readonly bg: Record<string, unknown>
}

interface Loaded {
  readonly organizationId: string
  readonly venueId: string
  readonly snapshot: MenuSnapshot
}

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly reason: LoadFailure }
  | { readonly kind: 'ready'; readonly loaded: Loaded }

async function load(deps: LoadDeps, address: GuestAddress): Promise<Loaded> {
  const resolved = await resolveGuestAddress(deps, address)
  const snapshot = await loadPointer(deps, resolved.index).then((pointer) =>
    loadSnapshot(deps, pointer),
  )
  return { organizationId: resolved.organizationId, venueId: resolved.index.venue_id, snapshot }
}

export function SongsPage({
  address,
  messages,
}: {
  readonly address: GuestAddress
  readonly messages: SongMessages
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [search, setSearch] = useState('')
  const [browser, setBrowser] = useState<readonly string[]>([])
  const deps = useMemo<LoadDeps>(() => ({ fetch: (url) => fetch(url), base: CDN_BASE }), [])
  const { organization, venue } = address

  useEffect(() => {
    setSearch(window.location.search)
    setBrowser(navigator.languages?.length > 0 ? navigator.languages : [navigator.language])
    // A guest back from his bank's check: the provider's values come out of the address first.
    cleanAddressBar(window.location, window.history)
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
  const snapshot = loaded?.snapshot ?? null
  const locale: Locale = chooseLocale({
    search,
    browser,
    remembered: null,
    available: snapshot?.locales.available ?? [],
    menuDefault: snapshot?.locales.default ?? null,
  })
  const lang = localeToBcp47(locale)
  const english = lang.startsWith('en')

  const t = useMemo<SongText>(() => {
    const translator = createTranslator({
      locale: english ? 'en' : 'bg',
      messages: { songGuest: english ? messages.en : messages.bg },
      namespace: 'songGuest',
    })
    return (key, values) =>
      (translator as unknown as (key: string, values?: Record<string, string | number>) => string)(
        key,
        values,
      )
  }, [english, messages])

  const look = useMemo(
    () => (snapshot === null ? null : cardLookFor(snapshot, locale)),
    [snapshot, locale],
  )

  const songs = useSongs(
    loaded === null ? null : { organization: loaded.organizationId, venue: loaded.venueId },
  )

  useEffect(() => {
    const root = document.documentElement
    root.dataset.guestPage = ''
    return () => {
      delete root.dataset.guestPage
    }
  }, [])
  const title = t('title')
  useEffect(() => {
    document.documentElement.lang = lang
    document.title = title
  }, [lang, title])

  const guest = stringsFor(locale).guest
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
  if (loaded === null) return <MenuSkeleton label={guest.loading} lang={lang} />
  return <SongsScreen songs={songs} t={t} locale={locale} look={look} />
}
