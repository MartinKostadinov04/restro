// The song screen of the Editorial Market face (#524; D162, D163, D165, D170, D182): a guest finds
// a song, decides, pays by card and waits. It draws the host's song binding in the venue's Style
// (the menu's theme and design, the same root as the menu) and nothing else.
//
// **No price means free (D196):** a venue that has set no price takes every request free, and the
// guest is shown no choice about it. It is the same screen — one song, one send — with no amount
// anywhere on it: no card step, no hold wording, and no address field, because nothing is taken.
// A greeting there is offered only where the venue has said that kind may be given away: each kind
// has its own no-charge switch, off by default (D196, on D169's two kinds), and where it is on the
// greeting names no amount either.
//
// **No local success (D72):** a request is drawn only from the host's own read of his requests;
// the ask only starts the card step, and the card form is the host's slot (the face loads no
// provider library, D127). **One price, shown before he commits (D162):** the decision names the
// request's price, the greeting's own price and the total on the button. **The hold wording**
// (decision log row 1.22) stands at three points, in the flow and not in small print: where he
// decides, on the waiting screen, and in the release message. **No time estimate, ever (D165):** a
// place is a fact, "with the DJ now" is another, and the one number of minutes on the screen is the
// venue's own release rule, inside the hold wording. **No table (D170):** nothing here asks for one.
//
// **Tonight's queue, and one button (#528).** The room's own list comes from the host (the
// published file of #525) and carries no amount of anybody's: a request's place and how many
// distinct guests have asked for it, which is what the queue is ordered by (D166, row 1.5). Each
// waiting request offers one second ask, which takes the kind of the request it joins (D196) and,
// paid, tonight's one price (D197) — so each button says what that join costs and a free row's says
// "free". A request with the DJ offers none, because it no longer moves, and one they already asked
// for says so instead (row 1.3: popularity, never an auction).
//
// **A song the DJ already has (D200).** Asking for one takes nothing — that set has no order
// inside it, so money could not move the song — and what is offered in its place is a greeting to
// go with it, at the venue's price for a greeting tied to a song or free where it gives that kind
// away. The screen learns it from the tap's own answer, a published queue row carrying no song id,
// and the chosen song then stays on the step with the offer on it: no price, no kind choice, no
// address, no second send for the request. Whether a greeting is offered reads the venue's own two
// switches and never the song's money.
//
// **His own report (#530, row 1.18).** Every one of his requests that has reached the queue carries
// a quiet way to say something went wrong: a button on the row, a fixed list of reasons that opens
// in place, one tap to file it. The reasons follow the request's kind and never its money state, the
// row shows the report and the venue's reply only from the host's own reading (D72), and nothing in
// the block states when an answer will come (D165).
//
// The music provider's brand mark and its link out are drawn once for each block that shows the
// provider's titles (the search, the decision, his own requests) and never on a row; the sentence
// with the link to its terms is drawn once at the foot of the page, in every state (D182 point 6).
// The shell owns the pieces (`songSourceView`), this only draws them.

import {
  SONG_LIMITS,
  SONG_MIN_LETTERS,
  SONG_REPORT_REASONS,
  type SongChoice,
  type SongGuestRequest,
  type SongMoneyOutcome,
  type SongMoneyStrings,
  type SongPriceChange,
  type SongReportReason,
  type SongStrings,
  type SongsHostProps,
  type SongsState,
  songAmountText,
  songEmailLooksWrong,
  songFormEndsText,
  songReportRefusalText,
  songSourceView,
  songStage,
  songTotalMinor,
  stringsFor,
} from '@restro/shell'
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from 'react'

import { EDITORIAL_CSS } from './css'
import { LegalLinks } from './legal-links'
import { bcp47, designAttributes, designVariables, themeVariables } from './model'
import { type PriceChangedClasses, SendAtPrice } from './price-changed'
import { FormSlot } from './services/pay-sheet'
import { SONGS_CSS } from './songs-css'

/** What the host gives the song screen: the same props for every face that has one. */
export type EditorialMarketSongsProps = SongsHostProps

type Words = SongStrings

const CHANGED: PriceChangedClasses = { box: 'sg-changed', back: 'sg-quiet' }

/** Both amounts of a changed price as the screen writes them, with "Free" in place of a zero. */
function changedAmounts(
  change: SongPriceChange | null,
  words: Words,
  locale: SongsHostProps['view']['locale'],
) {
  if (change === null) return null
  const text = (minor: number) =>
    minor === 0 ? words.decide.kindFree : songAmountText(minor, change.currency, locale)
  return { was: text(change.oldMinor), now: text(change.newMinor) }
}
type Binding = SongsHostProps['songs']
type State = NonNullable<Binding['state']>

/**
 * The hold's wording (row 1.22): the same sentence where they decide and while they wait.
 *
 * **On a greeting it is the other sentence** (D203): a greeting is its own order, so what takes its
 * money is the DJ reading it out and nothing the song does — the song's sentence, which promises
 * about a song being played, would say the wrong thing there. One piece and one `hold-rule`,
 * because each is the same promise about the same money.
 */
function HoldRule({
  words,
  minutes,
  greeting = false,
}: {
  readonly words: Words
  readonly minutes: number
  /** This hold is a greeting order's, the with-DJ shortcut's included (D203, D200). */
  readonly greeting?: boolean
}) {
  return (
    <div className="sg-hold">
      <p data-testid="hold-rule">
        {greeting ? words.hold.ruleGreeting(minutes) : words.hold.rule(minutes)}
      </p>
    </div>
  )
}

function Panel({
  children,
  label,
  labelledBy,
}: {
  readonly children: ReactNode
  readonly label: string
  /** The id of the panel's own heading, when it has one: it names the region once, not twice. */
  readonly labelledBy?: string
}) {
  return (
    <section
      {...(labelledBy === undefined ? { 'aria-label': label } : { 'aria-labelledby': labelledBy })}
      className="sg-panel"
    >
      {children}
    </section>
  )
}

/**
 * The optional address the **payment provider** sends its own confirmation of the payment to
 * (D189 points 1 and 6a). Optional and never required: an empty field asks, holds, queues and
 * captures exactly as before, and nothing is withheld or disabled for want of it. It shows whatever
 * the venue does about names, because the DJ never sees this one.
 *
 * **One field for both the steps that take money on this screen**: the ask, and the offer on a song
 * the DJ already has, where the greeting is what is paid for (D200). The same label, the same hint,
 * the same judgement and the same place — the last field of its step, with only the standing hints
 * between it and the send — because it is the same thing being asked for, and a second copy of it
 * would be free to drift from this one.
 *
 * It is never drawn where nothing is paid for: there is no payment to confirm, and the command keeps
 * no address on a free row at all (D196, D189 point 8a), so the field would ask for one only to
 * throw it away. Each step decides that for itself and passes it in.
 */
function useReceiptEmail(songs: Binding) {
  const field = useRef<HTMLInputElement>(null)
  // Nothing is checked while they type (D189 point 6a, Menu design's rule): the address is looked at
  // when they leave the field and when they send, and the error shows only from then on.
  const [checked, setChecked] = useState(false)
  return {
    field,
    wrong: checked && songEmailLooksWrong(songs.email),
    // Typing is a correction in progress: it clears the error at once and puts the field back to
    // unchecked, so a reader is not told the same thing again on every key and a new mistake waits
    // for them to leave the field.
    type: (value: string) => {
      setChecked(false)
      songs.setEmail(value)
    },
    leave: () => setChecked(true),
    /**
     * Whether the send must wait: a send is the other moment the address is looked at, so something
     * that is not an address holds it and says so, and emptying the field is the way on, since it is
     * optional. The focus goes to the field, because on a narrow phone their thumb is on the button
     * and the error is above the fold: the browser scrolls it into view, and a reader hears the
     * label, the hint and the error from the field's own description.
     */
    holdsTheSend: () => {
      if (!songEmailLooksWrong(songs.email)) return false
      setChecked(true)
      field.current?.focus()
      return true
    },
  }
}

