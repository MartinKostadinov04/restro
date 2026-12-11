'use client'

// The DJ's screen (#526; D164, D167, D168, D169; rows 1.7, 1.16, 1.20, 1.21, 1.23): one screen in a
// dark booth, used mid-mix by someone whose hands are busy, so it is measured in taps:
//   - mark a song played: 1 tap on its card; refuse one with a reason: 2 (the menu, the reason);
//   - refuse a greeting and keep the song: 2 (the menu, the one item); mark played a request further
//     down the queue: 2 ("…", then the item); close the door: 1.
// Top to bottom: the door and the night's arithmetic (waiting against played), the greetings
// waiting for his eyes (nothing a guest typed is read aloud until he has seen it, row 1.23), the
// set with no order inside it, the free-standing greetings, then the queue by place — and last, at
// the foot, the music provider's mark once (whenever a song's title is on the screen; D182
// point 6). His work comes before the mark, and the mark is never in his way to it (D107, D123).
//
// The screen keeps what it was given and reads again after every write and every ten seconds, so
// it never keeps a guess. Nothing moves under a thumb: a card leaves only when the read says so.

import { songSourceView } from '@restro/shell'
import { BanIcon, MusicIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { WRAPS } from '@/lib/wrapping'
import {
  answerBackingGreetingAction,
  answerGreetingAction,
  markNotPlayedAction,
  markPlayedAction,
  setDoorAction,
  songQueueAction,
  undoMarkAction,
} from '@/server/songs/actions'
import type { DjRequest, DjView } from '@/server/songs/load'

import {
  type CardActions,
  GreetingCard,
  QueueRow,
  SetCard,
  ToAnswerRow,
  useSongName,
} from './dj-cards'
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

/** The whole page's state while requests are closed (Patterns: "A state of the whole page"). */
function ClosedBanner({ view }: { view: DjView }) {
  const t = useTranslations('songs')
  if (view.requestsOpen) return null
  return (
    <div
      role="status"
      className="flex items-center gap-3 rounded-lg border bg-info/10 p-4"
      data-testid="closed-banner"
    >
      <BanIcon aria-hidden className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-base [overflow-wrap:anywhere]">
        {!view.requestsOn
          ? t('door.off')
          : view.autoStopped
            ? `${t('door.closedBanner')} ${t('door.autoStopped')}`
            : t('door.closedBanner')}
      </p>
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
    played: (request: DjRequest) => {
      const name = songName(request)
      run({
        id: `played:${request.id}`,
        requestIds: [request.id],
        act: () => markPlayedAction({ venueId, songRequestId: request.id }),
        done: t('toasts.played', { song: name }),
        // Row 1.20: a mis-tap undone for about a minute, so the toast lasts as long as the window.
        undoMs: view.undoMs,
        undo: {
          act: () => undoMarkAction({ venueId, songRequestId: request.id }),
          done: t('toasts.undone', { song: name }),
        },
      })
    },
    notPlayed: (request, reason) => {
      run({
        id: `not-played:${request.id}`,
        requestIds: [request.id],
        act: () => markNotPlayedAction({ venueId, songRequestId: request.id, reason }),
        done: t('toasts.notPlayed', { song: songName(request) }),
      })
    },
    answerGreeting: (request, approve) => {
      const tied = request.title !== null
      // A backer's greeting is answered by its own `sb_` id and the asker's by the request's: the
      // two states are never read for each other (D200), and neither action takes the other's id.
      const backingId = request.backingId
      run({
        id: `greeting:${request.id}`,
        requestIds: [request.id],
        act: () =>
          backingId === null
            ? answerGreetingAction({ venueId, songRequestId: request.id, approve })
            : answerBackingGreetingAction({ venueId, songBackingId: backingId, approve }),
        // What a refusal leaves behind is the **song's stage**, not whose greeting it was: a song in
        // the DJ's set stays in it, which is every backer's greeting (D200) and is why the queue's
        // wording would be false there. A greeting with no song at all ends its own request (D169).
        done: approve
          ? t('toAnswer.approvedToast')
          : !tied
            ? t('toAnswer.refusedFreeToast')
            : request.withDj
              ? t('toAnswer.refusedWithDjToast')
              : t('toAnswer.refusedTiedToast'),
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

  const queuedIn =
    view.toAnswer.length + view.set.length + view.greetings.length + view.queue.length
  const hidden = Math.max(0, view.waiting - queuedIn)
  const nothing = queuedIn === 0
  // A title of the provider's is on this screen only where a song is: the set, the queue, and a
  // greeting with a song tied to it. A free-standing greeting carries none, and nor does an untied
  // one waiting to be answered, so neither earns the mark on its own. Rendered at the foot, below.
  const showsTitles =
    view.set.length > 0 ||
    view.queue.length > 0 ||
    view.toAnswer.some((request) => request.title !== null)

  return (
    <div className="space-y-6" data-testid="dj-screen">
      <ClosedBanner view={view} />
      <Door view={view} onToggle={toggleDoor} busy={doorBusy} />

      {nothing ? (
        <Empty data-testid="dj-empty">
          <EmptyHeader>
            <MusicIcon aria-hidden className="size-6 text-muted-foreground" />
            <EmptyTitle>{t('empty.title')}</EmptyTitle>
            <EmptyDescription>
              {view.requestsOpen ? t('empty.open') : t('empty.closed')}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}

      {view.toAnswer.length > 0 ? (
        <Section title={t('toAnswer.title')} testId="to-answer">
          <ul className="space-y-3">
            {view.toAnswer.map((request) => (
              <ToAnswerRow key={request.id} request={request} actions={actions} />
            ))}
          </ul>
        </Section>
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
