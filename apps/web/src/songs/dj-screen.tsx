'use client'

// The DJ's screen (#526; D164, D167, D168, D169, D203; rows 1.7, 1.16, 1.20, 1.21, 1.23): one
// screen in a dark booth, used mid-mix by someone whose hands are busy, so it is measured in taps:
//   - mark a song played, or a greeting read out: 1 tap on its card; refuse either with a reason: 2
//     (the menu, the reason); mark played a request further down the queue: 2 ("…", then the item);
//     close the door: 1.
// Top to bottom: the door and the night's arithmetic (waiting against played), the set with no order
// inside it, the tray of greetings waiting to be read (nothing a guest typed is read aloud until the
// DJ has seen it, row 1.23), then the queue by place — and last, at the foot, the music provider's
// mark once (whenever a song's title is on the screen; D182 point 6). Their work comes before the
// mark, and the mark is never in their way to it (D107, D123).
//
// The screen keeps what it was given and reads again after every write and every ten seconds, so
// it never keeps a guess. Nothing moves under a thumb: a card leaves only when the read says so.

import { songSourceView } from '@restro/shell'
import { BanIcon, MusicIcon } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { WRAPS } from '@/lib/wrapping'
import {
  markNotPlayedAction,
  markPlayedAction,
  setDoorAction,
  songQueueAction,
  undoMarkAction,
} from '@/server/songs/actions'
import type { DjRequest, DjView } from '@/server/songs/load'
import { PayingFlag } from '@/service/paying-flag'

import { type CardActions, GreetingCard, QueueRow, SetCard, useSongName } from './dj-cards'
import { useDjRun } from './use-dj-run'

/** How often the night is read again while the screen is open. */
const REFRESH_MS = 10_000

/** A section of the screen: its heading, and its list. */
function Section({
  title,
  testId,
  children,
}: {
  title: string
  testId: string
  children: React.ReactNode
}) {
  return (
    <section className="space-y-3" data-testid={testId}>
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  )
}

/**
 * The door to new requests, with the night's arithmetic on the thing the DJ is about to tap
 * (row 1.16: closing is informed). The numbers are the control's own meta line, not a tile or a
 * banner of their own. A role that may not work the door reads the state and sees no button, never
 * a disabled one.
 */
function Door({ view, onToggle, busy }: { view: DjView; onToggle: () => void; busy: boolean }) {
  const t = useTranslations('songs')
  return (
    <div className="flex flex-wrap items-center justify-between gap-3" data-testid="door">
      <div className="min-w-0 space-y-0.5">
        {view.requestsOpen ? <p className="text-lg font-semibold">{t('door.stateOpen')}</p> : null}
        <p className="text-base text-muted-foreground" aria-live="polite" data-testid="door-meta">
          {t('door.meta', { waiting: view.waiting, played: view.played })}
        </p>
      </div>
      {view.mayDoor ? (
        <Button
          type="button"
          variant={view.requestsOpen ? 'outline' : 'default'}
          className={`${WRAPS} min-w-40 text-base`}
          disabled={busy}
          data-testid="door-toggle"
          onClick={onToggle}
        >
          {view.requestsOpen ? t('door.close') : t('door.open')}
        </Button>
      ) : null}
    </div>
  )
}

/**
 * The music provider's mark, once for the screen, never on a row (D182 point 6: a brand feature
 * wherever its content is shown, linked out). It sits at the foot of the screen, after the queue and
 * outside every section. Outside every section because each section renders only when it holds
 * something: inside the queue it would vanish on a night whose queue is empty but whose set holds
 * titles. At the foot rather than under the door because this is an operational screen and the DJ's
 * work comes first (D107, D123) — and because the guidelines place the mark "next to the location
 * where the API implementation appears on the page", which is the queue, the screen's main list of
 * the provider's titles, immediately above it. The artwork comes from the shell's own pair
 * (`src` is the file for a light page, `srcDark` for a dark one; the file names say the opposite, on
 * purpose). The admin's dark mode is the `.dark` class, so the two images swap by it.
 */