function ReceiptEmail({
  id,
  songs,
  words,
  email,
  hint,
}: {
  /** The step's own id, so the field, its hint and its error are named within that step. */
  readonly id: string
  readonly songs: Binding
  readonly words: Words['decide']
  readonly email: ReturnType<typeof useReceiptEmail>
  /** In place of the step's own hint: a greeting's says "your greeting is read out" (D189 point 8a). */
  readonly hint?: string
}) {
  return (
    <div className="sg-field">
      <label className="sg-label" htmlFor={`${id}-email`}>
        {words.emailLabel}
      </label>
      <input
        id={`${id}-email`}
        ref={email.field}
        className="sg-input"
        type="email"
        inputMode="email"
        autoComplete="email"
        maxLength={SONG_LIMITS.email}
        value={songs.email}
        onChange={(event) => email.type(event.target.value)}
        onBlur={email.leave}
        aria-invalid={email.wrong ? true : undefined}
        // The error joins the hint's description only while it shows, so a reader hears the hint
        // alone until there is something wrong to say.
        aria-describedby={email.wrong ? `${id}-email-hint ${id}-email-error` : `${id}-email-hint`}
      />
      <p id={`${id}-email-hint`} className="sg-hint">
        {hint ?? words.emailHint}
      </p>
      {email.wrong ? (
        <p id={`${id}-email-error`} role="alert" className="sg-refusal">
          {words.emailInvalid}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The provider's mark and its link out, once for each block that shows provider-sourced titles
 * (search, decide, the room's list, their own requests) and never on a row (D182 point 6,
 * Martin 12-04). The terms link is a separate piece, `SongTerms`, shown once on the page.
 */
function SongMark({ words }: { readonly words: Words }) {
  const source = songSourceView()
  return (
    <div data-testid="song-mark-block" className="sg-source">
      <a
        href={source.markHref}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="song-source-mark"
      >
        <img
          className="sg-mark-light"
          src={source.mark.src}
          alt={words.source.markAlt}
          width={source.mark.width}
          height={source.mark.height}
        />
        <img
          className="sg-mark-dark"
          src={source.mark.srcDark}
          alt={words.source.markAlt}
          width={source.mark.width}
          height={source.mark.height}
        />
      </a>
    </div>
  )
}

/**
 * The link to the provider's terms, in its own sentence: exactly once, at the foot of the song
 * screen, in every state (D182 point 6: the terms link is owed once by the client, the mark once
 * per block). Never trimmed: the sentence is whole, with its link.
 */
function SongTerms({
  words,
  locale,
  legal,
}: {
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
  readonly legal: SongsHostProps['legal']
}) {
  const source = songSourceView()
  return (
    <div data-testid="song-source" className="sg-source sg-foot">
      <p className="sg-terms" data-testid="song-source-sentence">
        {words.source.termsBefore}
        <a
          href={source.termsHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="song-source-terms"
        >
          {words.source.terms}
        </a>
        {words.source.termsAfter}
      </p>
      <p className="sg-terms" data-testid="song-legal">
        <LegalLinks locale={locale} legal={legal} />
      </p>
    </div>
  )
}

function Search({ songs, words }: { readonly songs: Binding; readonly words: Words }) {
  const id = useId()
  const typed = songs.query.trim().length
  const status =
    songs.searchStatus === 'searching'
      ? words.search.searching
      : songs.searchStatus === 'failed'
        ? words.search.failed
        : songs.searchStatus === 'closed'
          ? words.search.closed
          : typed < SONG_MIN_LETTERS
            ? words.search.hint
            : songs.searchStatus === 'done' && songs.hits.length === 0
              ? // This paragraph is the only one the page announces, so a narrowed search that
                // finds nothing still says that nothing was found — a guest who hears nothing at
                // all is told less than a guest who can see the empty list. It loses the spelling
                // advice instead: a narrowed search finding nothing is not a spelling mistake, and
                // the narrowed line below gives the real reason.
                songs.narrowed === false
                ? words.search.none
                : words.search.noHits
              : songs.searchStatus === 'done'
                ? words.search.found(songs.hits.length)
                : ''
  return (
    <Panel label={words.search.label}>
      <div className="sg-field sg-top-0">
        <label className="sg-label" htmlFor={`${id}-search`}>
          {words.search.label}
        </label>
        <input
          id={`${id}-search`}
          className="sg-input"
          type="search"
          data-song-search=""
          enterKeyHint="search"
          autoComplete="off"
          autoCorrect="off"
          placeholder={words.search.placeholder}
          value={songs.query}
          onChange={(event) => songs.setQuery(event.target.value)}
          aria-describedby={`${id}-hint`}
        />
      </div>
      <p id={`${id}-hint`} role="status" className="sg-hint sg-top-8">
        {status}
      </p>
      {songs.hits.length > 0 ? (
        <ul aria-label={words.search.results} className="sg-results">
          {songs.hits.map((song) => (
            <li key={song.providerRef}>
              <button
                type="button"
                className="sg-result"
                aria-label={words.search.choose(song.title, song.artist)}
                onClick={() => songs.pick(song)}
              >
                <span className="sg-result-title">{song.title}</span>
                <span className="sg-result-artist">{song.artist}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {songs.narrowed === false ? null : (
        // Shown whether or not there are hits: with none it is the only thing that explains the
        // empty list. Which line depends on the limit that narrowed the search — one that turns
        // with the night, one that lifts on its own — and neither promises a time (D165).
        // Outside the results list and not a live region, like every narrowed line before it.
        <p className="sg-hint sg-top-8">
          {songs.narrowed === 'forNow' ? words.search.narrowedForNow : words.search.narrowed}
        </p>
      )}
      {songs.searchStatus === 'done' && typed >= SONG_MIN_LETTERS ? (
        <button type="button" className="sg-quiet" onClick={songs.searchWider}>
          {words.search.wider}
        </button>
      ) : null}
      <SongMark words={words} />
    </Panel>
  )
}

/**
 * The guest's own songs a greeting may be read with (D203): the ones they asked for or joined that
 * are still waiting or with the DJ. It is a filter of `mine`, which the page already reads, and not
 * a query of its own. A song on its card step is not here: it has not reached the queue yet.
 */
function attachableSongs(mine: readonly SongGuestRequest[]): readonly SongGuestRequest[] {
  return mine.filter((request) => {
    if (request.kind !== 'song') return false
    const stage = songStage(request).kind
    return stage === 'waiting' || stage === 'with_dj'
  })
}

/**
 * The optional song to read a greeting with (D203): a label, a dropdown and the hint under it. It is
 * **not drawn at all** where the guest has no song that can take a greeting, so "No song" never
 * stands alone. The choice is the guest's own, kept here; one that has stopped being attachable (it
 * played, or left the DJ, while they typed) reads as "No song" and the order is refused by name if it
 * is sent anyway, with their words kept (D203).
 *
 * `initial` is the with-DJ offer's song, already chosen when the flow opens (D200).
 */
function useGreetingSong(mine: readonly SongGuestRequest[], initial: string | null) {
  const options = attachableSongs(mine)
  const [chosen, setChosen] = useState<string>(initial ?? '')
  const value = options.some((request) => request.id === chosen) ? chosen : ''
  return { options, value, choose: setChosen, attachedToId: value === '' ? null : value }
}

function GreetingSongPick({
  id,
  words,
  pick,
}: {
  readonly id: string
  readonly words: Words
  readonly pick: ReturnType<typeof useGreetingSong>
}) {
  if (pick.options.length === 0) return null
  return (
    <div className="sg-field">
      <label className="sg-label" htmlFor={`${id}-song`}>
        {words.greetingOnly.songLabel}
      </label>
      <select
        id={`${id}-song`}
        className="sg-input"
        data-song-attach=""
        value={pick.value}
        onChange={(event) => pick.choose(event.target.value)}
        aria-describedby={`${id}-song-hint`}
      >
        <option value="">{words.greetingOnly.songNone}</option>
        {pick.options.map((request) => {
          const title = request.title ?? words.mine.unknownSong
          return (
            <option key={request.id} value={request.id}>
              {request.artist === null
                ? title
                : words.greetingOnly.songOption(title, request.artist)}
            </option>
          )
        })}
      </select>
      <p id={`${id}-song-hint`} className="sg-hint">
        {words.greetingOnly.songHint}
      </p>
    </div>
  )
}

/**
 * The decision on a song the DJ already has (D200): asking for it takes nothing, and what is
 * offered in its place is a greeting to go with it.
 *
 * **Its own screen, chosen before anything of the waiting step is read.** Nothing here reads
 * `livePaid` or the waiting step's `free`: a song in the DJ's set is in that list, having a live
 * request, and takes no money, so deriving the offer from either would decide this screen by the
 * money the song does not cost. What decides it is the venue's own two switches, below.
 *
 * **Nothing of the waiting step survives the tap**: no price line, no kind choice, no same-song
 * line and no send for the request — none of them is true of this song any more. The song's title
 * stays, so the guest can see what the offer is about, and the way to another song stays with it;
 * no button declines the offer, leaving by that one being the way out.
 *
 * **The address field comes back where the greeting is sold**, as the step's last field, because
 * there is a payment again and it is the same thing being asked for as in the ask (D189 point 1);
 * it is the ask's own field, through `useReceiptEmail`. Where the venue gives this kind of greeting
 * away there is no payment and no field, and the command keeps no address on that row either
 * (D189 point 8a), so nothing turns on the screen having hidden it.
 *
 * **The words the guest had typed are in the offer's field**, where they can see them, and they
 * travel when the guest presses the offer's own send: nothing is held on the tap (D200), so nothing
 * they typed goes unseen.
 */
function WithDj({
  picked,
  songs,
  state,
  words,
  locale,
}: {
  readonly picked: SongChoice
  readonly songs: Binding
  readonly state: State
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
}) {
  const id = useId()
  const email = useReceiptEmail(songs)
  const attach = useGreetingSong(state.mine, songs.withDjRequest)
  const note = useRef<HTMLParagraphElement>(null)
  // The button that had the focus is gone with the request's send, so the focus goes to the line
  // that says why: without it the focus falls to the page body and a reader hears nothing (the
  // lesson of #763, which the report block and the chosen song's heading follow too).
  useEffect(() => {
    note.current?.focus()
  }, [])
  const price = state.price
  const greetingMinor = price === null ? null : price.greetingMinor
  // **Two gates, and neither of them the song's price** (D169, D196, D200, D203): the venue takes
  // greetings at all, and it either has a price for one or gives them away. A greeting does not
  // ride along free because a song is free, and it is one order whichever road it is reached by, so
  // this offer is the greeting order's own gate and its own price.
  const offer = state.greetings && (greetingMinor !== null || state.freeGreetings)
  // Priced where the venue has a greeting price, free where it has none and gives greetings away:
  // one door either way, as every other greeting on this screen has.
  const priceText =
    price === null || greetingMinor === null
      ? null
      : songAmountText(greetingMinor, price.currency, locale)
  return (
    <Panel label={words.decide.title}>
      <h2 className="sg-chosen">{picked.title}</h2>
      <p className="sg-artist">{picked.artist}</p>
      <button type="button" className="sg-quiet" onClick={() => songs.pick(null)}>
        {words.decide.change}
      </button>
      <p className="sg-note" data-testid="with-dj" role="status" ref={note} tabIndex={-1}>
        {words.decide.withDj}
      </p>
      {songs.refusal !== null ? (
        <p role="alert" className="sg-refusal">
          {words.refusal[songs.refusal]}
        </p>
      ) : null}
      {!offer ? null : (
        <>
          <p className="sg-hint">{words.decide.withDjOffer}</p>
          <div className="sg-field">
            <label className="sg-label" htmlFor={`${id}-greeting`}>
              {words.greetingOnly.label}
            </label>
            <textarea
              id={`${id}-greeting`}
              className="sg-input sg-area"
              maxLength={SONG_LIMITS.greeting}
              rows={3}
              value={songs.greetingWords}
              onChange={(event) => songs.setGreetingWords(event.target.value)}
              aria-describedby={`${id}-greeting-hint`}
            />
            <p id={`${id}-greeting-hint`} className="sg-hint">
              {priceText === null
                ? words.greetingOnly.hintFree
                : words.greetingOnly.hint(priceText)}
            </p>
          </div>
          <GreetingSongPick id={id} words={words} pick={attach} />
          {priceText === null ? null : (
            <ReceiptEmail
              id={id}
              songs={songs}
              words={words.decide}
              email={email}
              hint={words.greetingOnly.emailHint}
            />
          )}
          {/* A greeting given away holds nothing, so the hold rule has nothing to say (D196). */}
          {priceText === null ? null : (
            <HoldRule words={words} minutes={state.releaseMinutes} greeting />
          )}
          {/* `orderGreeting`, not `ask`: the request for this song is already written, by the tap
              that offered this, and the ask refuses a session that already holds one. What is
              ordered here is a greeting of its own, asking to be read with that song (D203, D200).
              The dropdown starts on the song the tap recorded, and what it says now is sent. */}
          <GreetingSend
            songs={songs}
            words={words}
            locale={locale}
            price={price}
            email={email}
            attachedToId={attach.attachedToId}
            testId="with-dj-send"
          />
        </>
      )}
      <SongMark words={words} />
    </Panel>
  )
}

function Decide({
  songs,
  state,
  words,
  locale,
}: {
  readonly songs: Binding
  readonly state: State
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
}) {
  const id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const email = useReceiptEmail(songs)
  const picked = songs.picked
  const price = state.price
  // The guest's choice of a free request beside a price (D162, #992), kept as the song it was made
  // for, so choosing another song starts again at paying and no reset is needed.
  const [freeFor, setFreeFor] = useState<string | null>(null)
  const decided = picked !== null
  // The search gives way to the decision: the focus moves to the chosen song, so it is read and not
  // lost (as the booking page does for its answer).
  useEffect(() => {
    if (decided) heading.current?.focus()
  }, [decided])
  if (picked === null) return null
  // **The DJ already has this song** (D200), as the tap's own answer said: its own screen, and it is
  // chosen here, before a line of the waiting step is read, so which screen the guest sees can
  // never depend on the order the two paths' tests happen to run in.
  if (songs.withDj === picked.providerRef) {
    return <WithDj picked={picked} songs={songs} state={state} words={words} locale={locale} />
  }
  // **The venue has set no price, so this request is free** (D196). The step is the same step — one
  // song, one send — with no amount anywhere on it: no card step follows it, nothing is held, so the
  // hold rule has nothing to say, and the address field would collect one the command throws away
  // (D189 point 8a).
  //
  // **A greeting is not on this step at all** (D203): it is its own order, with its own price and
  // its own hold, so it is ordered from its own panel and never ridden along on a song's send.
  //
  // **Or the guest chose a free request** where the venue has opened that door (D162, #992): then
  // the ask is that same free ask, whatever the venue's price is, and nothing on the step names
  // money. **Not on a song that has a live paid request**: there the guest sees today's paid form
  // with no choice and no line about why, because a line saying somebody paid would tell a guest
  // about another guest's money (D162). The absence of the choice is the design.
  //
  // **Where the venue cannot take a payment** there is nothing to choose between: the free request
  // stands alone, as a free greeting does (#1142). On a song with a live paid request neither can
  // be had, so the step says that paying is not available and offers no send.
  const freeDoor =
    price !== null && state.freeRequests && !state.livePaid.includes(picked.providerRef)
  const offerChoice = freeDoor && state.canPay
  const freeOnly = freeDoor && !state.canPay
  const chosenFree = freeOnly || (offerChoice && freeFor === picked.providerRef)
  const free = price === null || chosenFree
  if (price !== null && !state.canPay && !freeDoor) {
    return (
      <Panel label={words.decide.title}>
        <h2 className="sg-chosen" ref={heading} tabIndex={-1}>
          {picked.title}
        </h2>
        <p className="sg-artist">{picked.artist}</p>
        <button type="button" className="sg-quiet" onClick={() => songs.pick(null)}>
          {words.decide.change}
        </button>
        <p role="status" className="sg-note">
          {words.decide.songCannotPay}
        </p>
        <SongMark words={words} />
      </Panel>
    )
  }
  // Money is integer minor units (rule 8). The song is all this step asks for: a greeting is its
  // own order at its own price (D203), so nothing is added to this one.
  // While a changed price is being confirmed, the button is for that one (D222 point 6).
  const change = songs.priceChange?.send === 'ask' ? songs.priceChange : null
  const minor = change?.newMinor ?? (free ? 0 : songTotalMinor(price, 'song'))
  const currency = change?.currency ?? price?.currency
  /** The other kind of request is another price, so a question about the first one is over. */
  const choose = (songRef: string | null) => {
    setFreeFor(songRef)
    songs.stepBack()
  }
  return (
    <Panel label={words.decide.title}>
      <h2 className="sg-chosen" ref={heading} tabIndex={-1}>
        {picked.title}
      </h2>
      <p className="sg-artist">{picked.artist}</p>
      <button type="button" className="sg-quiet" onClick={() => songs.pick(null)}>
        {words.decide.change}
      </button>
      {offerChoice && price !== null ? (
        <fieldset className="sg-kinds">
          <legend>{words.decide.kindLegend}</legend>
          <div className="sg-kind">
            <input
              id={`${id}-kind-paid`}
              type="radio"
              name={`${id}-kind`}
              checked={!chosenFree}
              onChange={() => choose(null)}
              aria-describedby={`${id}-kind-paid-hint`}
            />
            <label htmlFor={`${id}-kind-paid`}>
              {words.decide.kindPaid(songAmountText(price.requestMinor, price.currency, locale))}
            </label>
            <p id={`${id}-kind-paid-hint`} className="sg-hint">
              {words.decide.kindPaidHint}
            </p>
          </div>
          <div className="sg-kind">
            <input
              id={`${id}-kind-free`}
              type="radio"
              name={`${id}-kind`}
              checked={chosenFree}
              onChange={() => choose(picked.providerRef)}
              aria-describedby={`${id}-kind-free-hint`}
            />
            <label htmlFor={`${id}-kind-free`}>{words.decide.kindFree}</label>
            <p id={`${id}-kind-free-hint`} className="sg-hint">
              {words.decide.kindFreeHint}
            </p>
          </div>
        </fieldset>
      ) : (
        <p className="sg-price">
          {price === null || freeOnly
            ? words.decide.free
            : words.decide.price(songAmountText(price.requestMinor, price.currency, locale))}
        </p>
      )}
      {freeOnly ? <p className="sg-hint">{words.decide.kindFreeHint}</p> : null}
      {state.showNames ? (
        <div className="sg-field">
          <label className="sg-label" htmlFor={`${id}-name`}>
            {words.decide.nameLabel}
          </label>
          <input
            id={`${id}-name`}
            className="sg-input"
            maxLength={SONG_LIMITS.name}
            autoComplete="off"
            value={songs.name}
            onChange={(event) => songs.setName(event.target.value)}
            aria-describedby={`${id}-name-hint`}
          />
          <p id={`${id}-name-hint`} className="sg-hint">
            {words.decide.nameHint}
          </p>
        </div>
      ) : null}
      {/* The address field is the last field of the step, with only the standing hints — the
          same-song line and the hold rule — between it and the send button, because it is about the
          payment where the name is about what the DJ sees. It is not drawn where the request is
          free (D196), which is `useReceiptEmail`'s own reason. */}
      {free ? null : <ReceiptEmail id={id} songs={songs} words={words.decide} email={email} />}
      <p className="sg-hint sg-top-14">{words.decide.sameSong}</p>
      {/* Nothing is held on a free request, so the hold rule has nothing to say (D196). */}
      {free ? null : <HoldRule words={words} minutes={state.releaseMinutes} />}
      {songs.refusal !== null ? (
        <p role="alert" className="sg-refusal">
          {words.refusal[songs.refusal]}
        </p>
      ) : null}
      <SendAtPrice
        button={{
          className: 'sg-btn',
          disabled: songs.asking,
          'aria-busy': songs.asking,
          onClick: () => {
            // A free request has no field to look at and no payment to confirm, so the send never
            // waits on an address (D196).
            if (!free && minor > 0 && email.holdsTheSend()) return
            // Only a chosen free request says so: the ordinary ask carries nothing extra (#992).
            songs.ask(chosenFree ? { free: true, seenMinor: minor } : { seenMinor: minor })
          },
          children: songs.asking
            ? words.decide.sending
            : minor === 0 || currency === undefined
              ? words.decide.sendFree
              : words.decide.send(songAmountText(minor, currency, locale)),
        }}
        change={changedAmounts(change, words, locale)}
        words={words.priceChanged}
        classes={CHANGED}
        onBack={songs.stepBack}
      />
      <SongMark words={words} />
    </Panel>
  )
}

/**
 * The send of the one greeting order (D203), from either panel that offers one: a greeting on its
 * own, or the offer on a song the DJ already has.
 */
function GreetingSend({
  songs,
  words,
  locale,
  price,
  email,
  attachedToId,
  testId,
}: {
  readonly songs: Binding
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
  readonly price: SongsState['price']
  readonly email: ReturnType<typeof useReceiptEmail>
  readonly attachedToId: string | null | undefined
  readonly testId?: string
}) {
  const shown = price?.greetingMinor ?? 0
  // While a changed price is being confirmed, the button is for that one (D222 point 6).
  const change = songs.priceChange?.send === 'greeting' ? songs.priceChange : null
  const minor = change?.newMinor ?? shown
  const currency = change?.currency ?? price?.currency
  return (
    <SendAtPrice
      testId={testId}
      button={{
        className: 'sg-btn',
        disabled: songs.asking || songs.greetingWords.trim() === '',
        'aria-busy': songs.asking,
        onClick: () => {
          // A greeting the venue gives away has no field to look at and no payment to confirm, so
          // the send never waits on an address.
          if (shown > 0 && minor > 0 && email.holdsTheSend()) return
          songs.orderGreeting(attachedToId, minor)
        },
        children: songs.asking
          ? words.decide.sending
          : minor === 0 || currency === undefined
            ? words.greetingOnly.sendFree
            : words.greetingOnly.send(songAmountText(minor, currency, locale)),
      }}
      change={changedAmounts(change, words, locale)}
      words={words.priceChanged}
      classes={CHANGED}
      onBack={songs.stepBack}
    />
  )
}

/**
 * A greeting on its own (D169): words and a price, no song. It is the host's own binding that sends
 * it, and it shows as his only once the host reads it back (D72). The DJ checks the words before
 * anything is read out, which the hint says in place, where he decides.
 *
 * **Where the venue has set no price** this panel shows only if the venue has said a greeting on its
 * own may be given away (D196): then it names no amount and nothing is held. It never stands on a
 * free song alone — that a venue gives songs away says nothing about what it gives greetings away
 * for, which is the whole point of the switch being its own.
 */
function GreetingOnly({
  songs,
  state,
  words,
  locale,
}: {
  readonly songs: Binding
  readonly state: State
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
}) {
  const id = useId()
  const email = useReceiptEmail(songs)
  const attach = useGreetingSong(state.mine, null)
  const price = state.price
  // A greeting on its own is had at its own price (D169), or given away where the venue has said
  // that kind may be (D196). **The song's price is not the greeting's**: a venue may have set one
  // and not the other, and the order prices a greeting from the greeting's own (`ask.ts`). So the
  // two are asked separately here, as the decide step's own gate asks them: with neither a
  // greeting price nor that word from the venue there is nothing to offer, and the panel stays
  // away rather than guessing that a free song means a free greeting. The kind's own switch is
  // upstream, where the panel is drawn at all.
  if (price?.greetingMinor == null && !state.freeGreetings) {
    return null
  }
  const priceText =
    price === null || price.greetingMinor === null
      ? null
      : songAmountText(price.greetingMinor, price.currency, locale)
  return (
    <Panel label={words.greetingOnly.title} labelledBy={`${id}-title`}>
      <h2 id={`${id}-title`}>{words.greetingOnly.title}</h2>
      <div className="sg-field">
        <label className="sg-label" htmlFor={`${id}-greeting`}>
          {words.greetingOnly.label}
        </label>
        <textarea
          id={`${id}-greeting`}
          className="sg-input sg-area"
          data-song-greeting=""
          maxLength={SONG_LIMITS.greeting}
          rows={3}
          value={songs.greetingWords}
          onChange={(event) => songs.setGreetingWords(event.target.value)}
          aria-describedby={`${id}-greeting-hint`}
        />
        <p id={`${id}-greeting-hint`} className="sg-hint">
          {priceText === null ? words.greetingOnly.hintFree : words.greetingOnly.hint(priceText)}
        </p>
      </div>
      <GreetingSongPick id={id} words={words} pick={attach} />
      {priceText === null ? null : (
        <ReceiptEmail
          id={id}
          songs={songs}
          words={words.decide}
          email={email}
          hint={words.greetingOnly.emailHint}
        />
      )}
      {/* A greeting given away holds nothing, so the hold rule has nothing to say (D196). */}
      {priceText === null ? null : (
        <HoldRule words={words} minutes={state.releaseMinutes} greeting />
      )}
      {/* The dropdown's choice, or none: a greeting read on its own is an ordinary one (D203). */}
      <GreetingSend
        songs={songs}
        words={words}
        locale={locale}
        price={price}
        email={email}
        attachedToId={attach.attachedToId}
      />
    </Panel>
  )
}

/**
 * What a greeting row says of itself (D203). A greeting is its own order, so its stage is the row's
 * own stage and there is no second state to read: it waits, it was read out, or it is over and the
 * headline says how. Null where the row says nothing of the greeting, and on a song row, which
 * carries no greeting of its own any more.
 */
function greetingLine(
  request: SongGuestRequest,
  stage: ReturnType<typeof songStage>,
  words: Words['mine'],
): string | null {
  if (request.kind !== 'greeting' || stage.kind === 'card') return null
  // Over, however it ended: the money line says it, and nothing was read out.
  if (stage.kind === 'ended' || stage.kind === 'checking') return null
  if (stage.kind === 'played') {
    // A paid greeting's money line replaces the headline (#762); a free one keeps it.
    const { outcome } = stage
    return outcome === 'settling' ||
      outcome === 'taken' ||
      outcome === 'playedRefunded' ||
      outcome === 'playedNotTaken' ||
      outcome === 'playedUnconfirmed'
      ? words.greetingMoney[outcome]
      : words.greetingRead
  }
  return words.greetingWaiting
}

/**
 * The headline money word of an ended row. A greeting on its own was never going to be *played*:
 * the two outcomes whose song words say so are given the greeting's own wording (#765, D105), the
 * ended-stage sibling of `greetingMoney`. The others an ended row reaches (the guest's own act,
 * the payment, the night, a payment nobody can confirm) name no kind and are read from the shared
 * set, because
 * two strings saying one sentence is a trap and the gender problem is not in them.
 *
 * A free request (#767, D105) has no payment, so its headline drops the money clause and keeps the
 * request's own words. Free-or-paid is the same kind of choice as song-or-greeting, so it is made
 * here, in this one helper. A free request reaches `withdrawn`, `notPlayed`, `nightEnded` and,
 * since D193 (#949), `notInTime`: it carries the venue's release time like a paid one, and nothing
 * is released because nothing was held. Only `notCompleted` stays unreachable for it, having no
 * payment, and so has no free form.
 */
function endedMoneyWord(
  outcome: SongMoneyOutcome,
  songMoney: SongMoneyStrings,
  words: Words['mine'],
  onItsOwn: boolean,
  /** **This guest's own ask** was free, which the request's kind is not (D199). */
  ownFree: boolean,
): string {
  if (outcome === 'withdrawn' && ownFree) return words.endedFree.withdrawn
  if ((outcome === 'notPlayed' || outcome === 'nightEnded' || outcome === 'notInTime') && ownFree) {
    return onItsOwn ? words.greetingEndedFree[outcome] : words.endedFree[outcome]
  }
  if (onItsOwn && (outcome === 'notInTime' || outcome === 'notPlayed')) {
    return words.greetingEndedMoney[outcome]
  }
  return songMoney[outcome]
}

/**
 * The note for a request he joined (#784), or null. It is drawn only while it explains something the
 * row beside it does not: a paid request's note while the card step is open, a free one's while the
 * request is waiting or with the DJ. Once that ends, however it ends, the row's own line is the only
 * thing speaking. The request is read from the host's list (D72); one not read back yet has no note.
 */
function joinedNote(
  joinedId: string | null,
  mine: readonly SongGuestRequest[],
  words: { readonly mine: { readonly joined: string } },
): string | null {
  if (joinedId === null) return null
  const request = mine.find((one) => one.id === joinedId)
  if (request === undefined) return null
  const kind = songStage(request).kind
  // Their own ask and not the request's kind (D199): what they are told about their own tap does
  // not change because another guest has since paid for the same song.
  if (request.ownFree) {
    return kind === 'waiting' || kind === 'with_dj' ? words.mine.joined : null
  }
  // **The note never names a price** (D162, D197, D200, #1013): nothing is taken on a song the DJ
  // already has, and a join elsewhere may pay a price that is not the first asker's, so the one line
  // says only that the request was joined, on every row. It is drawn at different stages for a free
  // join and a paid one, which is why the branch above stays; which stages draw a note at all is
  // #784's rule: once the card step is over, the row's own lines are the only thing speaking.
  return kind === 'card' ? words.mine.joined : null
}

/**
 * The reasons this request's own report may name (#530, row 1.18), in Menu design's order. **The
 * list follows the request's kind and never its money state**: a song offers *song*, *money* and
 * *other*; a greeting offers *greeting* in place of *song*, having no song of its own that could
 * have not played (D203); a free request took no money, so none can have been taken wrongly.
 * These are exactly the three facts the command checks (`reasonCannotApply`), so the screen never
 * offers a reason that would be refused.
 *
 * `isFree` here is the **request's** kind and not `ownFree`, for that reason alone: the command
 * reads the request's, so a song another guest paid for offers *money* to the guest who asked for
 * it free as well (D199). The report is about the request, which does hold money.
 */
function reportReasons(request: SongGuestRequest): readonly SongReportReason[] {
  return SONG_REPORT_REASONS.filter((reason) => {
    if (reason === 'song') return request.kind !== 'greeting'
    if (reason === 'greeting') return request.kind === 'greeting'
    if (reason === 'money') return !request.isFree
    return true
  })
}

/**
 * His own report on this request, on the request's own row (#530, row 1.18): the button, the fixed
 * list of reasons that opens in place, and afterwards what the server reads back.
 *
 * **One tap files it.** Each reason sends at once: no confirm step, no free typing and no text
 * field anywhere in the block, which would invite personal data onto a screen that asks for none.
 *
 * **Nothing is drawn from a local success (D72).** The open line and the venue's reply come from
 * the host's own reading of his requests (`request.report`); the tap itself draws neither.
 *
 * **One report per request, and the button goes for good**: none while a report is open, none after
 * it is closed. The server says so (`canReport`), and a button that came back would invite a loop
 * with no end.
 *
 * **A refusal leaves the list open and the focus where he put it.** The tapped reason is marked
 * busy and keeps its words, and it is never `disabled`: a disabled button loses the focus to the
 * document body, which is the one thing this rule forbids. A second tap while one is in flight is
 * harmless by construction — the host keeps one action id per request, so the command answers the
 * report it already has instead of filing another. Do not add `disabled` as a "fix".
 *
 * **A refusal never stands beside a report.** It is drawn only where the row reads none back, at
 * render time and not only by what the host clears, because a render-time truth cannot race a
 * refresh: `report_open` is refused precisely when the server already holds his report, and the
 * next reading brings it back for the row to show alone.
 */
function ReportBlock({
  request,
  stage,
  songs,
  words,
  locale,
}: {
  readonly request: SongGuestRequest
  readonly stage: ReturnType<typeof songStage>
  readonly songs: Binding
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
}) {
  const [open, setOpen] = useState(false)
  const [tapped, setTapped] = useState<SongReportReason | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const readBack = useRef<HTMLParagraphElement>(null)
  const report = request.report
  const sending = songs.reporting === request.id
  const refusal =
    songs.reportRefusal !== null && songs.reportRefusal.requestId === request.id
      ? songs.reportRefusal.code
      : null
  // Only where there is something to report: a card step has had nothing happen yet, and a hold is
  // not money taken. On every other stage it is offered — a guest who heard his song while the DJ
  // never marked it can only say so from a waiting row, and one who reads his bank's pending hold
  // as money taken reports it early; staff answer with the money's own history beside them.
  // `report === null` is the server's own word too (`canReport` is false once one exists), and it is
  // tested here as well so that the row can never draw a button beside a report it is showing.
  const offered = request.canReport && request.report === null && stage.kind !== 'card'
  // The venue's reply is what closes a report, so a closed one without it is drawn as still open
  // rather than as an empty frame under "The venue replied:".
  const closed = report !== null && report.state === 'closed' && report.reply !== null
  const hasReport = report !== null
  // Focus (#763's lesson): to the list's heading when it opens, back to the button on Close, and to
  // the read-back line when the report arrives, because the list and the button go with it.
  const before = useRef({ open: false, hasReport })
  useEffect(() => {
    const was = before.current
    before.current = { open, hasReport }
    if (hasReport && !was.hasReport) readBack.current?.focus()
    else if (open && !was.open) heading.current?.focus()
    else if (!open && was.open && !hasReport) button.current?.focus()
  }, [open, hasReport])
  if (!offered && !hasReport && refusal === null) return null
  return (
    <div data-testid="song-report">
      {offered && !open ? (
        <button
          type="button"
          ref={button}
          className="sg-quiet"
          data-testid="song-report-open"
          onClick={() => setOpen(true)}
        >
          {words.report.button}
        </button>
      ) : null}
      {offered && open ? (
        <div className="sg-field" data-testid="song-report-list">
          <h3 ref={heading} tabIndex={-1}>
            {words.report.heading}
          </h3>
          {reportReasons(request).map((reason) => (
            <button
              key={reason}
              type="button"
              className="sg-quiet"
              data-testid="song-report-reason"
              data-reason={reason}
              aria-busy={sending && tapped === reason}
              onClick={() => {
                setTapped(reason)
                songs.report(request.id, reason)
              }}
            >
              {sending && tapped === reason ? words.decide.sending : words.report.reasons[reason]}
            </button>
          ))}
          <button
            type="button"
            className="sg-quiet"
            data-testid="song-report-close"
            onClick={() => setOpen(false)}
          >
            {words.report.close}
          </button>
        </div>
      ) : null}
      {report !== null && !closed ? (
        <p
          ref={readBack}
          tabIndex={-1}
          role="status"
          data-testid="song-report-filed"
          data-report-state={report.state}
        >
          {words.report.open(words.report.reasons[report.reason])}
        </p>
      ) : null}
      {report !== null && closed ? (
        <div data-testid="song-report-reply">
          {/* Not a live region: the reply is read where it stands, and the open line it replaces
              was the one announcement this block makes. */}
          <p ref={readBack} tabIndex={-1} className="sg-hint">
            {words.report.replied}
          </p>
          <p>{report.reply}</p>
        </div>
      ) : null}
      {refusal !== null && !hasReport ? (
        <p role="alert" className="sg-refusal" data-testid="song-report-refusal">
          {songReportRefusalText(refusal, locale)}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Tonight's queue, as the whole room reads it (#528; rows 1.3, 1.5, 1.10, D166). One button per
 * waiting request: asking for it too moves it up, because the queue is ordered by how many distinct
 * guests have asked for a song. A join takes the kind of the request it joins (D196) and, where it
 * is paid, tonight's price (D197) — so a free row's button holds nothing and names no amount.
 *
 * **No amount belongs to a request here** (row 1.3): no entry carries one, there is no total and
 * nothing says what anybody paid. The one figure on the panel is tonight's own price, said on each
 * paid row's button, where they are about to commit to it.
 *
 * **A request with the DJ is not offered a button.** It no longer moves (that set has no order
 * inside it, D164), so a button there would take money for a place that cannot change.
 *
 * **A guest counts once** (D166): a request they already asked for says so instead of offering
 * them a second ask, and the command refuses one anyway (`already_supporting`).
 */
function Queue({
  songs,
  state,
  words,
  locale,
  canSupport,
}: {
  readonly songs: Binding
  readonly state: State
  readonly words: Words
  readonly locale: SongsHostProps['view']['locale']
  /**
   * The venue is taking requests and can take a payment: without that nothing may take a second
   * ask.
   */
  readonly canSupport: boolean
}) {
  const id = useId()
  const queue = songs.queue
  if (queue === null) return null
  const price = state.price
  const listed = queue.withDj.length + queue.waiting.length
  const beyond = queue.waitingTotal - queue.waiting.length
  /** Free requests are in play: the door is open, or free rows made earlier are still waiting. */
  const mixed = state.freeRequests || queue.waiting.some((i) => i.place === null)
  /**
   * Tonight's price, which is what a paid join is charged (D197), or null where the venue has set
   * none — so `amount === null` is `price === null`, and a join there is free whatever the row was
   * asked at and whichever door was chosen (`ask.ts`: a cleared price takes nothing, D197, D199).
   */
  const amount = price === null ? null : songAmountText(price.requestMinor, price.currency, locale)
  return (
    <Panel label={words.queue.title} labelledBy={`${id}-title`}>
      <h2 id={`${id}-title`}>{words.queue.title}</h2>
      {listed === 0 ? <p className="sg-note sg-top-8">{words.queue.empty}</p> : null}
      {canSupport && queue.waiting.length > 0 ? (
        <p className="sg-hint sg-top-8">
          {/* With no price set every request is free (D196), so what is left of the line is the one
              thing still true of it: more guests asking moves a song up the free block (D193).
              With a price, each row's own button says what that join costs, so the line names no
              amount; it only adds the order of the two kinds once free requests are in play.
              **Both halves of `mixed` are needed.** With the door open and no free row yet, a guest
              can still make one from the decide step, so "paid go ahead of free" is the rule they
              are about to meet; with the door shut after free rows were made, those rows still wait
              behind the paid ones. `place === null` on a *waiting* row means free (D165) — the
              with-DJ rows come from their own list — so reading it publishes nothing new. */}
          {price === null
            ? words.queue.hintFree
            : mixed
              ? words.queue.hintMixed
              : words.queue.hintPriced}
        </p>
      ) : null}
      {listed === 0 ? null : (
        <ul className="sg-queue">
          {[
            ...queue.withDj.map((item) => ({ item, withDj: true })),
            ...queue.waiting.map((item) => ({ item, withDj: false })),
          ].map(({ item, withDj }) => {
            /**
             * What the join button says and what a screen reader calls it. The button is drawn only
             * on a waiting row (`!withDj` below), so there `place === null` is freeness (D165) and
             * nothing else — see the note on the place line above. A paid row names **tonight's**
             * price, the one its join is charged (D197), never the row's own: the queue file carries
             * no amount (rule 3) and showing one would say what another guest paid (D162). Each
             * accessible name opens with the visible label (WCAG 2.5.3).
             */
            const joinFree = {
              label: words.queue.supportFree,
              name: words.queue.supportSongFree(item.title, item.artist),
            }
            const joinPaid = (at: string) => ({
              label: words.queue.supportPaid(at),
              name: words.queue.supportSongPaid(item.title, item.artist, at),
            })
            // While this join's changed price is being confirmed, the button is for that one (D222).
            const change = songs.priceChange?.songRequestId === item.id ? songs.priceChange : null
            const minor =
              change?.newMinor ?? (price === null || item.place === null ? 0 : price.requestMinor)
            const join =
              change !== null
                ? minor === 0
                  ? joinFree
                  : joinPaid(songAmountText(minor, change.currency, locale))
                : amount === null
                  ? {
                      label: words.queue.support,
                      name: words.queue.supportSong(item.title, item.artist),
                    }
                  : item.place === null
                    ? joinFree
                    : joinPaid(amount)
            return (
              <li key={item.id} data-testid="queue-item" className="sg-queue-item">
                <p className="sg-song">{item.title}</p>
                <p className="sg-artist">{item.artist}</p>
                {/* Not a live region: the whole room's list refreshes, and a reader announcing every
                    row of it says nothing useful. The guest's own request lines keep theirs.
                    **Which list it came from says whether it is with the DJ**, never a missing
                    place: a free request has no place whatever it is doing (D165), so reading one as
                    "with the DJ" would put the whole of a price-less venue's queue in the DJ's set
                    and take every second ask off it (D196).
                    **That split is what makes the free line safe** (#992): `place === null` means
                    two different things in the published file — a free request in `waiting` (D165)
                    and *every* row under `with_dj`, paid ones included (D164) — so only a row that
                    reached the second branch is known to be free. Do not fold the two tests
                    together, or a paid row with the DJ is marked free.
                    At a price-less venue the line is left off: there every request is free (D196),
                    so saying it of each row says nothing. */}
                {withDj ? (
                  <p className="sg-place">{words.queue.withDj}</p>
                ) : item.place === null ? (
                  amount === null ? null : (
                    <p className="sg-place">{words.queue.freeRow}</p>
                  )
                ) : (
                  <p className="sg-place">{words.queue.place(item.place)}</p>
                )}
                <p className="sg-hint">{words.queue.wanted(item.supporters)}</p>
                {item.mine ? (
                  <p data-testid="queue-mine" className="sg-hint">
                    {words.queue.mine}
                  </p>
                ) : null}
                {canSupport && !withDj && !item.mine ? (
                  <SendAtPrice
                    testId="queue-support"
                    button={{
                      className: change === null ? 'sg-quiet' : 'sg-btn',
                      'aria-label': join.name,
                      disabled: songs.supporting !== null,
                      'aria-busy': songs.supporting === item.id,
                      onClick: () => songs.support(item.id, minor),
                      children: songs.supporting === item.id ? words.queue.supporting : join.label,
                    }}
                    change={changedAmounts(change, words, locale)}
                    words={words.priceChanged}
                    classes={CHANGED}
                    onBack={songs.stepBack}
                  />
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {beyond > 0 ? <p className="sg-hint sg-top-8">{words.queue.more(beyond)}</p> : null}
      {/* The hold rule is a statement about money held, so it shows only while a paid join button
          is on screen: a waiting row with a place (D165) that is not the guest's own, because the
          button's own gate is `canSupport && !withDj && !item.mine` and a with-DJ row is offered
          none. A second ask on a free request holds nothing (D196), so with no price set, or a
          list whose every joinable row is free, the rule has nothing to say (#1020). */}
      {canSupport && price !== null && queue.waiting.some((i) => i.place !== null && !i.mine) ? (
        <HoldRule words={words} minutes={state.releaseMinutes} />
      ) : null}
      {/* The room's list is a block of provider-sourced titles, so it owes the mark once at its
          foot, as search and decide do (D182 point 6, Martin 12-04). It is the page's only mark in
          the states that draw this panel and nothing else — a closed door with no requests of their
          own. Unlike search, it is gated: an empty list shows no title, so it owes nothing. */}
      {listed > 0 ? <SongMark words={words} /> : null}
    </Panel>
  )
}

/** One of his own requests, drawn from the stage the host's reading puts it at. */
function Mine({
  request,
  songs,
  state,
  words,
  view,
  canAskAgain,
  greetingsOn,
}: {
  readonly canAskAgain: boolean
  /** The venue still takes greetings, at a price or free: another may be ordered (D203). */
  readonly greetingsOn: boolean
  readonly request: SongGuestRequest
  readonly songs: Binding
  readonly state: State
  readonly words: Words
  readonly view: SongsHostProps['view']
}) {
  const stage = songStage(request)
  const locale = view.locale
  const strings = stringsFor(locale)
  const paying = songs.payment?.requestId === request.id ? songs.payment : null
  const form = paying?.reply?.form ?? null
  // The deadline as the venue's clock shows it, never the phone's zone.
  const endsText = form === null ? null : songFormEndsText(form.endsAt, state.timeZone, locale)
  // A greeting with no song under it: its own heading and lines, and no song's place or "played".
  const onItsOwn = request.kind === 'greeting'
  // Is the greeting panel on the screen right now, for a row that is one? The row's own greeting
  // button follows it, so it never promises a step the screen cannot take. With a song open the
  // panel is not drawn, so neither is the button.
  const greetingPanelDrawn = onItsOwn && greetingsOn && songs.picked === null
  const line = greetingLine(request, stage, words.mine)
  const note = stage.kind === 'card' ? null : (stage.note ?? null)
  // The song a greeting was asked to be read with, where it was one of this guest's own (D203).
  const attachedRow =
    request.attachedToId === null
      ? undefined
      : state.mine.find((one) => one.id === request.attachedToId)
  const attachedTitle =
    attachedRow === undefined ? null : (attachedRow.title ?? words.mine.unknownSong)
  return (
    <li data-testid="song-request" data-stage={stage.kind} className="sg-request">
      <p className="sg-song">
        {request.kind === 'greeting'
          ? words.mine.greetingTitle
          : (request.title ?? words.mine.unknownSong)}
      </p>
      {request.artist !== null ? <p className="sg-artist">{request.artist}</p> : null}
      {attachedTitle === null ? null : (
        <p className="sg-artist" data-testid="greeting-song">
          {words.mine.greetingSong(attachedTitle)}
        </p>
      )}
      {stage.kind === 'card' ? (
        <div>
          <h3>{words.card.title}</h3>
          {form === null ? (
            <p role="status">{words.card.preparing}</p>
          ) : (
            <>
              {/* The card step of a greeting bought on a song the DJ already has pays for the
                  greeting (D200), and the ordinary line's promise that the request now joins the
                  queue is untrue of it: the DJ has the song already. */}
              <p>{onItsOwn ? words.card.textGreeting : words.card.text}</p>
              {endsText === null ? null : <p className="sg-hint">{words.card.by(endsText)}</p>}
              {songs.payForm === undefined ? null : (
                <div className="sg-form" data-testid="song-card-form">
                  <FormSlot
                    slot={songs.payForm}
                    label={words.card.pay(
                      songAmountText(request.amountMinor, request.currency, locale),
                    )}
                    buttonClass="sg-btn"
                    locale={locale}
                    failedText={words.card.failed}
                  />
                </div>
              )}
            </>
          )}
        </div>
      ) : null}
      {stage.kind === 'waiting' && !onItsOwn ? (
        <p data-testid="song-place" className="sg-place" role="status">
          {stage.place === null ? words.mine.waiting : words.mine.place(stage.place)}
        </p>
      ) : null}
      {stage.kind === 'with_dj' ? (
        <p data-testid="song-place" className="sg-place" role="status">
          {words.mine.withDj}
        </p>
      ) : null}
      {stage.kind === 'played' && !onItsOwn ? (
        <p className="sg-place" role="status">
          {stage.outcome === null ? words.mine.played : strings.services.songMoney[stage.outcome]}
        </p>
      ) : null}
      {line === null ? null : (
        <p data-testid="greeting-line" role="status">
          {line}
        </p>
      )}
      {(stage.kind === 'waiting' || stage.kind === 'with_dj' || stage.kind === 'card') &&
      !request.ownFree &&
      note === null ? (
        <HoldRule words={words} minutes={state.releaseMinutes} greeting={onItsOwn} />
      ) : null}
      {stage.kind === 'ended' && stage.outcome !== null ? (
        <div>
          <p className="sg-place">
            {endedMoneyWord(
              stage.outcome,
              strings.services.songMoney,
              words.mine,
              onItsOwn,
              request.ownFree,
            )}
          </p>
          {stage.release === 'none' ? null : stage.outcome === 'notInTime' ? (
            <p data-testid="hold-released">
              {/* A greeting on its own needs its own sentence: the song's says *played*, in the feminine. */}
              {/* No role="status": the change from pending to done is quiet (#770). */}
              {stage.release === 'pending'
                ? onItsOwn
                  ? words.mine.greetingReleasingNotInTime(state.releaseMinutes)
                  : words.mine.releasingNotInTime(state.releaseMinutes)
                : onItsOwn
                  ? words.mine.greetingReleasedNotInTime(state.releaseMinutes)
                  : words.mine.releasedNotInTime(state.releaseMinutes)}
            </p>
          ) : stage.outcome === 'notPlayed' ||
            stage.outcome === 'withdrawn' ||
            stage.outcome === 'nightEnded' ? (
            <p data-testid="hold-released">
              {stage.release === 'pending' ? words.mine.releasing : words.mine.released}
            </p>
          ) : null}
        </div>
      ) : null}
      {/* A payment Restro lost access to (#1290): the row's second line, under its place or its
          headline. The hold's rule is not drawn beside it, because it says the money is taken when
          the song plays. */}
      {note === null ? null : <p data-testid="money-note">{words.mine.moneyNote[note]}</p>}
      {greetingPanelDrawn && (stage.kind === 'played' || stage.kind === 'ended') ? (
        <button
          type="button"
          className="sg-quiet"
          onClick={() => {
            const field = document.querySelector<HTMLElement>('[data-song-greeting]')
            field?.focus()
            field?.scrollIntoView?.({ block: 'center' })
          }}
        >
          {words.mine.anotherGreeting}
        </button>
      ) : null}
      {!onItsOwn && canAskAgain && (stage.kind === 'played' || stage.kind === 'ended') ? (
        <button
          type="button"
          className="sg-quiet"
          onClick={() => document.querySelector<HTMLElement>('[data-song-search]')?.focus()}
        >
          {words.mine.another}
        </button>
      ) : null}
      {request.canWithdraw && stage.kind !== 'ended' ? (
        <button
          type="button"
          className="sg-quiet"
          disabled={songs.withdrawing === request.id}
          aria-busy={songs.withdrawing === request.id}
          onClick={() => songs.withdraw(request.id)}
        >
          {songs.withdrawing === request.id ? words.mine.withdrawing : words.mine.withdraw}
        </button>
      ) : null}
      {/* His own report, last on the row: the quiet way out when something went wrong (#530). */}
      <ReportBlock request={request} stage={stage} songs={songs} words={words} locale={locale} />
    </li>
  )
}

/** The Editorial Market song screen. */
export function EditorialMarketSongs(props: EditorialMarketSongsProps) {
  const { view, songs, fontStacks, scheme = 'auto', legal } = props
  const locale = view.locale
  const words = stringsFor(locale).songs
  const state = songs.state
  // Computed once, so the note's presence and its text cannot drift apart (#784).
  const note = state === null ? null : joinedNote(songs.joined, state.mine, words)
  const open = state?.door === 'open'
  // **A venue that has set no price takes every request free** (D196), so the step needs no card
  // and no payment account: `canPay` is asked only where there is an amount to take. With a price
  // set, a venue that cannot take a payment takes no paid request.
  const paysOrFree = state !== null && open && (state.price === null || state.canPay)
  // The free door takes no money either, so it stays open without a payment account.
  const canAsk = paysOrFree || (state !== null && open && state.freeRequests)
  // A greeting on its own is sent from its own panel, which shows where the venue takes greetings
  // and either prices one or gives that kind away (D196); the refused line's button follows the
  // same condition (D169). The greeting's own price is the one asked, never the song's: the order
  // reads that one too, and a venue may have set a song price with no greeting price.
  // **A payment account is asked only of a greeting that has a price** (#1142): a greeting given
  // away takes no money, and the order accepts it without an account, so the song's `canAsk` is
  // not this panel's gate.
  const greetingPriced = state !== null && state.price?.greetingMinor != null
  const greetingsOn =
    state !== null &&
    open &&
    state.greetings &&
    (greetingPriced ? state.canPay : state.freeGreetings)
  const page = useRef<HTMLElement>(null)
  const picked = songs.picked
  const wasPicked = useRef(picked !== null)
  // Leaving the decision ("Choose another song", or a sent ask) puts the focus back on the search.
  useEffect(() => {
    if (wasPicked.current && picked === null) {
      page.current?.querySelector<HTMLElement>('[data-song-search]')?.focus()
    }
    wasPicked.current = picked !== null
  }, [picked])

  let body: ReactNode
  if (songs.stage === 'failed' || (songs.stage === 'ready' && state === null)) {
    body = (
      <div className="sg-stack">
        <p role="alert">{words.loadFailed}</p>
        <button type="button" className="sg-btn sg-top-0" onClick={songs.retry}>
          {words.retry}
        </button>
      </div>
    )
  } else if (state === null) {
    body = (
      <p role="status" className="sg-note sg-top-16">
        {stringsFor(locale).guest.loading}
      </p>
    )
  } else {
    body = (
      <>
        {state.door === 'off' ? null : <p className="sg-intro">{words.intro}</p>}
        <div className="sg-stack">
          {state.door === 'off' ? (
            <Panel label={words.off.title}>
              <h2>{words.off.title}</h2>
              <p>{words.off.text}</p>
            </Panel>
          ) : null}
          {state.door === 'closed' ? (
            <Panel label={words.closed.title}>
              <h2>{words.closed.title}</h2>
              <p>{words.closed.text}</p>
            </Panel>
          ) : null}
          {/* No notice where the venue has set no price: that venue takes every request free
              (D196), and the screen behind this line is the one a guest can use. Nor where the free
              door is open: the line says requests cannot be taken, and free ones can. */}
          {open && state.price !== null && !state.canPay && !state.freeRequests ? (
            <p role="status" className="sg-note">
              {words.cannotPay}
            </p>
          ) : null}
          {canAsk && songs.picked === null ? <Search songs={songs} words={words} /> : null}
          {greetingsOn && songs.picked === null ? (
            <GreetingOnly songs={songs} state={state} words={words} locale={locale} />
          ) : null}
          {canAsk && songs.picked !== null ? (
            <Decide songs={songs} state={state} words={words} locale={locale} />
          ) : null}
          {songs.picked === null && note !== null ? (
            <p role="status" className="sg-note">
              {note}
            </p>
          ) : null}
          {songs.refusal !== null && songs.picked === null ? (
            <p role="alert" className="sg-refusal sg-top-0">
              {words.refusal[songs.refusal]}
            </p>
          ) : null}
          {state.mine.length > 0 ? (
            <section aria-label={words.mine.title}>
              <h2 className="sg-heading">{words.mine.title}</h2>
              <SongMark words={words} />
              <ul className="sg-mine">
                {state.mine.map((request) => (
                  <Mine
                    key={request.id}
                    request={request}
                    songs={songs}
                    state={state}
                    words={words}
                    view={view}
                    canAskAgain={canAsk && songs.picked === null}
                    greetingsOn={greetingsOn}
                  />
                ))}
              </ul>
            </section>
          ) : null}
          {/* The room's own list, and the one button that adds an ask to a song already asked for
              (#528). Not drawn while he is deciding on a song: that screen is his alone. */}
          {state.door !== 'off' && songs.picked === null ? (
            <Queue
              songs={songs}
              state={state}
              words={words}
              locale={locale}
              canSupport={paysOrFree}
            />
          ) : null}
        </div>
      </>
    )
  }

  return (
    <div
      className="rm"
      data-face="editorial-market"
      data-page="songs"
      data-scheme={scheme}
      {...designAttributes(view.design)}
      lang={bcp47(locale)}
      style={
        {
          ...themeVariables(view.theme, fontStacks),
          ...designVariables(view.design, fontStacks),
        } as CSSProperties
      }
    >
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: constant stylesheets from css.ts and songs-css.ts, no user input; React would escape `>` and quotes in them */}
      <style dangerouslySetInnerHTML={{ __html: EDITORIAL_CSS + SONGS_CSS }} />
      <main className="sg-page" ref={page}>
        {state === null ? null : <p className="sg-venue">{state.venueName}</p>}
        <h1 className="sg-title">{words.title}</h1>
        {body}
        <SongTerms words={words} locale={locale} legal={legal} />
      </main>
    </div>
  )
}
