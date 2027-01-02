// The command list (design §2.1; spec #64, 3 and 12): every command says where it may come from and
// what it needs, and the context names an actor that fits its origin.

import { describe, expect, it } from 'vitest'
import { PERMISSION_LIST, type PermissionKey } from '../access'
import { SERVICE_COMMANDS, ServiceCommandSchema } from './commands'
import { actorText, ServiceContextSchema } from './context'

const TENANT = 'tn_0123456789ABCDEFGHIJKL'
const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const TABLE = 'tb_0123456789ABCDEFGHIJKL'

describe('the service commands', () => {
  it('asks a permission of every staff command and none of guest or worker commands', () => {
    for (const [type, definition] of Object.entries(SERVICE_COMMANDS)) {
      expect(definition.origins.length, type).toBeGreaterThan(0)
      const asks = 'asks' in definition || 'asksOf' in definition
      expect(asks, type).toBe(definition.origins.includes('staff'))
    }
  })

  it('hands a writer the proof of what it checked, and of nothing else (D212)', () => {
    // Which permission each command's own check stands for. A new line is a decision: the two must
    // open the same thing. `access/command-proofs.test.ts` tries them on every role.
    const proofs = Object.entries(SERVICE_COMMANDS).flatMap(([type, definition]) =>
      'proves' in definition ? [[type, definition.proves]] : [],
    )
    expect(proofs).toEqual([
      ['table.mark_payment', { key: 'tables.payment_table' }],
      ['table.set_tag', { key: 'tables.payment_table' }],
      ['tables.remove_gone', { key: 'tables.pos_tables' }],
      ['table.link', { key: 'tables.pos_tables' }],
      ['table_code.reissue', { key: 'codes.replace' }],
      ['settings.ordering_set', { key: 'venue.order_rules', also: ['venue.hours'] }],
      ['settings.alerts_set', { key: 'venue.alerts', also: ['venue.telegram'] }],
      ['settings.paying_set', { key: 'account.minimum', also: ['account.legal'] }],
      ['pay_first.set', { key: 'account.pay_first' }],
      ['staff.unassign', { key: 'people.remove' }],
      ['staff.archive', { key: 'people.remove' }],
      ['staff.link_account', { key: 'people.remove' }],
      ['staff.end_role', { key: 'people.remove' }],
      ['floor.archive_gone', { key: 'tables.pos_tables', reason: 'floor' }],
      ['telegram.link', { key: 'venue.telegram', reason: 'telegram' }],
    ])
  })

  it('reads which permission it checked from what was asked only where the check does too', () => {
    const reading = Object.entries(SERVICE_COMMANDS).filter(
      ([, definition]) => 'provesOf' in definition,
    )
    expect(reading.map(([type]) => type)).toEqual(['pay_first.set'])
    const { asksOf, provesOf } = SERVICE_COMMANDS['pay_first.set']
    const asked = (change: unknown) => {
      const command = { type: 'pay_first.set', change } as never
      return [asksOf?.(command), provesOf?.(command)]
    }
    const tables = [['tables.pay_first'], { key: 'tables.pay_first' }]
    const account = [['account.pay_first'], { key: 'account.pay_first' }]
    expect(asked({ group: 'ar_x', value: true })).toEqual(tables)
    expect(asked({ table: TABLE, value: null })).toEqual(tables)
    expect(asked({ applies: true })).toEqual(account)
    expect(asked({ itemMode: 'on_bill' })).toEqual(account)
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
      // A settings change needs the person's own sign-in: no quick command asks for one.
      const { asks } = definition as { asks?: string | { any: readonly string[] } }
      for (const key of typeof asks === 'string' ? [asks] : (asks?.any ?? [])) {
        const { signIn } = PERMISSION_LIST[key as PermissionKey]
        expect(['own', 'fresh'], `${type}: ${key}`).not.toContain(signIn)
      }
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

  it('keeps the song settings to a fresh sign-in of their own (D171)', () => {
    for (const type of ['songs.open_door', 'songs.close_door'] as const) {
      expect(SERVICE_COMMANDS[type].asks, type).toBe('songs.door')
    }
    // Taking the price away is a settings change like setting one (#991): nothing about the
    // venue's money is a quick tap.
    for (const [type, key] of [
      ['song_settings.set', 'songs.settings'],
      ['song_prices.set', 'songs.prices'],
      ['song_prices.clear', 'songs.prices'],
    ] as const) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.asks, type).toBe(key)
      expect(PERMISSION_LIST[key].signIn, type).toBe('fresh')
      expect('freshSignIn' in definition && definition.freshSignIn, type).toBe(true)
    }
  })

  it('builds the table-code commands (#70), each with its own permission', () => {
    expect(SERVICE_COMMANDS['table_code.reissue'].asks).toBe('codes.replace')
    expect(SERVICE_COMMANDS['table_code.reveal'].asks).toBe('codes.see')
    for (const type of ['table_code.reissue', 'table_code.reveal'] as const) {
      expect(SERVICE_COMMANDS[type].handle, type).not.toBeNull()
    }
    const reveal = SERVICE_COMMANDS['table_code.reveal'].schema
    expect(reveal.safeParse({ type: 'table_code.reveal', tableIds: [] }).success).toBe(false)
    expect(reveal.safeParse({ type: 'table_code.reveal', tableIds: [TABLE] }).success).toBe(true)
  })

  it('builds the people commands (#72): from a person, with a fresh sign-in', () => {
    const types = [
      ['role.save', 'roles.edit'],
      ['role.reset', 'roles.edit'],
      ['role.duplicate', 'roles.edit'],
      ['role.archive', 'roles.edit'],
      ['staff.rename', 'people.edit'],
      ['staff.assign', 'people.give_role'],
      ['staff.unassign', 'people.remove'],
      ['staff.archive', 'people.remove'],
      ['staff.link_account', 'people.phone'],
      ['pin.reset', 'people.pin'],
      ['pin.reveal', 'people.pin'],
      ['device.revoke', 'devices.remove'],
    ] as const
    for (const [type, key] of types) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.asks, type).toBe(key)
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
      return command.asksOf?.(parsed)
    }
    expect(need({ itemMode: 'pay_first' })).toEqual(['account.pay_first'])
    expect(need({ applies: false })).toEqual(['account.pay_first'])
    expect(need({ group: AREA, value: null })).toEqual(['tables.pay_first'])
    expect(need({ table: TABLE, value: true })).toEqual(['tables.pay_first'])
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

  it('builds the sitting commands (#73), each with its permission, and the payment-table mark', () => {
    const types = [
      ['table.open', 'tonight.table_open'],
      ['table.close', 'tonight.table_open'],
      ['table.new_guests', 'tonight.new_guests'],
      ['tables.open_all', 'tonight.table_all'],
      ['tables.close_all', 'tonight.table_all'],
    ] as const
    for (const [type, key] of types) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.asks, type).toBe(key)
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
    expect(mark.asks).toBe('tables.payment_table')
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
