// The command list (design §2.1; spec #64, 3 and 12): every command says where it may come from and
// what it needs, and the context names an actor that fits its origin.
import { describe, expect, it } from 'vitest'

import { SERVICE_COMMANDS, ServiceCommandSchema } from './commands'
import { actorText, ServiceContextSchema } from './context'
import {
  DEFAULT_ROLE_PERMISSIONS,
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  isSettingsPermission,
  PERMISSIONS,
  type Permission,
} from './permissions'

const TENANT = 'tn_0123456789ABCDEFGHIJKL'
const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const TABLE = 'tb_0123456789ABCDEFGHIJKL'

describe('the service commands', () => {
  it('gives a permission to every staff command and none to guest or worker commands', () => {
    for (const [type, definition] of Object.entries(SERVICE_COMMANDS)) {
      expect(definition.origins.length, type).toBeGreaterThan(0)
      if (definition.origins.includes('staff')) {
        expect(definition.permission, type).not.toBeNull()
      } else {
        expect(definition.permission, type).toBeNull()
      }
    }
  })

  it('hands a writer the proof of what it checked, and of nothing else (D212)', () => {
    // Which permission of the new list each command's own check stands for. A new line is a decision:
    // the two must open the same thing.
    // `access/command-proofs.test.ts` tries them on every role.
    const proofs = Object.entries(SERVICE_COMMANDS).flatMap(([type, definition]) =>
      'proves' in definition ? [[type, definition.permission, definition.proves]] : [],
    )
    expect(proofs).toEqual([
      ['table.mark_payment', 'settings.payment_tables', { key: 'tables.payment_table' }],
      ['table.set_tag', 'settings.payment_tables', { key: 'tables.payment_table' }],
      ['tables.remove_gone', 'settings.payment_tables', { key: 'tables.pos_tables' }],
      ['table.link', 'settings.payment_tables', { key: 'tables.pos_tables' }],
      ['table_code.reissue', 'settings.codes', { key: 'codes.replace' }],
      [
        'settings.ordering_set',
        'settings.guards',
        { key: 'venue.order_rules', also: ['venue.hours'] },
      ],
      ['settings.alerts_set', 'settings.alerts', { key: 'venue.alerts', also: ['venue.telegram'] }],
      [
        'settings.paying_set',
        'settings.connect_payments',
        { key: 'account.minimum', also: ['account.legal'] },
      ],
      ['pay_first.set', 'settings.connect_payments', { key: 'account.pay_first' }],
      ['staff.unassign', 'settings.roles', { key: 'people.remove' }],
      ['staff.archive', 'settings.roles', { key: 'people.remove' }],
      ['staff.link_account', 'settings.roles', { key: 'people.remove' }],
      ['staff.end_role', 'settings.roles', { key: 'people.remove' }],
      ['floor.archive_gone', null, { key: 'tables.pos_tables', reason: 'floor' }],
      ['telegram.link', null, { key: 'venue.telegram', reason: 'telegram' }],
    ])
  })

  it('reads which permission it checked from what was asked only where the check does too', () => {
    const reading = Object.entries(SERVICE_COMMANDS).filter(
      ([, definition]) => 'provesOf' in definition,
    )
    expect(reading.map(([type]) => type)).toEqual(['pay_first.set'])
    const { permissionOf, provesOf } = SERVICE_COMMANDS['pay_first.set']
    const asked = (change: unknown) => {
      const command = { type: 'pay_first.set', change } as never
      return [permissionOf?.(command), provesOf?.(command)]
    }
    const tables = ['settings.payment_tables', { key: 'tables.pay_first' }]
    const account = ['settings.connect_payments', { key: 'account.pay_first' }]
    expect(asked({ group: 'ar_x', value: true })).toEqual(tables)
    expect(asked({ table: TABLE, value: null })).toEqual(tables)
    expect(asked({ applies: true })).toEqual(account)
    expect(asked({ itemMode: 'on_bill' })).toEqual(account)
  })

  it('lets the booking book’s key edit and cancel, and widens no other command (S20)', () => {
    const widened = Object.entries(SERVICE_COMMANDS)
      .filter(([, definition]) => 'alsoPermittedBy' in definition)
      .map(([type, definition]) => [
        type,
        (definition as { alsoPermittedBy: readonly Permission[] }).alsoPermittedBy,
      ])
    expect(widened).toEqual([
      ['reservation.edit', ['reservations.manage']],
      ['reservation.cancel', ['reservations.manage']],
    ])
    // A wider key never reaches past the person's own sign-in.
    for (const [, keys] of widened) {
      for (const key of keys as readonly Permission[]) expect(isSettingsPermission(key)).toBe(false)
    }
  })

  it('asks a second key for the door and for bringing a booking back, and nowhere else (D212)', () => {
    const narrowed = Object.entries(SERVICE_COMMANDS)
      .filter(([, definition]) => 'alsoNeeds' in definition)
      .map(([type, definition]) => [
        type,
        definition.permission,
        (definition as { alsoNeeds: readonly Permission[] }).alsoNeeds,
      ])
    expect(narrowed).toEqual([
      ['reservation.restore', 'reservations.manage', ['reservations.tonight']],
      ['reservation.undo_put_back', 'reservations.manage', ['reservations.tonight']],
      ['songs.open_door', 'ordering.pause', ['songs.queue']],
      ['songs.close_door', 'ordering.pause', ['songs.queue']],
    ])
  })

  it('lets a shared device run only the quick answers, never a settings change (#85)', () => {
    // A shared device's own account holds what Staff hold for exactly these commands; every other
    // staff command asks the person's PIN (`pin_required`), and a PIN never unlocks settings.
    const quick = Object.entries(SERVICE_COMMANDS)
      .filter(
        ([, definition]) => 'quickOnSharedDevice' in definition && definition.quickOnSharedDevice,
      )
      .map(([type]) => type)
      .sort()
    expect(quick).toEqual([
      'ordering.pause',
      // RR-58: the Undo of a quick answer is as quick as the answer, and needs its token.
      'ordering.undo_pause',
      // #585: the prepayment's receipt number typed at the till closes its to-do, as "Brought"
      // closes a table's receipt (D122 §7): it moves no money and names no person.
      'prepayment.receipt_number',
      // D120, RR-86: the bar's tablet gets push, so its account subscribes it. `push.revoke` stays
      // out: one tap with no PIN and no name would silence the tablet's money alerts (D122 §7).
      'push.subscribe',
      // D122 §7: "Handled" and "Brought" are the two quick answers that name no person (#200).
      'receipt.brought',
      'receipt.unbrought',
      // D141, ticket #323: of the reservation commands only the taps on tonight's floor are quick
      // — "if the tap only says where people are sitting tonight, it is a tap". The booking book
      // (create, edit, cancel, delete, restore, copy, put back), the blocks and the night's end
      // are four digits, and the reservation settings and the guest records are settings-class, so
      // a PIN can never reach them at all.
      // #329: the door's own taps are the same kind of tap — a party is here, this many came, they
      // have gone, that was a mistake — so they are quick on the bar's shared device too.
      'reservation.arrive',
      // #331: changing a party's tables says where people sit tonight, as holding a spot does.
      'reservation.change_tables',
      'reservation.hold_spots',
      'reservation.release_spots',
      'reservation.seat_walk_in',
      'reservation.set_guests',
      'reservation.set_status',
      'reservation.undo_arrival',
      // #545: "Cancel sharing" lets held cards go and charges nothing, so it is as quick as
      // closing the table beside it (Martin 11-24, decision log 2.16; the lead, no PIN).
      'share.cancel',
      // #521, D167 and D168: the DJ's own taps on the queue are taps of the same shape — this
      // played, this did not, read the greeting out or do not, open or close the door, the set
      // holds this many. They name no person, move no money by themselves (the worker takes it a
      // minute later, on the mark he already made) and are undoable, so the shared DJ device runs
      // them without a PIN. The venue's song settings and its prices are settings-class, so a PIN
      // can never reach them at all.
      // D203: a greeting is its own order and takes the same two marks as a song, so the four
      // answer commands of its own are gone and nothing was added in their place.
      'songs.close_door',
      'songs.mark_not_played',
      'songs.mark_played',
      'songs.open_door',
      'songs.set_awaiting_size',
      'songs.undo_mark',
      'table.close',
      'table.new_guests',
      'table.open',
      'waiter_call.done',
      'waiter_call.undone',
      'waiting.add',
      'waiting.reorder',
    ])
    expect(quick).not.toContain('push.revoke')
    // D147, #437: "sold out tonight" is a tap of the same shape as the ones above, but it writes
    // the menu and takes an item off every guest’s phone. RR-83 keeps the tablet out of the menu
    // without a PIN, and the PIN is what makes the Log name the bartender.
    expect(quick).not.toContain('sold_out.mark')
    for (const type of quick) {
      const definition = SERVICE_COMMANDS[type as keyof typeof SERVICE_COMMANDS]
      expect(definition.origins, type).toEqual(['staff'])
      expect(isSettingsPermission(definition.permission as Permission), type).toBe(false)
      expect('freshSignIn' in definition && definition.freshSignIn, type).toBeFalsy()
    }
  })

  it('makes every guest command carry an action id', () => {
    for (const [type, definition] of Object.entries(SERVICE_COMMANDS)) {
      if (!definition.origins.includes('guest')) continue
      const parsed = definition.schema.safeParse({ type, tableId: TABLE })
      expect(parsed.success, type).toBe(false)
    }
  })

  // #885 puts a line under the Song requests group of Staff and roles that tells an owner three
  // things about their staff's rights. The words are owner-facing, so what they claim is held here
  // rather than in a comment (D171).
  it('holds what the Song requests role line tells an owner (#885, D171)', () => {
    // 1. The door to new requests is not a song key: it reuses `ordering.pause`, so an owner who
    //    ticks the queue alone gets a DJ who cannot open or close requests.
    for (const type of ['songs.open_door', 'songs.close_door'] as const) {
      expect(SERVICE_COMMANDS[type].permission, type).toBe('ordering.pause')
      expect(isSettingsPermission(SERVICE_COMMANDS[type].permission as Permission), type).toBe(
        false,
      )
    }
    // 2. A role holding the queue, and at most that pause besides, is a DJ-only sign-in (which
    //    `venueScreenAnswer` sends to the DJ screen and no other, `venue-page-guard.test.ts`).
    expect(holdsSongRightsOnly(['songs.queue'])).toBe(true)
    expect(holdsSongRightsOnly(['songs.queue', 'ordering.pause'])).toBe(true)
    expect(holdsSongRightsOnly(['ordering.pause'])).toBe(false)
    expect(holdsSongRightsOnly(['songs.queue', 'settings.songs'])).toBe(false)
    expect(holdsSongRightsOnly(['songs.queue', 'table.open'])).toBe(false)
    // 3. The settings and the prices need the person's own sign-in: settings-class, so the engine
    //    refuses a PIN on a shared device (`own_sign_in_required`), and a stale sign-in is asked
    //    for the password again.
    // Taking the price away is a settings change like setting one (#991), so it carries the same
    // key and the same fresh sign-in: nothing about the venue's money is a quick tap.
    for (const type of ['song_settings.set', 'song_prices.set', 'song_prices.clear'] as const) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.permission, type).toBe('settings.songs')
      expect(isSettingsPermission(definition.permission as Permission), type).toBe(true)
      expect('freshSignIn' in definition && definition.freshSignIn, type).toBe(true)
    }
  })

  it('builds the table-code commands (#70), both needing settings.codes', () => {
    for (const type of ['table_code.reissue', 'table_code.reveal'] as const) {
      expect(SERVICE_COMMANDS[type].permission, type).toBe('settings.codes')
      expect(SERVICE_COMMANDS[type].handle, type).not.toBeNull()
    }
    const reveal = SERVICE_COMMANDS['table_code.reveal'].schema
    expect(reveal.safeParse({ type: 'table_code.reveal', tableIds: [] }).success).toBe(false)
    expect(reveal.safeParse({ type: 'table_code.reveal', tableIds: [TABLE] }).success).toBe(true)
  })

  it('builds the people commands (#72): settings.roles, from a person, with a fresh sign-in', () => {
    const types = [
      'role.copy',
      'role.update',
      'role.archive',
      'staff.add',
      'staff.rename',
      'staff.assign',
      'staff.unassign',
      'staff.archive',
      'staff.link_account',
      'pin.reset',
      'pin.reveal',
      'device.revoke',
    ] as const
    for (const type of types) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.permission, type).toBe('settings.roles')
      expect(definition.origins, type).toEqual(['staff'])
      expect(definition.freshSignIn, type).toBe(true)
      expect(definition.handle, type).not.toBeNull()
    }
    const add = SERVICE_COMMANDS['staff.add'].schema
    expect(add.safeParse({ type: 'staff.add', displayName: 'Ana', roleId: 'staff' }).success).toBe(
      true,
    )
    expect(add.safeParse({ type: 'staff.add', displayName: 'Ana', roleId: 'boss' }).success).toBe(
      false,
    )
    expect(add.safeParse({ type: 'staff.add', displayName: '', roleId: 'staff' }).success).toBe(
      false,
    )
    const update = SERVICE_COMMANDS['role.update'].schema
    expect(
      update.safeParse({
        type: 'role.update',
        roleId: 'rl_0123456789ABCDEFGHIJKL',
        permissions: ['x'],
      }).success,
    ).toBe(false)
  })

  it('builds device.mark_shared for a staff-only account (RR-O35): what Tonight needs, a fresh sign-in', () => {
    const definition = SERVICE_COMMANDS['device.mark_shared']
    expect(definition.permission).toBe('night.view')
    expect(definition.origins).toEqual(['staff'])
    expect(definition.freshSignIn).toBe(true)
    expect(definition.quickOnSharedDevice).toBeUndefined()
  })

  it('builds pay_first.set (#216): one change, each shape on its own right, a fresh sign-in', () => {
    const command = SERVICE_COMMANDS['pay_first.set']
    expect(command.origins).toEqual(['staff'])
    expect(command.freshSignIn).toBe(true)
    expect(command.venueLock).toBe('update')
    expect(command.handle).not.toBeNull()
    const AREA = 'ar_0123456789ABCDEFGHIJKL'
    const need = (change: Record<string, unknown>) => {
      const parsed = command.schema.parse({ type: 'pay_first.set', change })
      return command.permissionOf?.(parsed)
    }
    expect(need({ itemMode: 'pay_first' })).toBe('settings.connect_payments')
    expect(need({ applies: false })).toBe('settings.connect_payments')
    expect(need({ group: AREA, value: null })).toBe('settings.payment_tables')
    expect(need({ table: TABLE, value: true })).toBe('settings.payment_tables')
    for (const change of [
      {},
      { itemMode: 'pay_first', applies: true },
      { itemMode: 'later' },
      { table: AREA, value: true },
      { group: TABLE, value: true },
      { group: 'br_0123456789ABCDEFGHIJKL', value: true },
      { table: TABLE },
      { applies: 'yes' },
    ]) {
      expect(
        command.schema.safeParse({ type: 'pay_first.set', change }).success,
        JSON.stringify(change),
      ).toBe(false)
    }
  })

  it('builds the sitting commands (#73) on tables.open_close, and the payment-table mark', () => {
    const types = [
      'table.open',
      'table.close',
      'table.new_guests',
      'tables.open_all',
      'tables.close_all',
    ] as const
    for (const type of types) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.permission, type).toBe('tables.open_close')
      expect(definition.origins, type).toEqual(['staff'])
      expect(definition.idempotency, type).toBe('by_nature')
      expect(definition.handle, type).not.toBeNull()
    }
    const renew = SERVICE_COMMANDS['table.new_guests'].schema
    expect(renew.safeParse({ type: 'table.new_guests', tableId: TABLE }).success).toBe(true)
    expect(
      renew.safeParse({ type: 'table.new_guests', tableId: TABLE, sittingId: TABLE }).success,
    ).toBe(false)
    const mark = SERVICE_COMMANDS['table.mark_payment']
    expect(mark.permission).toBe('settings.payment_tables')
    expect(mark.freshSignIn).toBe(true)
    expect(
      mark.schema.safeParse({ type: 'table.mark_payment', tableId: TABLE, isPaymentTable: true })
        .success,
    ).toBe(true)
  })

  it('parses a command through the union and refuses unknown fields', () => {
    const add = {
      type: 'order.add',
      tableId: TABLE,
      actionId: crypto.randomUUID(),
      ageMs: 120,
      itemId: `nd_${'1'.repeat(22)}`,
      optionIds: [],
      qty: 1,
      note: '',
    }
    expect(ServiceCommandSchema.parse(add)).toEqual(add)
    expect(ServiceCommandSchema.safeParse({ ...add, priceMinor: 1 }).success).toBe(false)
  })
})

