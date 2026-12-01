'use client'

// The guest's song screen (#524; D162, D163, D165, D170, D182): find a song, decide, wait.
//
// **One price, shown before he commits** (D162): the decision names the price, the optional
// greeting's own price, and the total, in the same breath as the button. **The hold wording**
// (row 1.22) stands at three points, in the flow and not in small print: where he decides, on the
// waiting screen, and in the release message. **No time estimate, ever** (D165): the waiting screen
// says a place (a fact) or "with the DJ now", and nothing that is a time; the one number of minutes
// on the screen is the venue's own release rule, inside the hold wording.
//
// **No local success (D72):** a request is drawn only from the server's own read of his requests.
// **No table** (D170): nothing here asks for one.
//
// The music provider's brand mark, its link and its terms' link stand with the results
// (`SongSource`, D182 point 6); they are drawn whenever the search is.

import { formatMoney, localeToBcp47 } from '@restro/core'
import {
  type Locale,
  type SongGuestRequest,
  type SongsState,
  songMoneyWord,
  songStage,
  stringsFor,
} from '@restro/shell'
import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import type { CardFormLook } from '@/connectors/card-form-types'
import { SongCardForm } from './song-card-form'
import { SongSource } from './song-source'
import { MIN_LETTERS, type Songs } from './use-songs'

/** One of the screen's words, with its values. */
export type SongText = (key: string, values?: Record<string, string | number>) => string

type Currency = Parameters<typeof formatMoney>[1]

const money = (minor: number, currency: string, locale: Locale): string =>
  formatMoney(minor, currency as Currency, locale)

/** The hold's wording (row 1.22): the same sentence where he decides and while he waits. */
function HoldRule({ t, minutes }: { t: SongText; minutes: number }) {
  return (
    <p data-testid="hold-rule" className="text-sm leading-relaxed text-foreground">
      {t('hold.rule', { minutes })}
    </p>
  )
}

function Panel({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section aria-label={label} className="rounded-xl border bg-card p-4 text-card-foreground">
      {children}
    </section>
  )
}

