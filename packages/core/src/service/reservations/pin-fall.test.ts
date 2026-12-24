// Where the PIN falls, as pure data (ticket #324; D141). What is pinned here is the agreement the
// engine depends on: every reservation command a shared device can run is one of the venue's
// actions, the stored default says the same thing as the commands' own `quickOnSharedDevice`
// flags, the two commands that split by payload split where D141 says ("seat a walk-in" and
// "change the guest count" are taps, writing a booking and editing its details are four digits),
// and a stored value the code no longer understands is ignored rather than taken as a refusal.
import { describe, expect, it } from 'vitest'

import { RESERVATION_COMMANDS } from './commands'
import {
  actionsBehindPin,
  DEFAULT_PIN_FALL,
  fallOf,
  PIN_FALL_ACTIONS,
  PinActionsSchema,
  type PinFallAction,
  pinFallActionOf,
  storedPinActions,
} from './pin-fall'

/**
 * The action every reservation command is, for a payload that carries nothing but what the command
 * needs. Null is "the venue's list does not cover it": the settings and guest-record commands (a
 * PIN never reaches a settings-class permission), the plan and the spots a venue lays out from its
 * own screen, and the worker's sweep, which no person taps at all.
 */
const ACTION_OF: Readonly<Record<string, PinFallAction | null>> = {
  'plan.save': null,
  'plan.remove': null,
  'spot.save': null,
  'spot.remove': null,
  'spot.set_seats': null,
  'reservation_closed_date.add': null,
  'reservation_closed_date.remove': null,
  'spot_kind.save': null,
  'spot_kind.remove': null,
  'reservation_settings.set': null,
  // #577: the booking page's switch is settings-class, and a guest's request has no PIN at all.
  'reservation_online.set': null,
  // #580: what guests may choose and the self-confirm switch are settings-class too.
  'reservation_online_guests.set': null,
  // #609: the club's own websites are settings-class too.
  'reservation_website.add': null,
  'reservation_website.remove': null,
  'reservation.request': null,
  // #579: the guest's own link has no PIN either.
  'reservation.guest_cancel': null,
  'guest.save': null,
  'guest.private_note': null,
  'guest.erase': null,
  'reservation.create': 'create',
  'reservation.edit': 'edit',
  'reservation.cancel': 'cancel',
  // #578: answering an online request writes the booking book (D141 names it).
  'reservation.confirm': 'answer',
  'reservation.decline': 'answer',
  'reservation.delete': 'delete',
  'reservation.restore': 'restore',
  'reservation.copy': 'copy',
  'reservation.set_status': 'status',
  'reservation.put_back': 'put_back',
  'reservation.undo_put_back': 'put_back',
  // The door (#329): marking a party present is the same action as finishing one, its Undo is
  // that action again, "how many came?" is the guest count and a walk-in is a walk-in — so the
  // three new commands need no action of their own.
  'reservation.arrive': 'status',
  'reservation.seat_walk_in': 'walk_in',
  'reservation.set_guests': 'guest_count',
  'reservation.undo_arrival': 'status',
  // #334: the pay rule a party carries is four digits of its own, D141's own line for money.
  'reservation.set_pay_rule': 'pay_rule',
  // #582: the amount Confirm takes is money too; the switch is settings-class, and the worker's
  // steps no person taps.
  'reservation.prepayment_amount': 'pay_rule',
  'reservation.record_money': 'pay_rule',
  'reservation_online_prepayment.set': null,
  // #682: taking the prepayment off the bill is the same settings-class switch (D181).
  'reservation_prepayment_off_bill.set': null,
  'prepayment.hold_created': null,
  'prepayment.check': null,
  'prepayment.cancel': null,
  'prepayment.hold_unknown': null,
  'prepayment.settle': null,
  'prepayment.captured': null,
  // D213: the worker ends one whose account Restro was removed from.
  'prepayment.account_gone': null,
  // #583: the payment link and cash are money on a reservation; the guest's pay step and the
  // worker's warning nobody on staff taps.
  'reservation.send_payment_link': 'payment_link',
  'reservation.paid_in_cash': 'payment_link',
  // D180: the deduction in the POS is money on a reservation.
  'reservation.deducted_at_pos': 'pay_rule',
  'reservation.guest_pay': null,
  'prepayment.warn': null,
  // #661: the worker's stuck alert nobody taps; closing as unresolved is an owner's, on their own
  // sign-in only (settings-class, `settings.connect_payments`), so a PIN never reaches it.
  'prepayment.stuck': null,
  'reservation.prepayment_close_unresolved': null,
  'reservation.hold_spots': 'spots',
  'reservation.release_spots': 'spots',
  // #331: changing a party's tables is the same tap as holding or freeing its spots.
  'reservation.change_tables': 'spots',
  'waiting.add': 'waiting',
  'waiting.reorder': 'waiting',
  'block.save': 'block',
  'block.remove': 'block',
  'night.end': 'end_night',
  'reservation_night.sweep': null,
  // D186: the purge tick's clearing of an archived maker's name; no person taps it.
  'reservation_makers.clear': null,
}