function ProviderMark() {
  const t = useTranslations('songs')
  const source = songSourceView()
  const alt = t('sourceMarkAlt')
  const { width, height } = source.mark
  return (
    <div className="pt-2" data-testid="song-source-mark-block">
      <a
        href={source.markHref}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="song-source-mark"
        className="inline-block"
      >
        <img
          alt={alt}
          width={width}
          height={height}
          src={source.mark.src}
          className="block h-auto dark:hidden"
        />
        <img
          alt={alt}
          width={width}
          height={height}
          src={source.mark.srcDark}
          className="hidden h-auto dark:block"
        />
      </a>
    </div>
  )
}

/**
 * The whole page's state while requests are closed (Patterns: "A state of the whole page") or
 * switched off. The switch leaves an open door open, so off is said whatever the door says.
 */
function ClosedBanner({ venueId, view }: { venueId: string; view: DjView }) {
  const t = useTranslations('songs')
  if (view.requestsOpen && view.requestsOn) return null
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-lg border bg-info/10 p-4"
      data-testid="closed-banner"
    >
      <BanIcon aria-hidden className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 basis-48 text-base [overflow-wrap:anywhere]">
        {!view.requestsOn
          ? t(view.mayChangeSetting ? 'door.off' : 'door.offAsk')
          : view.autoStopped
            ? `${t('door.closedBanner')} ${t('door.autoStopped')}`
            : t('door.closedBanner')}
      </p>
      {!view.requestsOn && view.mayChangeSetting ? (
        <Link
          href={`/venues/${venueId}/songs/settings`}
          className="tap-area underline underline-offset-4"
        >
          {t('door.offLink')}
        </Link>
      ) : null}
    </div>
  )
}