function Search({ songs, t, venueOpen }: { songs: Songs; t: SongText; venueOpen: boolean }) {
  const typed = songs.query.trim().length
  return (
    <Panel label={t('search.label')}>
      <label htmlFor="song-search" className="mb-1 block text-sm font-medium">
        {t('search.label')}
      </label>
      <Input
        id="song-search"
        type="search"
        enterKeyHint="search"
        autoComplete="off"
        autoCorrect="off"
        placeholder={t('search.placeholder')}
        value={songs.query}
        disabled={!venueOpen}
        onChange={(event) => songs.setQuery(event.target.value)}
        aria-describedby="song-search-hint"
      />
      <p id="song-search-hint" role="status" className="mt-2 text-sm text-muted-foreground">
        {songs.searchStatus === 'searching'
          ? t('search.searching')
          : songs.searchStatus === 'failed'
            ? t('search.failed')
            : songs.searchStatus === 'closed'
              ? t('search.closed')
              : typed < MIN_LETTERS
                ? t('search.hint')
                : songs.searchStatus === 'done' && songs.hits.length === 0
                  ? t('search.none')
                  : ''}
      </p>
      {songs.hits.length > 0 ? (
        <ul aria-label={t('search.results')} className="mt-2 divide-y">
          {songs.hits.map((song) => (
            <li key={song.providerRef}>
              <button
                type="button"
                className="flex min-h-14 w-full flex-col items-start justify-center py-2 text-left"
                aria-label={t('search.choose', { title: song.title, artist: song.artist })}
                onClick={() => songs.pick(song)}
              >
                <span className="font-medium">{song.title}</span>
                <span className="text-sm text-muted-foreground">{song.artist}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {songs.narrowed && songs.hits.length > 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">{t('search.narrowed')}</p>
      ) : null}
      {songs.searchStatus === 'done' && typed >= MIN_LETTERS ? (
        <Button type="button" variant="ghost" className="mt-2" onClick={songs.searchWider}>
          {t('search.wider')}
        </Button>
      ) : null}
      <SongSource termsLabel={t('source.terms')} markAlt={t('source.markAlt')} />
    </Panel>
  )
}

function Decide({
  songs,
  state,
  t,
  locale,
}: {
  songs: Songs
  state: SongsState
  t: SongText
  locale: Locale
}) {
  const picked = songs.picked
  const price = state.price
  if (picked === null || price === null) return null
  const greetingOn = state.tiedGreetings && price.tiedGreetingMinor !== null
  const withGreeting = greetingOn && songs.greeting.trim() !== ''
  // Money is integer minor units (rule 8): the total is a sum of two of them, never a float.
  const total = price.requestMinor + (withGreeting ? (price.tiedGreetingMinor ?? 0) : 0)
  return (
    <Panel label={t('decide.title')}>
      <h2 className="text-lg font-semibold">{picked.title}</h2>
      <p className="text-sm text-muted-foreground">{picked.artist}</p>
      <Button type="button" variant="ghost" className="mt-1 px-0" onClick={() => songs.pick(null)}>
        {t('decide.change')}
      </Button>
      <p className="mt-3 font-medium">
        {t('decide.price', { price: money(price.requestMinor, price.currency, locale) })}
      </p>
      {state.showNames ? (
        <div className="mt-3">
          <label htmlFor="song-name" className="mb-1 block text-sm font-medium">
            {t('decide.nameLabel')}
          </label>
          <Input
            id="song-name"
            maxLength={40}
            autoComplete="off"
            value={songs.name}
            onChange={(event) => songs.setName(event.target.value)}
            aria-describedby="song-name-hint"
          />
          <p id="song-name-hint" className="mt-1 text-sm text-muted-foreground">
            {t('decide.nameHint')}
          </p>
        </div>
      ) : null}
      {greetingOn ? (
        <div className="mt-3">
          <label htmlFor="song-greeting" className="mb-1 block text-sm font-medium">
            {t('decide.greetingLabel')}
          </label>
          <Textarea
            id="song-greeting"
            maxLength={200}
            rows={3}
            value={songs.greeting}
            onChange={(event) => songs.setGreeting(event.target.value)}
            aria-describedby="song-greeting-hint"
          />
          <p id="song-greeting-hint" className="mt-1 text-sm text-muted-foreground">
            {t('decide.greetingHint', {
              price: money(price.tiedGreetingMinor ?? 0, price.currency, locale),
            })}
          </p>
        </div>
      ) : null}
      <p className="mt-3 text-sm text-muted-foreground">{t('decide.sameSong')}</p>
      <div className="mt-3 rounded-lg bg-muted p-3">
        <HoldRule t={t} minutes={state.releaseMinutes} />
      </div>
      {songs.refusal !== null ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {t(`refusal.${songs.refusal}`)}
        </p>
      ) : null}
      <Button
        type="button"
        size="lg"
        className="mt-4 w-full"
        disabled={songs.asking}
        onClick={songs.ask}
      >
        {songs.asking
          ? t('decide.sending')
          : t('decide.send', { price: money(total, price.currency, locale) })}
      </Button>
    </Panel>
  )
}

/** One of his own requests, drawn from the stage the server's reading puts it at. */
function Mine({
  request,
  songs,
  state,
  t,
  locale,
  look,
}: {
  request: SongGuestRequest
  songs: Songs
  state: SongsState
  t: SongText
  locale: Locale
  look: CardFormLook | null
}) {
  const stage = songStage(request)
  const strings = stringsFor(locale)
  const paying = songs.payment?.requestId === request.id ? songs.payment : null
  const form = paying?.reply?.form ?? null
  return (
    <li
      data-testid="song-request"
      data-stage={stage.kind}
      className="rounded-xl border bg-card p-4 text-card-foreground"
    >
      <p className="font-semibold">{request.title ?? t('mine.unknownSong')}</p>
      {request.artist !== null ? (
        <p className="text-sm text-muted-foreground">{request.artist}</p>
      ) : null}
      {stage.kind === 'card' ? (
        <div className="mt-2">
          <h3 className="font-medium">{t('card.title')}</h3>
          {form === null ? (
            <p role="status" className="mt-1 text-sm">
              {t('card.preparing')}
            </p>
          ) : (
            <>
              <p className="mt-1 text-sm">{t('card.text')}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('card.by', {
                  time: new Intl.DateTimeFormat(localeToBcp47(locale), {
                    hour: '2-digit',
                    minute: '2-digit',
                  }).format(new Date(form.endsAt)),
                })}
              </p>
              <SongCardForm
                form={form}
                look={look}
                locale={locale.startsWith('bg') ? 'bg' : 'en'}
                label={t('card.pay', {
                  price: money(request.amountMinor, request.currency, locale),
                })}
                failedText={t('card.failed')}
                onReturned={songs.cardReturned}
                markRedirect={songs.markRedirect}
              />
            </>
          )}
        </div>
      ) : null}
      {stage.kind === 'waiting' ? (
        <p data-testid="song-place" className="mt-2 font-medium">
          {stage.place === null ? t('mine.waiting') : t('mine.place', { place: stage.place })}
        </p>
      ) : null}
      {stage.kind === 'with_dj' ? (
        <p data-testid="song-place" className="mt-2 font-medium">
          {t('mine.withDj')}
        </p>
      ) : null}
      {stage.kind === 'played' ? <p className="mt-2 font-medium">{t('mine.played')}</p> : null}
      {request.greeting !== null && stage.kind !== 'ended' && stage.kind !== 'card' ? (
        <p className="mt-1 text-sm">
          {request.greeting === 'waiting'
            ? t('mine.greetingWaiting')
            : request.greeting === 'approved'
              ? t('mine.greetingApproved')
              : t('mine.greetingRefused')}
        </p>
      ) : null}
      {stage.kind === 'waiting' || stage.kind === 'with_dj' || stage.kind === 'card' ? (
        request.isFree ? null : (
          <div className="mt-3 rounded-lg bg-muted p-3">
            <HoldRule t={t} minutes={state.releaseMinutes} />
          </div>
        )
      ) : null}
      {stage.kind === 'ended' ? (
        <div className="mt-2">
          <p className="font-medium">
            {songMoneyWord(strings, {
              status: request.status,
              moneyState: request.moneyState,
              reason: request.reason,
            })}
          </p>
          {request.isFree ? null : stage.outcome === 'notInTime' ? (
            <p data-testid="hold-released" className="mt-1 text-sm">
              {t('mine.releasedNotInTime', { minutes: state.releaseMinutes })}
            </p>
          ) : stage.outcome === 'notPlayed' ||
            stage.outcome === 'withdrawn' ||
            stage.outcome === 'nightEnded' ? (
            <p data-testid="hold-released" className="mt-1 text-sm">
              {t('mine.released')}
            </p>
          ) : null}
        </div>
      ) : null}
      {request.canWithdraw ? (
        <Button
          type="button"
          variant="outline"
          className="mt-3"
          disabled={songs.withdrawing === request.id}
          onClick={() => songs.withdraw(request.id)}
        >
          {songs.withdrawing === request.id ? t('mine.withdrawing') : t('mine.withdraw')}
        </Button>
      ) : null}
    </li>
  )
}

/** The whole screen, from the host's state and the screen's words. */
export function SongsScreen({
  songs,
  t,
  locale,
  look,
}: {
  songs: Songs
  t: SongText
  locale: Locale
  look: CardFormLook | null
}) {
  const state = songs.state
  if (songs.stage === 'failed' || (songs.stage === 'ready' && state === null)) {
    return (
      <main className="mx-auto max-w-md p-4">
        <h1 className="text-xl font-semibold">{t('title')}</h1>
        <p role="alert" className="mt-2">
          {t('loadFailed')}
        </p>
        <Button type="button" className="mt-3" onClick={songs.retry}>
          {t('retry')}
        </Button>
      </main>
    )
  }
  if (state === null) {
    return (
      <main className="mx-auto max-w-md p-4">
        <h1 className="text-xl font-semibold">{t('title')}</h1>
        <p role="status" className="mt-2 text-muted-foreground">
          {stringsFor(locale).guest.loading}
        </p>
      </main>
    )
  }
  const open = state.door === 'open'
  const canAsk = open && state.price !== null && state.canPay
  return (
    <main className="mx-auto flex max-w-md flex-col gap-4 p-4 pb-16">
      <header>
        <h1 className="text-xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-muted-foreground">{state.venueName}</p>
        {state.door === 'off' ? null : <p className="mt-1">{t('intro')}</p>}
      </header>
      {state.door === 'off' ? (
        <Panel label={t('off.title')}>
          <h2 className="font-semibold">{t('off.title')}</h2>
          <p className="mt-1">{t('off.text')}</p>
        </Panel>
      ) : null}
      {state.door === 'closed' ? (
        <Panel label={t('closed.title')}>
          <h2 className="font-semibold">{t('closed.title')}</h2>
          <p className="mt-1">{t('closed.text')}</p>
        </Panel>
      ) : null}
      {open && state.price === null ? <p role="status">{t('noPrice')}</p> : null}
      {open && state.price !== null && !state.canPay ? <p role="status">{t('cannotPay')}</p> : null}
      {canAsk && songs.picked === null ? <Search songs={songs} t={t} venueOpen /> : null}
      {canAsk && songs.picked !== null ? (
        <Decide songs={songs} state={state} t={t} locale={locale} />
      ) : null}
      {songs.joined && songs.picked === null ? (
        <p role="status" className="text-sm">
          {t('mine.joined')}
        </p>
      ) : null}
      {songs.refusal !== null && songs.picked === null ? (
        <p role="alert" className="text-sm text-destructive">
          {t(`refusal.${songs.refusal}`)}
        </p>
      ) : null}
      {state.mine.length > 0 ? (
        <section aria-label={t('mine.title')}>
          <h2 className="mb-2 font-semibold">{t('mine.title')}</h2>
          <ul className="flex flex-col gap-3">
            {state.mine.map((request) => (
              <Mine
                key={request.id}
                request={request}
                songs={songs}
                state={state}
                t={t}
                locale={locale}
                look={look}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </main>
  )
}