describe('a staff-only account (RR-O35)', () => {
  it.each([
    ['the Staff role', DEFAULT_ROLE_PERMISSIONS.staff, true],
    ['part of it', ['tables.open_close', 'night.view'], true],
    ['the Manager role', DEFAULT_ROLE_PERMISSIONS.manager, false],
    ['the Owner role, or an owner or admin of the organisation', PERMISSIONS, false],
    ['staff and one setting', [...DEFAULT_ROLE_PERMISSIONS.staff, 'settings.roles'], false],
    ['no role here', [], false],
  ] as const)('%s', (_label, held, staffOnly) => {
    expect(holdsStaffRightsOnly(held)).toBe(staffOnly)
  })
})

describe('the service context', () => {
  const base = { tenantId: TENANT, venueId: VENUE, jobId: 'req-1' }

  it('accepts an actor that fits the origin', () => {
    expect(
      ServiceContextSchema.safeParse({ ...base, origin: 'guest', actor: { kind: 'guest' } })
        .success,
    ).toBe(true)
    expect(
      ServiceContextSchema.safeParse({
        ...base,
        origin: 'staff',
        actor: { kind: 'user', userId: 'u1', sessionId: 's1' },
        via: 'telegram',
      }).success,
    ).toBe(true)
  })

  it('refuses a guest carrying a staff actor, or a guest write via Telegram', () => {
    expect(
      ServiceContextSchema.safeParse({
        ...base,
        origin: 'guest',
        actor: { kind: 'user', userId: 'u1', sessionId: 's1' },
      }).success,
    ).toBe(false)
    expect(
      ServiceContextSchema.safeParse({
        ...base,
        origin: 'guest',
        actor: { kind: 'guest' },
        via: 'telegram',
      }).success,
    ).toBe(false)
  })

  it('refuses a missing or malformed job id (rule 2: job_id NOT NULL)', () => {
    const context = {
      tenantId: TENANT,
      venueId: VENUE,
      origin: 'worker',
      actor: { kind: 'system' },
    }
    expect(ServiceContextSchema.safeParse(context).success).toBe(false)
    expect(ServiceContextSchema.safeParse({ ...context, jobId: ' bad' }).success).toBe(false)
  })

  it('writes actors as the database pattern expects', () => {
    expect(actorText({ kind: 'guest' })).toBe('guest')
    expect(actorText({ kind: 'staff', staffMemberId: 'sm_1', sessionId: 's' })).toBe('staff:sm_1')
    expect(actorText({ kind: 'operator', userId: 'u9', sessionId: 's9' })).toBe('operator:u9')
  })
})
