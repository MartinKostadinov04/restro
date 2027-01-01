// The bag sheet (`#bag`): the table's shared order (D117, D121). Every phone at the table sees and
// edits the same lines, so the sheet draws `state.order` and marks no line as "mine"; the face
// keeps no draft of its own and shows what the host's state says (D72). Names and prices are looked
// up in the current view model whenever it is drawn, so a price change or a sold-out dish shows at
// once. The total is an estimate, labelled so; the bill that follows is the host's.
//
// From top to bottom: the weak-connection line or D120's lost-Send line, why the order is hidden
// (no location pass, with the guest's own "Allow location"), the host's words when ordering is
// paused, the table closed, last orders or the venue closed for tonight, the last refusal, the
// lines (each with its steppers and Remove, a removed line's Undo, the earlier order's Restore),
// Send (or the duplicate check, or the price popup, D222) and the table's sent orders with their
// states and the "Show this to your waiter" card.
//
// Send says how many items go and waits for the host. A line the live overlay shows sold out, or
// that the POS refused as out of stock, stays on the order marked, and the button then says "Send
// the other N". There is no cancel after Send (D116). An error, a timeout or a lost answer keeps
// the order and says D120's line (call a waiter, with the reference where there is one): the order
// may already be in the POS, so there is no "Try again" and no re-send for a few minutes. While the
// phone is offline Send is greyed with the weak-connection line (D121). While ordering is paused
// (D120) Send is drawn and greyed under the pause's own line; the lines stay editable.

import {
  payFirstWords,
  payMoney,
  priceStopCardText,
  refusalText,
  sentWords,
  stringsFor,
} from '@restro/shell'
import { useEffect, useId, useRef, useState } from 'react'

import { Photo, Text } from '../parts'
import { newActionId } from './command'
import { LocationNeeded } from './location-sheet'
import { Stepper } from './parts'
import { PaymentScreen } from './pay-sheet'
import { type PriceCheckItem, type Services, useServicesRequired } from './provider'
import { TipRow } from './tip-row'

/** A line's name when only its item id is at hand: the menu's, or the hidden item's (D131). */
function lineName(o: Services, itemId: string): string {
  return (
    o.items.get(itemId)?.name.text ?? o.view.hiddenItems[itemId]?.name.text ?? o.words.otherItem
  )
}

/** The notices of the host about ordering itself: paused, closed, and the venue's night (#79, #82). */
function OrderingNotes({ o }: { readonly o: Services }) {
  const { words, state } = o
  const ordering = state.ordering?.state ?? 'on'
  const night = state.ordering?.night
  return (
    <>
      {/* A Send over the phone limit pauses the table, and its own line already says so (S10). */}
      {ordering === 'paused' && !o.noticeIsPhoneLimit ? (
        <p className="ro-notice" data-slot="ordering.paused">
          {words.orderingPaused}
        </p>
      ) : null}
      {night?.state === 'last_orders' && night.at !== null ? (
        <p className="ro-notice" data-last-orders="">
          {words.lastOrdersAt(night.at)}
        </p>
      ) : null}
      {night?.state === 'closed' ? (
        <p className="ro-notice" data-ordering-closed-tonight="">
          {words.orderingClosedTonight}
        </p>
      ) : null}
      {night?.state === 'not_open' ? (
        <p className="ro-notice" data-ordering-not-open="">
          {words.refusals.ordering_closed}
        </p>
      ) : null}
      {night?.state === 'opens_later' && night.at !== null ? (
        <p className="ro-notice" data-ordering-opens-later="">
          {words.orderingOpensAt(night.at)}
        </p>
      ) : null}
    </>
  )
}

/**
 * While the phone has no location pass the host has no order and no bill: why, and the guest's own
 * "Allow location" (it brings the consent sheet back after "Not now" or "Stop location check").
 * The stop control is the sheet's own, drawn for every service screen (sheets.tsx, DA-9).
 */
function LocationNotes({ o }: { readonly o: Services }) {
  const location = o.state.location ?? null
  if (location === null || location.prompt !== 'none' || location.state !== 'needed') return null
  return <LocationNeeded />
}

