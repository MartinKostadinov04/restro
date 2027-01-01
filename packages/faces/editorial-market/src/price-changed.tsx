// The send button of a step that has a price, and the question that takes its place when that price
// changed before the send arrived (D222 point 6): a booking's prepayment, a song, a greeting, a
// join. Nothing was sent. The guest sees both amounts and sends at the new one with the step's own
// button, or goes back to the form, which keeps what they typed.
//
// The bag's own question (`PriceCheck` in `services/bag-sheet.tsx`) lists several items, each with a
// way to take it off, so it stays its own component; the two behave alike.

import type { AmountChangedStrings } from '@restro/shell'
import { type ComponentProps, useEffect, useId, useRef } from 'react'

/** The classes of the page it stands on: the song screen's or the booking page's own. */
export interface PriceChangedClasses {
  readonly box: string
  readonly back: string
}

export function SendAtPrice({
  button,
  testId,
  change,
  words,
  classes,
  onBack,
}: {
  /**
   * The step's own send button. While the question is open its words and its send are the new
   * price's, which is the caller's to put on it.
   */
  readonly button: ComponentProps<'button'>
  readonly testId?: string | undefined
  /** Both amounts as the page writes them, or null while there is nothing to confirm. */
  readonly change: { readonly was: string; readonly now: string } | null
  readonly words: AmountChangedStrings
  readonly classes: PriceChangedClasses
  readonly onBack: () => void
}) {
  const heading = useId()
  const box = useRef<HTMLDivElement>(null)
  const send = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  const open = change !== null
  const was = change?.was
  const now = change?.now
  // It opens where the button was and is taller, so the focus brings it into view and a screen
  // reader to it, again when the price changed once more. Closed, the button is back in its place
  // and takes the focus the question had, which would otherwise fall to the page body.
  // biome-ignore lint/correctness/useExhaustiveDependencies: again whenever an amount changes
  useEffect(() => {
    if (open) box.current?.focus()
    else if (wasOpen.current && document.activeElement === document.body) send.current?.focus()
    wasOpen.current = open
  }, [open, was, now])
  const sendButton = <button type="button" data-testid={testId} {...button} ref={send} />
  if (change === null) return sendButton
  const busy = button['aria-busy'] === true
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={classes.box}
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={heading}
      data-price-check=""
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || busy) return
        event.stopPropagation()
        onBack()
      }}
    >
      <strong id={heading}>{words.title}</strong>
      <p>
        <span aria-hidden="true">{words.line(change.was, change.now)}</span>
        <span className="rm-sr">{words.read(change.was, change.now)}</span>
      </p>
      {sendButton}
      {/* Not while the confirmation is on its way: going back then would not stop it. */}
      <button type="button" className={classes.back} disabled={busy} onClick={onBack}>
        {words.back}
      </button>
    </div>
  )
}
