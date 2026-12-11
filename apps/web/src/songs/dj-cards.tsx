'use client'

// The DJ's cards and rows (#526). Every answer is one of the admin's own patterns (D107, D123,
// `docs/guides/operational-screens.md`):
//   - a card in the set, and a greeting to check: "An alert that needs an answer", a list row with its
//     one or two answer buttons under it. The set has no order (row 1.7), so there is no top row, and
//     **every card's answer is filled**, not only the first: filling one would imply a priority the
//     set denies (the Patterns table's Divergences column says so);
//   - didn't play, and refusing a greeting: "A choice that is also the action", a button that opens
//     the options, the pick does it: two taps;
//   - a request further down the queue: "The secondary actions of a row", a "…" menu.
// Tap targets are 48 px (the bar tablet's answer button, D122 §9) and the text is 16 px at the least.
import { ChevronDownIcon, MessageSquareQuoteIcon, MoreHorizontalIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { WRAPS } from '@/lib/wrapping'
import type { DjRequest } from '@/server/songs/load'
import type { DjReason } from '@/server/songs/write'

/** D167's four reasons, in the order the menu lists them. */
export const DJ_REASONS: readonly DjReason[] = [
  'not_my_set',
  'played_recently',
  'not_for_tonight',
  'not_in_library',
]

/** What a greeting's own "won't read" offers: the two reasons that mean something for words. */
const GREETING_REASONS: readonly DjReason[] = ['not_my_set', 'not_for_tonight']

/** What each card needs of the screen. */
export interface CardActions {
  readonly venueId: string
  /** Whether a write for this request is still running: its buttons wait. */
  readonly waiting: (id: string) => boolean
  readonly played: (request: DjRequest) => void
  readonly notPlayed: (request: DjRequest, reason: DjReason) => void
  readonly answerGreeting: (request: DjRequest, approve: boolean) => void
}

/** The song's name, or the plain word where a row carries none (it never should). */
export function useSongName() {
  const t = useTranslations('songs')
  return (request: DjRequest) => request.title ?? t('song.unknown')
}

/** The line under a title: the artist, the guests behind it, free, and the name a guest chose. */
function Meta({ request }: { request: DjRequest }) {
  const t = useTranslations('songs')
  const parts = [
    request.artist,
    request.supporters > 1 ? t('set.guests', { count: request.supporters }) : null,
    request.isFree ? t('set.free') : null,
    request.guestName === null ? null : t('set.from', { name: request.guestName }),
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return null
  return (
    <p className="text-base text-muted-foreground [overflow-wrap:anywhere]">{parts.join(' · ')}</p>
  )
}

/** The words a guest wrote, shown before they are read (D167's condition). */
function GreetingText({ text, id }: { text: string; id?: string }) {
  const t = useTranslations('songs')
  return (
    <p
      {...(id === undefined ? {} : { id })}
      className="rounded-md bg-muted px-3 py-2 text-base [overflow-wrap:anywhere]"
      data-testid="greeting-text"
    >
      {t('set.greeting', { text })}
    </p>
  )
}

/** A filled answer and an outlined button that opens the options of "didn't play". */
function PlayedAndNot({
  request,
  reasons,
  playedLabel,
  notLabel,
  notAria,
  actions,
}: {
  request: DjRequest
  reasons: readonly DjReason[]
  playedLabel: string
  notLabel: string
  notAria: string
  actions: CardActions
}) {
  const t = useTranslations('songs')
  const waiting = actions.waiting(request.id)
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        className={`${WRAPS} min-w-32 flex-1 text-base`}
        disabled={waiting}
        data-testid="card-played"
        onClick={() => actions.played(request)}
      >
        {playedLabel}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            className={`${WRAPS} min-w-32 flex-1 text-base`}
            disabled={waiting}
            aria-label={notAria}
            data-testid="card-not-played"
          >
            {notLabel}
            <ChevronDownIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56">
          {reasons.map((reason) => (
            <DropdownMenuItem
              key={reason}
              className="min-h-12 text-base"
              data-testid={`reason-${reason}`}
              onSelect={() => actions.notPlayed(request, reason)}
            >
              {t(`reasons.${reason}`)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** One song with the DJ: its title, who is behind it, its greeting, and its two answers. */
export function SetCard({ request, actions }: { request: DjRequest; actions: CardActions }) {
  const t = useTranslations('songs')
  const name = useSongName()(request)
  return (
    <li
      className="space-y-3 rounded-lg border p-4"
      data-testid="set-card"
      data-request-id={request.id}
    >
      <div className="min-w-0 space-y-1">
        <p className="text-lg font-semibold [overflow-wrap:anywhere]">{name}</p>
        <Meta request={request} />
      </div>
      {request.greetingText === null ? null : <GreetingText text={request.greetingText} />}
      {/*
        Each greeting on this song gets its own line: the asker's above, and then one for every
        greeting a backer bought and the DJ approved (D200). Two greetings may stand on one song and
        the DJ reads them both, so neither is folded into the other and neither is numbered or
        marked by whose it is — the DJ answers words, and does not need to know whose they are.
      */}
      {request.backingGreetings.map((text, index) => (
        <GreetingText key={`${request.id}:${String(index)}`} text={text} />
      ))}
      <PlayedAndNot
        request={request}
        reasons={DJ_REASONS}
        playedLabel={t('set.played')}
        notLabel={t('set.notPlayed')}
        notAria={t('set.notPlayedFor', { song: name })}
        actions={actions}
      />
    </li>
  )
}

/** A free-standing greeting with the DJ: its words, read out or not. */
export function GreetingCard({ request, actions }: { request: DjRequest; actions: CardActions }) {
  const t = useTranslations('songs')
  return (
    <li
      className="space-y-3 rounded-lg border p-4"
      data-testid="greeting-card"
      data-request-id={request.id}
    >
      <div className="flex items-start gap-3">
        <MessageSquareQuoteIcon
          aria-hidden
          className="mt-1 size-5 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1 space-y-1">
          {request.greetingText === null ? null : <GreetingText text={request.greetingText} />}
          <Meta request={request} />
        </div>
      </div>
      <PlayedAndNot
        request={request}
        reasons={GREETING_REASONS}
        playedLabel={t('greetings.read')}
        notLabel={t('greetings.notRead')}
        notAria={t('greetings.notReadFor')}
        actions={actions}
      />
    </li>
  )
}

/** A greeting waiting for the DJ's eyes: approve it, or refuse it (a song, if any, stays). */
export function ToAnswerRow({ request, actions }: { request: DjRequest; actions: CardActions }) {
  const t = useTranslations('songs')
  const name = useSongName()(request)
  const tied = request.title !== null
  const waiting = actions.waiting(request.id)
  // Two greetings can stand on one song — the asker's and a backer's (D200) — and then two items
  // carry the same heading. So each item's buttons are described by that item's **own words**, which
  // is what tells them apart for a screen reader: "Approve greeting" twice under one song would not.
  const wordsId = `${request.id}:words`
  const describe = request.greetingText === null ? {} : { 'aria-describedby': wordsId }
  return (
    <li
      className="space-y-3 rounded-lg border p-4"
      data-testid="to-answer-row"
      data-request-id={request.id}
    >
      <div className="flex items-start gap-3">
        <MessageSquareQuoteIcon
          aria-hidden
          className="mt-1 size-5 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-lg font-semibold [overflow-wrap:anywhere]">
            {tied ? t('toAnswer.tied', { song: name }) : t('toAnswer.free')}
          </p>
          <Meta request={{ ...request, artist: null }} />
          {request.greetingText === null ? null : (
            <GreetingText text={request.greetingText} id={wordsId} />
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className={`${WRAPS} min-w-32 flex-1 text-base`}
          disabled={waiting}
          data-testid="greeting-approve"
          {...describe}
          onClick={() => actions.answerGreeting(request, true)}
        >
          {t('toAnswer.approve')}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className={`${WRAPS} min-w-32 flex-1 text-base`}
              disabled={waiting}
              data-testid="greeting-refuse"
              {...describe}
            >
              {t('toAnswer.refuse')}
              <ChevronDownIcon aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            <DropdownMenuItem
              className="min-h-12 text-base"
              data-testid="greeting-refuse-confirm"
              onSelect={() => actions.answerGreeting(request, false)}
            >
              {tied ? t('toAnswer.refuseTied') : t('toAnswer.refuseFree')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  )
}

/** One request in the queue behind the set: its place, and "…" for the secondary action. */
export function QueueRow({
  request,
  place,
  actions,
}: {
  request: DjRequest
  place: number
  actions: CardActions
}) {
  const t = useTranslations('songs')
  const name = useSongName()(request)
  return (
    <li
      className="flex items-start gap-3 border-b py-3 last:border-b-0"
      data-testid="queue-row"
      data-request-id={request.id}
    >
      <span aria-hidden className="w-8 shrink-0 pt-0.5 text-right text-base text-muted-foreground">
        {place}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-base font-medium [overflow-wrap:anywhere]">{name}</p>
        <Meta request={request} />
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0"
            disabled={actions.waiting(request.id)}
            aria-label={t('queue.actions', { song: name })}
            data-testid="queue-menu"
          >
            <MoreHorizontalIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56">
          <DropdownMenuItem
            className="min-h-12 text-base"
            data-testid="queue-mark-played"
            onSelect={() => actions.played(request)}
          >
            {t('queue.markPlayed')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}