describe('where the PIN falls', () => {
  it('reads an action off every reservation command, and nothing off any other', () => {
    const types = Object.keys(RESERVATION_COMMANDS).sort()
    expect(types).toEqual(Object.keys(ACTION_OF).sort())
    for (const type of types) {
      expect(pinFallActionOf(type, { type }), type).toBe(ACTION_OF[type])
    }
    // A command of another area, and a type that is no command at all.
    expect(pinFallActionOf('table.open', { type: 'table.open' })).toBeNull()
    expect(pinFallActionOf('nope', null)).toBeNull()
  })

  it('agrees with the commands own quick flags, so the default is one rule in two places', () => {
    for (const [type, definition] of Object.entries(RESERVATION_COMMANDS)) {
      const action = ACTION_OF[type]
      if (action === null || action === undefined) continue
      const quick = 'quickOnSharedDevice' in definition && definition.quickOnSharedDevice === true
      // The two that split by payload carry no flag: the engine reads the venue's list instead,
      // and the tap half of each ('walk_in', 'guest_count') is where the default puts it below.
      if (type === 'reservation.create' || type === 'reservation.edit') {
        expect(quick, type).toBe(false)
        continue
      }
      expect(DEFAULT_PIN_FALL[action], type).toBe(quick ? 'tap' : 'pin')
    }
    expect(DEFAULT_PIN_FALL.walk_in).toBe('tap')
    expect(DEFAULT_PIN_FALL.guest_count).toBe('tap')
  })

  it('places every action, and puts D141s five taps on one tap', () => {
    expect(Object.keys(DEFAULT_PIN_FALL).sort()).toEqual([...PIN_FALL_ACTIONS].sort())
    const taps = PIN_FALL_ACTIONS.filter((action) => DEFAULT_PIN_FALL[action] === 'tap')
    expect([...taps]).toEqual(['status', 'guest_count', 'walk_in', 'waiting', 'spots'])
  })

  it('tells seating a walk-in from writing a booking', () => {
    expect(pinFallActionOf('reservation.create', { kind: 'walk_in', partySize: 4 })).toBe('walk_in')
    expect(pinFallActionOf('reservation.create', { kind: 'booking', partySize: 4 })).toBe('create')
    // A payload with no kind is the stricter half: the schema refuses it afterwards anyway.
    expect(pinFallActionOf('reservation.create', {})).toBe('create')
  })

  it('tells the guest count at the door from an edit of the booking', () => {
    const edit = (fields: Record<string, unknown>) => pinFallActionOf('reservation.edit', fields)
    expect(edit({ reservationId: 'rs_1', partySize: 6 })).toBe('guest_count')
    expect(edit({ reservationId: 'rs_1', partySize: 6, note: 'by the DJ' })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', partySize: 6, startsAt: '2026-11-09T22:00:00Z' })).toBe(
      'edit',
    )
    expect(edit({ reservationId: 'rs_1', partySize: 6, endsAt: null })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', partySize: 6, turnMinutes: 120 })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', partySize: 6, partyLabel: 'Ivo' })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', note: 'by the DJ' })).toBe('edit')
    // An allow-list (review of #479): the count is a tap only when nothing else is in the payload,
    // so a field the schema gains later asks for the PIN until somebody decides otherwise.
    expect(edit({ reservationId: 'rs_1', partySize: 6, guestName: 'Ivo' })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', partySize: 6, spotIds: ['sp_1'] })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', partySize: 6, phone: '+359888000000' })).toBe('edit')
    expect(edit({ reservationId: 'rs_1', partySize: 6, someday: true })).toBe('edit')
    expect(
      edit({
        type: 'reservation.edit',
        reservationId: 'rs_1',
        expectedVersion: 'v1',
        partySize: 6,
      }),
    ).toBe('guest_count')
    // A field the form sends as absent is not there.
    expect(edit({ reservationId: 'rs_1', partySize: 6, note: undefined })).toBe('guest_count')
  })

  it('keeps editing and cancelling on the PIN now that whoever works tonight may (S20)', () => {
    // D135 13.18: the permission is the floor's, so on a shared device the four digits are what
    // still name the person who changed or called off a colleague's booking.
    expect(RESERVATION_COMMANDS['reservation.edit'].permission).toBe('reservations.tonight')
    expect(RESERVATION_COMMANDS['reservation.cancel'].permission).toBe('reservations.tonight')
    expect(DEFAULT_PIN_FALL.edit).toBe('pin')
    expect(DEFAULT_PIN_FALL.cancel).toBe('pin')
    // Restoring stays the manager's (deleting another's is checked by the handler: booking.test).
    expect(RESERVATION_COMMANDS['reservation.restore'].permission).toBe('reservations.manage')
    // Calling a party off through the status door is the Cancel button's act, and its line.
    const status = (to: string) =>
      pinFallActionOf('reservation.set_status', { reservationId: 'rv_1', status: to })
    expect(status('cancelled')).toBe('cancel')
    expect(status('no_show')).toBe('status')
    expect(status('finished')).toBe('status')
  })

  it('gives the payment link and Paid in cash their own line, on the PIN (#699)', () => {
    // They need `reservations.manage`, not the pay rule's key, so the pay rule's line cannot name them.
    expect(RESERVATION_COMMANDS['reservation.send_payment_link'].permission).toBe(
      'reservations.manage',
    )
    expect(RESERVATION_COMMANDS['reservation.paid_in_cash'].permission).toBe('reservations.manage')
    expect(DEFAULT_PIN_FALL.payment_link).toBe('pin')
    // Moving one line leaves the other where it was.
    const chosen = storedPinActions({ payment_link: 'tap' })
    expect(fallOf(chosen, 'payment_link')).toBe('tap')
    expect(fallOf(chosen, 'pay_rule')).toBe('pin')
    expect(PinActionsSchema.safeParse({ payment_link: 'tap' }).success).toBe(true)
  })

  it('takes a venues own choice, and ignores a stored value it cannot read', () => {
    const chosen = storedPinActions({
      status: 'pin',
      create: 'tap',
      cancel: 'nope',
      seat_everyone: 'tap',
      end_night: null,
    })
    expect(chosen).toEqual({ status: 'pin', create: 'tap' })
    expect(fallOf(chosen, 'status')).toBe('pin')
    expect(fallOf(chosen, 'create')).toBe('tap')
    // Everything the venue left alone falls where D141 puts it.
    expect(fallOf(chosen, 'cancel')).toBe('pin')
    expect(fallOf(chosen, 'waiting')).toBe('tap')
    expect(fallOf({}, 'end_night')).toBe('pin')
    // A row written before this ticket, and a row whose value is not an object at all.
    for (const value of [{}, null, undefined, 'tap', 7, []]) {
      expect(storedPinActions(value)).toEqual({})
    }
  })

  it('writes the night the Log needs: which actions asked for four digits', () => {
    expect(actionsBehindPin({})).toEqual([
      'create',
      'edit',
      'cancel',
      'answer',
      'delete',
      'restore',
      'put_back',
      'copy',
      'block',
      'pay_rule',
      'payment_link',
      'end_night',
    ])
    expect(actionsBehindPin({ status: 'pin', create: 'tap', edit: 'tap' })).toEqual([
      'status',
      'cancel',
      'answer',
      'delete',
      'restore',
      'put_back',
      'copy',
      'block',
      'pay_rule',
      'payment_link',
      'end_night',
    ])
  })

  it('accepts a command that moves one line, and refuses anything else', () => {
    expect(PinActionsSchema.safeParse({ walk_in: 'pin' }).success).toBe(true)
    expect(PinActionsSchema.safeParse({}).success).toBe(true)
    expect(PinActionsSchema.safeParse({ walk_in: 'maybe' }).success).toBe(false)
    expect(PinActionsSchema.safeParse({ everything: 'pin' }).success).toBe(false)
    expect(PinActionsSchema.safeParse({ walk_in: null }).success).toBe(false)
  })
})
