// A guest's own link to his booking, as the Editorial Market's booking screen draws it (#579; spec
// #322 stories 8 and 34): the night, the hour, the party, the spots and how it stands, and a Cancel
// while the night is still to come. Nothing about anyone else, no phone, no note.
//
// Cancel asks once, saying the club will be told and that the link cannot undo it. The booking
// shows cancelled only once the host says the server did it (D72: no local success). Once the night
// has started, a change is a call to the club. A link that opens nothing gets one plain page,
// whatever the reason.
//
// Where the club asks a prepayment that is still to pay ("Prepayment pending", #583), the link says
// the amount and offers to pay it: the host then opens the booking page's own card form, and the
// link shows the card held only once the server says so. Where the venue can email the
// prepayment's receipt, the pay step asks "Email me the receipt" as the booking page does (#668).

import {
  bookingNightLabel,
  type GuestLinkBinding,
  type GuestLinkBooking,
  guestLinkPrepaymentAmount,
  type Locale,
  prepaymentStopText,
  stringsFor,
} from '@restro/shell'
import { useEffect, useId, useRef, useState } from 'react'

/** The body of the booking screen for a guest's own link. */
export function GuestLinkBody({
  link,
  locale,
}: {
  readonly link: GuestLinkBinding
  readonly locale: Locale
}) {
  const words = stringsFor(locale).bookingLink
  const id = useId()
  // The one question before a cancel is open.
  const [asking, setAsking] = useState(false)
  // This page sent the cancel: once the server says the booking is cancelled, the page says so.
  const [sent, setSent] = useState(false)
  // The guest's "Email me the receipt" tick on the pay step (#668), unticked as the booking page's.
  const [receiptByEmail, setReceiptByEmail] = useState(false)
  const done = useRef<HTMLParagraphElement>(null)
  const booking = link.stage === 'shown' ? link.booking : null
  const cancelledHere = sent && booking?.state === 'cancelled'

  useEffect(() => {
    if (cancelledHere) done.current?.focus()
  }, [cancelledHere])

  if (link.stage === 'loading') {
    return (
      <p className="bk-intro" role="status">
        {stringsFor(locale).guest.loading}
      </p>
    )
  }
  if (link.stage === 'failed') {
    return (
      <section className="bk-answer">
        <p>{words.loadFailedText}</p>
        <div className="bk-link-actions">
          <button className="bk-quiet" type="button" onClick={link.retry}>
            {words.retry}
          </button>
        </div>
      </section>
    )
  }
  if (booking === null) {
    return (
      <section className="bk-answer" aria-labelledby={`${id}-gone`}>
        <h2 id={`${id}-gone`}>{words.goneTitle}</h2>
        <p>{words.goneText}</p>
      </section>
    )
  }

  const refusal = link.refusal === null ? null : words.refusals[link.refusal]
  const open = booking.state === 'requested' || booking.state === 'confirmed'
  const pay = link.pay
  // The card was charged after all: that line stands alone, and nothing asks for money (#1290).
  const charged = booking.prepaymentEnded === 'charged'
  // While card payments are stopped this line stands in the pay step's place (#1290).
  const stopped =
    charged || booking.prepaymentStopped === undefined
      ? null
      : prepaymentStopText(
          booking.prepaymentStopped.state,
          guestLinkPrepaymentAmount(booking.prepaymentStopped, locale),
          stringsFor(locale).booking,
        )
  // The receipt by email: one tick above the Pay button, only where the venue can send one.
  const offersReceiptEmail = booking.prepayment?.receiptEmail === true
  return (
    <>
      <dl className="bk-facts">
        {facts(booking, locale, words).map(([label, value]) => (
          <div className="bk-fact" key={label}>
            <dt className="bk-fact-label">{label}</dt>
            <dd className="bk-fact-value">{value}</dd>
          </div>
        ))}
      </dl>
      {cancelledHere ? (
        <p className="bk-link-note" role="status" ref={done} tabIndex={-1}>
          {words.cancelledText}
        </p>
      ) : null}
      {open && booking.nightStarted ? <p className="bk-link-note">{words.nightStarted}</p> : null}
      {refusal === null ? null : (
        <p className="bk-refusal bk-link-note" role="alert">
          {refusal}
        </p>
      )}
      {booking.prepaymentEnded === undefined ? null : (
        <p className="bk-link-note" data-part="booking.prepayment">
          {ENDED_LINE[booking.prepaymentEnded](stringsFor(locale).booking.prepayment)}
        </p>
      )}
      {stopped === null ? null : (
        <p className="bk-link-note" data-part="booking.prepayment">
          {stopped}
        </p>
      )}
      {charged || booking.prepaymentRefunded === undefined ? null : (
        <p className="bk-link-note" data-part="booking.prepayment">
          {stringsFor(locale).booking.prepayment.refunded(
            guestLinkPrepaymentAmount(booking.prepaymentRefunded, locale),
          )}
        </p>
      )}
      {charged || booking.prepayment === null || stopped !== null ? null : (
        <section
          className="bk-prepayment"
          data-part="booking.prepayment"
          aria-labelledby={`${id}-prepay`}
        >
          <h2 className="bk-label" id={`${id}-prepay`}>
            {words.prepaymentTitle}
          </h2>
          <p>{words.prepaymentText(guestLinkPrepaymentAmount(booking.prepayment, locale))}</p>
          {link.payFailed === true ? (
            <p className="bk-refusal bk-link-note" role="alert">
              {words.payFailed}
            </p>
          ) : null}
          {booking.prepayment.canPay && pay !== undefined ? (
            <>
              {offersReceiptEmail ? (
                <label className="bk-tick" data-part="booking.receipt-email">
                  <input
                    type="checkbox"
                    checked={receiptByEmail}
                    onChange={(event) => setReceiptByEmail(event.target.checked)}
                  />
                  <span>{stringsFor(locale).booking.prepayment.receiptEmail}</span>
                </label>
              ) : null}
              <div className="bk-link-actions">
                <button
                  className="bk-send"
                  type="button"
                  disabled={link.paying === true || link.cancelling}
                  onClick={() => pay(offersReceiptEmail && receiptByEmail)}
                >
                  {link.paying === true ? words.payStarting : words.pay}
                </button>
              </div>
            </>
          ) : null}
        </section>
      )}
      {booking.canCancel ? (
        <div className="bk-link-actions">
          {asking ? (
            <>
              <p className="bk-ask" id={`${id}-ask`}>
                {words.confirmText}
              </p>
              <button
                className="bk-send"
                type="button"
                aria-describedby={`${id}-ask`}
                disabled={link.cancelling}
                onClick={() => {
                  setSent(true)
                  link.cancel()
                }}
              >
                {link.cancelling ? words.cancelling : words.confirm}
              </button>
              <button
                className="bk-quiet"
                type="button"
                disabled={link.cancelling}
                onClick={() => setAsking(false)}
              >
                {words.keep}
              </button>
            </>
          ) : (
            <button className="bk-quiet" type="button" onClick={() => setAsking(true)}>
              {words.cancel}
            </button>
          )}
        </div>
      ) : null}
    </>
  )
}

/** The line of each ending of the prepayment (D213, #1290). */
const ENDED_LINE: Record<
  NonNullable<GuestLinkBooking['prepaymentEnded']>,
  (words: ReturnType<typeof stringsFor>['booking']['prepayment']) => string
> = {
  not_charged: (words) => words.notCharged,
  checking: (words) => words.checking,
  charged: (words) => words.chargedLate,
}

/** The lines the link shows, in order: the night, the hour, the party, the spots, the state. */
function facts(
  booking: GuestLinkBooking,
  locale: Locale,
  words: ReturnType<typeof stringsFor>['bookingLink'],
): ReadonlyArray<readonly [string, string]> {
  return [
    [words.night, bookingNightLabel(booking.night, locale)],
    [words.time, booking.time],
    ...(booking.partySize === null ? [] : [[words.partySize, String(booking.partySize)] as const]),
    ...(booking.spots.length === 0 ? [] : [[words.spots, booking.spots.join(', ')] as const]),
    [words.state, words.states[booking.state]],
  ]
}
