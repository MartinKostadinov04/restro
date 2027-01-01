'use client'

// The DJ's cards and rows (#526). Every answer is one of the admin's own patterns (D107, D123,
// `docs/guides/operational-screens.md`):
//   - a card in the set, and a greeting in the tray: "An alert that needs an answer", a list row with
//     its two answer buttons under it. Neither list has an order (row 1.7, D203), so there is no top
//     row, and **every card's answer is filled**, not only the first: filling one would imply a
//     priority the lists deny (the Patterns table's Divergences column says so);
//   - didn't play, and won't read: "A choice that is also the action", a button that opens the
//     options, the pick does it: two taps;
//   - a request further down the queue: "The secondary actions of a row", a "…" menu.
// Tap targets are 48 px (the bar tablet's answer button, D122 §9) and the text is 16 px at the least.
import { ChevronDownIcon, MessageSquareQuoteIcon, MoreHorizontalIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId } from 'react'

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
import { PaymentLooks } from '@/service/payment-look'

/** D167's four reasons, in the order the menu lists them. */
export const DJ_REASONS: readonly DjReason[] = [
  'not_my_set',
  'played_recently',
  'not_for_tonight',
  'not_in_library',
]

/** What a greeting's own "won't read" offers: the two reasons that mean something for words. */
export const GREETING_REASONS: readonly DjReason[] = ['not_my_set', 'not_for_tonight']

/** What each card needs of the screen. */
export interface CardActions {
  readonly venueId: string
  /** Whether a write for this request is still running: its buttons wait. */
  readonly waiting: (id: string) => boolean
  /** Whether this person may mark this request played (a greeting: read out). */
  readonly mayPlay: (request: DjRequest) => boolean
  /** Whether they may answer it "didn't play" (a greeting: won't read). */
  readonly mayRefuse: (request: DjRequest) => boolean
  readonly played: (request: DjRequest) => void
  readonly notPlayed: (request: DjRequest, reason: DjReason) => void
}

/**
 * What a toast calls a song: its name. A song with no title never should happen and reads as the
 * unknown one. A greeting has its own toasts and never asks for a name (D203).
 */
export function useSongName() {
  const t = useTranslations('songs')
  return (request: DjRequest) => request.title ?? t('song.unknown')
}

/** Its card payment needs a look (#1290): the mark and what is true, with no amount and no name. */
function Looks({ request }: { request: DjRequest }) {
  return <PaymentLooks looks={request.looks ?? []} source={null} className="pt-1 text-base" />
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
  playedAria,
  notLabel,
  notAria,
  describedBy,
  actions,
}: {
  request: DjRequest
  reasons: readonly DjReason[]
  playedLabel: string
  /** The said button's accessible name, where the visible word alone does not name its subject. */
  playedAria?: string
  notLabel: string
  notAria: string
  /** The id of the words the pair answers: both buttons are described by them. */
  describedBy?: string
  actions: CardActions
}) {
  const t = useTranslations('songs')
  const waiting = actions.waiting(request.id)
  const play = actions.mayPlay(request)
  const refuse = actions.mayRefuse(request)
  if (!play && !refuse) return null
  return (
    <div className="flex flex-wrap gap-2">
      {play ? (
        <Button
          type="button"
          className={`${WRAPS} min-w-32 flex-1 text-base`}
          disabled={waiting}
          {...(playedAria === undefined ? {} : { 'aria-label': playedAria })}
          {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
          data-testid="card-played"
          onClick={() => actions.played(request)}
        >
          {playedLabel}
        </Button>
      ) : null}
      {refuse ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className={`${WRAPS} min-w-32 flex-1 text-base`}
              disabled={waiting}
              aria-label={notAria}
              {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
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
      ) : null}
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
        <Looks request={request} />
      </div>
      {/*
        No greeting's words stand on a song's card (D203): a greeting is its own order with its own
        card in the tray, and the DJ answers each on the card it belongs to.
      */}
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

/**
 * One greeting in the tray (D203): its words, the song it asks to be read with where the guest
 * named one, and the two marks — read out, which takes its money, or won't read, which lets the
 * money go. The song is a request to the DJ: it holds nothing back, and it is marked on its own
 * card in the set or the queue.
 */
export function GreetingCard({ request, actions }: { request: DjRequest; actions: CardActions }) {
  const t = useTranslations('songs')
  const attached = request.attachedTo
  const wordsId = useId()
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
          {attached === null ? null : (
            <p
              className="text-lg font-semibold [overflow-wrap:anywhere]"
              data-testid="greeting-with"
            >
              {t('greetings.withSong', { song: attached.title ?? t('song.unknown') })}
            </p>
          )}
          {request.greetingText === null ? null : (
            <GreetingText text={request.greetingText} id={wordsId} />
          )}
          <Meta request={request} />
          <Looks request={request} />
        </div>
      </div>
      <PlayedAndNot
        request={request}
        reasons={GREETING_REASONS}
        playedLabel={t('greetings.read')}
        playedAria={t('greetings.readFor')}
        notLabel={t('greetings.notRead')}
        notAria={t('greetings.notReadFor')}
        {...(request.greetingText === null ? {} : { describedBy: wordsId })}
        actions={actions}
      />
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
        <Looks request={request} />
      </div>
      {actions.mayPlay(request) ? (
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
      ) : null}
    </li>
  )
}