/** The table's sent orders, each with its state, and the card to show a waiter (D116, D120, D122 §5). */
function SentOrders({ o }: { readonly o: Services }) {
  const { words, sentOrders, items } = o
  const [shown, setShown] = useState<string | null>(null)
  if (sentOrders.length === 0) return null
  const nameOf = (itemId: string) => items.get(itemId)?.name.text ?? words.otherItem
  const open = sentOrders.find((sent) => sent.id === shown) ?? null
  if (open !== null) {
    return (
      <div
        className="ro-waiter-card"
        role="dialog"
        aria-label={words.showWaiter}
        data-show-waiter=""
      >
        <p className="ro-waiter-ref">{open.ref}</p>
        <p>{open.sentClock}</p>
        <ul>
          {open.lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a sent order's lines never change or reorder
            <li key={`${line.itemId}-${index}`}>
              {line.qty} × {nameOf(line.itemId)}
            </li>
          ))}
        </ul>
        <button type="button" className="ro-ghost" onClick={() => setShown(null)}>
          {words.showWaiterClose}
        </button>
      </div>
    )
  }
  return (
    <section className="ro-sent" data-sent-orders="">
      <ul className="ro-lines">
        {sentOrders.map((sent) => (
          <li key={sent.id} data-sent-order={sent.id} data-sent-state={sent.state}>
            <div className="ro-line-main">
              <small>
                {sent.lines.map((line) => `${line.qty} × ${nameOf(line.itemId)}`).join(', ')}
              </small>
              <strong role="status" className={sent.state === 'unconfirmed' ? 'is-bad' : undefined}>
                {sentWords(sent, words)}
              </strong>
              <div className="ro-line-actions">
                <button type="button" onClick={() => setShown(sent.id)}>
                  {words.showWaiter}
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * The pay-first part under the Send button when it cannot be paid by card now (#293, DA-1; Martin
 * 11-01): the part is greyed with "Your bill is under the minimum for card payment" and, where the
 * venue takes a request for the bill, a "Pay cash" button that calls a waiter with it. The Send
 * button above carries the on-the-bill lines alone, so a friend's beer is never held back.
 *
 * No local success (D72): the button shows pending, then what the host said of the request. An
 * answer that was lost (`pending`) is never success and never "Try again" (D120): the request may
 * have reached the staff, so the guest is told to call a waiter if nobody comes.
 */
function PayFirstBelowMinimum({ o }: { readonly o: Services }) {
  const { words } = o
  const [phase, setPhase] = useState<'idle' | 'sending' | 'sent' | 'lost' | 'failed'>('idle')
  const [refused, setRefused] = useState<string | null>(null)
  // The venue must offer a request for the bill; otherwise the server would refuse the call.
  const offered = o.features.callWaiter?.kinds.includes('bill') === true
  async function payCash() {
    if (phase === 'sending') return
    setPhase('sending')
    setRefused(null)
    const outcome = await o.run({
      kind: 'service.request',
      actionId: newActionId(),
      request: 'bill',
      note: '',
    })
    if (!outcome.ok) {
      setPhase('failed')
      return
    }
    if (outcome.result.status === 'pending') {
      setPhase('lost')
      return
    }
    if (outcome.result.status === 'rejected') {
      setPhase('failed')
      setRefused(refusalText(words, outcome.result.code, { command: 'service.request' }))
      return
    }
    setPhase('sent')
  }
  return (
    <section className="ro-notice" data-slot="pay.first.blocked" data-pay-first-blocked="">
      <span>{words.paying.payFirstBelowMinimum}</span>
      {offered ? (
        <button
          type="button"
          className="ro-ghost"
          data-slot="pay.first.cash"
          disabled={phase === 'sending' || phase === 'sent' || phase === 'lost'}
          onClick={() => void payCash()}
        >
          {words.paying.payCash}
        </button>
      ) : null}
      {phase === 'sending' ? <small role="status">{words.requesting}</small> : null}
      {phase === 'sent' ? <small role="status">{words.requestStates.sent.title}</small> : null}
      {phase === 'lost' ? <small role="alert">{words.callLost}</small> : null}
      {phase === 'failed' ? <small role="alert">{refused ?? words.requestFailed}</small> : null}
    </section>
  )
}

/**
 * The price popup (D222): Send was refused, or the order's payment was stopped, because a price is
 * no longer the one this phone showed. Every changed item at once, and what became of the card where
 * its form had been open (#1479); the guest sends at the new prices, takes an item off, or goes back.
 */
function PriceCheck({
  o,
  items,
  money,
  send,
  disabled,
}: {
  readonly o: Services
  readonly items: readonly PriceCheckItem[]
  readonly money: (minor: number) => string
  /** The main button's words, or null where nothing is left that this Send could carry. */
  readonly send: string | null
  readonly disabled: boolean
}) {
  const { words, locale } = o
  const box = useRef<HTMLDivElement>(null)
  const heading = useId()
  const count = items.length
  const card = priceStopCardText(stringsFor(locale), o.priceCheckCard)
  // It opens where Send was and is taller, and a removed item takes its button with it: the focus
  // brings the popup into view and a screen reader to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: again whenever the number of items changes
  useEffect(() => box.current?.focus(), [count])
  return (
    <div
      ref={box}
      tabIndex={-1}
      className="ro-notice"
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={heading}
      data-price-check=""
    >
      <strong id={heading}>{words.pricesChanged(count)}</strong>
      <ul className="ro-lines">
        {items.map((item) => {
          const name = lineName(o, item.itemId)
          const was = money(item.oldMinor)
          const now = money(item.newMinor)
          return (
            <li key={item.key} data-price-changed={item.itemId}>
              <div className="ro-line-main">
                <span aria-hidden="true">{words.priceChangedLine(name, was, now)}</span>
                <span className="rm-sr">{words.priceChangedRead(name, was, now)}</span>
                {item.options.length > 0 ? (
                  <small>
                    {item.options.map((option, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: the options of one line never reorder
                      <span key={index}>
                        {index > 0 ? ' · ' : ''}
                        <Text value={option} page={locale} />
                      </span>
                    ))}
                  </small>
                ) : null}
              </div>
              <div className="ro-line-actions">
                <button
                  type="button"
                  aria-label={`${words.remove}: ${name}`}
                  onClick={() => o.removeChanged(item.key)}
                >
                  {words.remove}
                </button>
              </div>
            </li>
          )
        })}
      </ul>
      {card === null ? null : <p data-slot="price.card">{card}</p>}
      {send === null ? null : (
        <button
          type="button"
          className="ro-primary"
          data-design-part="button"
          disabled={disabled}
          onClick={o.confirmPrices}
        >
          {send}
        </button>
      )}
      <button type="button" className="ro-ghost" onClick={o.cancelPrices}>
        {words.paying.sameNo}
      </button>
    </div>
  )
}

export function BagSheet() {
  const o = useServicesRequired()
  const { words, order, locale, state, sendLost, asked, priceCheck } = o
  const sheet = useRef<HTMLDivElement>(null)
  const sendButton = useRef<HTMLButtonElement>(null)
  // The price popup takes the focused control with it when it closes: the focus goes to Send, or to
  // the order where Send cannot take it. A guest who was elsewhere in the sheet stays there.
  const askingPrices = priceCheck !== null
  const askedPrices = useRef(false)
  useEffect(() => {
    const closed = askedPrices.current && !askingPrices
    askedPrices.current = askingPrices
    if (!closed || document.activeElement !== document.body) return
    sendButton.current?.focus()
    if (document.activeElement === document.body) sheet.current?.focus({ preventScroll: true })
  }, [askingPrices])
  const offline = state.offline === true
  const ordering = state.ordering?.state ?? 'on'
  const night = state.ordering?.night
  const phonesMayOrder =
    night === undefined || night.state === 'open' || night.state === 'last_orders'
  const hasLines = order.lines.length > 0
  // D120: while ordering is paused Send is greyed, not taken away, and the bag stays editable.
  const paused = ordering === 'paused'
  const linePhotos = o.view.design.order?.line_photos === 'shown'
  const plan = o.payFirst
  // The pay-first part the next Send can carry: none while it is under the card minimum (#293,
  // DA-1), where the part is drawn greyed under a Send of the bill lines alone.
  const paying = o.payFirstBlock === null ? plan : null
  const money = (minor: number) => payMoney(minor, o.view.currency, locale)

  // A Send with pay-first lines opens their payment at once (#258, D113): its screens are Pay's, in
  // the sheet the guest is in. The guest leaves them with "Back to the bill" (the order shows again).
  if (state.payment != null && state.payment.mode === 'pay_first') {
    return (
      <PaymentScreen
        payment={state.payment}
        money={(minor) => payMoney(minor, state.payment?.currency ?? o.view.currency, locale)}
      />
    )
  }

  return (
    <div
      ref={sheet}
      tabIndex={-1}
      className="ro-sheet"
      aria-busy={o.sending}
      data-slot="order.sheet"
      data-design-part="order"
    >
      {sendLost !== null && !o.sendLanded ? (
        <div className="ro-notice is-bad" role="alert" data-slot="send.lost" data-send-lost="">
          <span>{words.sendLost}</span>
          {sendLost.ref === null ? null : <small>{words.reference(sendLost.ref)}</small>}
        </div>
      ) : offline ? (
        <p className="ro-notice" role="status" data-slot="send.offline">
          {words.offline}
        </p>
      ) : null}
      <LocationNotes o={o} />
      <OrderingNotes o={o} />
      {o.notice === null ? null : (
        <p className="ro-notice is-bad" role="alert" data-order-notice="">
          {o.notice}
        </p>
      )}

      {/* Beside a sent order's card the empty line would contradict it (lane 3 S18): it invites more. */}
      {order.known && !hasLines ? (
        <p className="ro-empty" data-slot="order.empty">
          {o.sentOrders.length > 0 ? words.addMore : words.emptyOrder}
        </p>
      ) : null}
      {hasLines ? (
        <ul className="ro-lines">
          {order.resolved.lines.map((entry) => {
            const line = order.lines.find((candidate) => candidate.id === entry.line.key)
            if (line === undefined) return null
            const soldOut = order.soldOut(line.itemId)
            const name = entry.item?.name.text ?? entry.hidden?.name.text ?? words.otherItem
            return (
              <li
                key={line.id}
                className={
                  linePhotos && entry.item?.image != null
                    ? 'ro-orderline has-line-photo'
                    : 'ro-orderline'
                }
                data-order-line={line.id}
                data-item-id={line.itemId}
                data-qty={line.qty}
                data-pending={line.pending ? '' : undefined}
                data-sold-out={soldOut ? '' : undefined}
                data-available={entry.available && !soldOut ? 'true' : 'false'}
              >
                {linePhotos && entry.item?.image != null ? (
                  <Photo
                    image={entry.item.image}
                    assetBase={o.assetBase}
                    page={locale}
                    sizes="56px"
                    className="ro-line-photo"
                  />
                ) : null}
                <div className="ro-line-main">
                  <div className="ro-line-head">
                    <strong>
                      {entry.item === null ? name : <Text value={entry.item.name} page={locale} />}
                    </strong>
                    {entry.total === null ? null : <b>{entry.total.text}</b>}
                  </div>
                  {entry.options.length > 0 ? (
                    <small>
                      {entry.options.map((option, index) => (
                        <span key={option.id}>
                          {index > 0 ? ' · ' : ''}
                          <Text value={option.name} page={locale} />
                        </span>
                      ))}
                    </small>
                  ) : null}
                  {line.note === '' ? null : <small>“{line.note}”</small>}
                  {soldOut ? (
                    <small className="ro-flag">{words.lineSoldOut}</small>
                  ) : !entry.available ? (
                    <small className="ro-flag">{words.unavailableLine}</small>
                  ) : null}
                  {line.pending ? <small>{words.saving}</small> : null}
                  {line.mode === 'pay_first' && !line.held ? (
                    <small data-pay-first-line="">{payFirstWords(o.payFirstState, words)}</small>
                  ) : null}
                  {line.held ? <small>{words.heldLine}</small> : null}
                  {line.held ? null : (
                    <div className="ro-line-foot">
                      <div className="ro-line-actions">
                        <button
                          type="button"
                          aria-label={`${words.remove}: ${name}`}
                          onClick={() => void o.remove(line.id)}
                        >
                          {words.remove}
                        </button>
                      </div>
                      <Stepper
                        size="sm"
                        value={line.qty}
                        label={name}
                        words={words}
                        onChange={(qty) => void o.change(line.id, qty - line.qty)}
                      />
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}

      {order.removed.map((line) => (
        <p key={line.id} className="ro-notice" data-removed-line={line.id}>
          <span>{words.removedNamed(lineName(o, line.itemId))}</span>
          <button type="button" className="ro-ghost" onClick={() => void o.undo(line.id)}>
            {words.undo}
          </button>
        </p>
      ))}
      {order.earlier === null ? null : (
        <section className="ro-notice" data-earlier-order="">
          <strong>{words.earlierOrder}</strong>
          <ul>
            {order.earlier.lines.map((line) => (
              <li key={line.id}>
                {lineName(o, line.itemId)} × {line.qty}
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="ro-ghost"
            onClick={() => order.earlier !== null && void o.restore(order.earlier.setAsideAt)}
          >
            {words.restore}
          </button>
        </section>
      )}

      {hasLines ? (
        <div className="ro-sum">
          <span>{words.estimateTotal}</span>
          <b>{order.resolved.total.text}</b>
        </div>
      ) : null}
      {!o.notesAndOptions && hasLines ? (
        <p className="ro-allergy" data-notes-at-staff="">
          {words.notesAtStaff}
        </p>
      ) : null}

      {asked !== null ? (
        <div className="ro-notice" role="alertdialog" aria-modal="false" data-duplicate-check="">
          <span>
            {asked.minutes === null
              ? words.refusals.duplicate_order
              : words.duplicateAsk(asked.minutes)}
          </span>
          <button
            type="button"
            className="ro-primary"
            data-design-part="button"
            onClick={() => void o.sendOrder(asked.of)}
          >
            {words.sendAnother}
          </button>
          <button type="button" className="ro-ghost" onClick={o.cancelAsk}>
            {words.duplicateCancel}
          </button>
        </div>
      ) : (order.sendCount > 0 || plan !== null) &&
        (ordering === 'on' || paused) &&
        phonesMayOrder &&
        sendLost === null ? (
        <>
          {paying !== null && o.state.ordering?.tips === true ? (
            <TipRow
              tip={o.tip.choice}
              other={o.tip.other}
              totals={paying.totals}
              money={money}
              onTip={o.setTip}
              onOther={o.setTipOther}
            />
          ) : null}
          {priceCheck !== null ? (
            <PriceCheck
              o={o}
              items={priceCheck}
              money={money}
              send={
                paying !== null
                  ? words.sendAndPay(money(paying.totals.totalMinor))
                  : order.sendCount > 0
                    ? words.sendNewPrices(priceCheck.length)
                    : null
              }
              disabled={offline || paused || (paying !== null && !paying.totals.tipValid)}
            />
          ) : order.sendCount > 0 || paying !== null ? (
            <button
              ref={sendButton}
              type="button"
              className="ro-primary is-wide"
              data-design-part="button"
              data-send=""
              data-pay-first={paying === null ? undefined : ''}
              disabled={
                o.sending || offline || paused || (paying !== null && !paying.totals.tipValid)
              }
              onClick={() => void o.sendOrder()}
            >
              {o.sending ? (
                <span>{words.sendingNow}</span>
              ) : paying !== null ? (
                // The bill lines go with it ("Send and pay"); with none, it is paying alone ("Pay").
                <span>
                  {order.sendCount > 0
                    ? words.sendAndPay(money(paying.totals.totalMinor))
                    : words.paying.payX(money(paying.totals.totalMinor))}
                </span>
              ) : (
                <span>
                  {order.keptBack
                    ? words.sendOthers(order.sendCount)
                    : words.sendItems(order.sendCount)}
                </span>
              )}
            </button>
          ) : null}
          {paying !== null && !paying.totals.tipValid ? (
            <p className="ro-notice" role="status" data-slot="pay.blocked">
              {words.paying.tipTooBig}
            </p>
          ) : null}
          {/* The pay-first part that cannot be paid by card now, greyed, with "Pay cash" (DA-1). */}
          {plan !== null && o.payFirstBlock === 'below_minimum' ? (
            <PayFirstBelowMinimum o={o} />
          ) : null}
          {/* Its refusal where the bill lines went without it: "Another payment is in progress…". */}
          {o.payFirstRefused === null ? null : (
            <p className="ro-notice is-bad" role="alert" data-slot="pay.first.refused">
              {o.payFirstRefused === 'rate_limited'
                ? words.paying.payFirstBusy
                : refusalText(words, o.payFirstRefused, {
                    command: 'pay.start',
                    minCard: o.state.paying == null ? null : money(o.state.paying.minCardMinor),
                  })}
            </p>
          )}
        </>
      ) : null}

      <SentOrders o={o} />
    </div>
  )
}