export function DjScreen({ venueId, initial }: { venueId: string; initial: DjView }) {
  const t = useTranslations('songs')
  const songName = useSongName()
  const [view, setView] = useState<DjView>(initial)
  // A read that comes back after a newer one started is dropped: the screen never goes backwards.
  const latest = useRef(0)

  const read = useCallback(async () => {
    latest.current += 1
    const mine = latest.current
    try {
      const answer = await songQueueAction({ venueId })
      if (mine !== latest.current) return
      if (answer.ok) {
        setView(answer.view)
        toast.dismiss('refresh')
      } else {
        toast.error(t('refreshFailed'), { id: 'refresh', closeButton: true })
      }
    } catch {
      if (mine === latest.current) {
        toast.error(t('refreshFailed'), { id: 'refresh', closeButton: true })
      }
    }
  }, [t, venueId])

  useEffect(() => {
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') void read()
    }, REFRESH_MS)
    return () => clearInterval(tick)
  }, [read])

  const { run, waiting } = useDjRun(() => void read())

  const actions: CardActions = {
    venueId,
    waiting: (id) => waiting.has(id),
    mayPlay: ({ kind }) => (kind === 'greeting' ? view.mayGreet : view.mayPlay),
    mayRefuse: ({ kind }) => (kind === 'greeting' ? view.mayGreet : view.mayRefuse),
    played: (request: DjRequest) => {
      const greeting = request.kind === 'greeting'
      const name = songName(request)
      run({
        id: `played:${request.id}`,
        requestIds: [request.id],
        act: () => markPlayedAction({ venueId, songRequestId: request.id }),
        done: greeting ? t('toasts.greetingRead') : t('toasts.played', { song: name }),
        // Row 1.20: a mis-tap undone for about a minute, so the toast lasts as long as the window.
        undoMs: view.undoMs,
        undo: {
          act: () => undoMarkAction({ venueId, songRequestId: request.id }),
          // An undo can end the request instead (its hold is gone), which the answer says (#1214).
          done: (details) => {
            const ended = details.status === 'released'
            if (greeting) {
              return t(ended ? 'toasts.greetingUndoneReleased' : 'toasts.greetingUndone')
            }
            return t(ended ? 'toasts.undoneReleased' : 'toasts.undone', { song: name })
          },
        },
      })
    },
    notPlayed: (request, reason) => {
      run({
        id: `not-played:${request.id}`,
        requestIds: [request.id],
        act: () => markNotPlayedAction({ venueId, songRequestId: request.id, reason }),
        // Worded from what the command did: money is only 'released' when the mark let some go, read
        // from its answer and never from the row's free flag. A song asked free, with the DJ, and
        // then backed with money keeps the flag set while it holds money (#1088).
        done: (details) => {
          const money = typeof details.released === 'number' && details.released > 0
          if (request.kind === 'greeting') {
            return t(money ? 'toasts.greetingNotRead' : 'toasts.greetingNotReadFree')
          }
          return t(money ? 'toasts.notPlayed' : 'toasts.notPlayedFree', { song: songName(request) })
        },
      })
    },
  }

  const doorBusy = waiting.has('door')
  const toggleDoor = () => {
    const open = !view.requestsOpen
    run({
      id: 'door',
      requestIds: ['door'],
      act: () => setDoorAction({ venueId, open }),
      done: open ? t('door.openedToast') : t('door.closedToast'),
      // A single reversible write: it saves at once and the toast's Undo is the opposite write.
      undo: {
        act: () => setDoorAction({ venueId, open: !open }),
        done: open ? t('door.closedToast') : t('door.openedToast'),
      },
    })
  }

  // The night's figure counts songs alone, waiting or with the DJ, as the read does: a greeting is
  // its own order in its own tray and is in neither number (D203). So what the queue does not show
  // is measured against the songs on the screen, and a tray full of greetings never hides a song.
  const songsOnScreen = view.set.length + view.queue.length
  const hidden = Math.max(0, view.waiting - songsOnScreen)
  const nothing = songsOnScreen + view.greetings.length === 0
  // A title of the provider's is on this screen only where a song is: the set, the queue, and a
  // greeting that names the song it asks to be read with (D203). A greeting on its own carries
  // none and does not earn the mark by itself. Rendered at the foot, below.
  const showsTitles =
    view.set.length > 0 ||
    view.queue.length > 0 ||
    view.greetings.some((request) => request.attachedTo !== null)

  return (
    <div className="space-y-6" data-testid="dj-screen">
      {view.flag === undefined ? null : <PayingFlag venueId={venueId} {...view.flag} />}
      <ClosedBanner venueId={venueId} view={view} />
      <Door view={view} onToggle={toggleDoor} busy={doorBusy} />

      {nothing ? (
        <Empty data-testid="dj-empty">
          <EmptyHeader>
            <MusicIcon aria-hidden className="size-6 text-muted-foreground" />
            <EmptyTitle>{t('empty.title')}</EmptyTitle>
            {/* Neither line is true while requests are switched off: no guest can ask. */}
            {view.requestsOn ? (
              <EmptyDescription>
                {view.requestsOpen ? t('empty.open') : t('empty.closed')}
              </EmptyDescription>
            ) : null}
          </EmptyHeader>
        </Empty>
      ) : null}

      {view.set.length > 0 ? (
        <Section title={t('set.title')} testId="set">
          <ul className="space-y-3">
            {view.set.map((request) => (
              <SetCard key={request.id} request={request} actions={actions} />
            ))}
          </ul>
        </Section>
      ) : null}

      {view.greetings.length > 0 ? (
        <Section title={t('greetings.title')} testId="greetings">
          <ul className="space-y-3">
            {view.greetings.map((request) => (
              <GreetingCard key={request.id} request={request} actions={actions} />
            ))}
          </ul>
        </Section>
      ) : null}

      {view.queue.length > 0 ? (
        <Section title={t('queue.title')} testId="queue">
          <ol>
            {view.queue.map((request, index) => (
              <QueueRow key={request.id} request={request} place={index + 1} actions={actions} />
            ))}
          </ol>
          {hidden > 0 ? (
            <p className="text-base text-muted-foreground" data-testid="queue-more">
              {t('queue.more', { count: hidden })}
            </p>
          ) : null}
        </Section>
      ) : null}

      {showsTitles ? <ProviderMark /> : null}
    </div>
  )
}
