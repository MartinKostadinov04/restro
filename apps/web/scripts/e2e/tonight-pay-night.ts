// The `pay` night of the Tonight fixture (#115): four card payments that wait for a manager, written
// the way the payment route leaves them. Raw SQL on the payments tables, so it lives under `e2e/`
// like the other test harnesses that do (the write-target guard skips such folders); the fixture
// (`../seed-tonight-e2e.ts`) calls it with its own pool, venue, day, tables and sitting maker.
import { createHash } from 'node:crypto'

import { newId } from '@restro/core'
import type pg from 'pg'

/** The account the `cards-stopped` night leaves: every night's reset removes it by this name. */
const STOPPED_ACCOUNT = 'simpay_cards_stopped'

/** What the scene needs of the fixture. */
export interface PayNightWorld {
  readonly owner: pg.Pool
  readonly tenantId: string
  readonly venueId: string
  readonly day: string
  readonly tables: Record<string, string>
  /** Opens a sitting at the table of that number and answers its id. */
  readonly sitting: (number: string) => Promise<string>
}

export async function seedPayNight(
  world: PayNightWorld,
  scene:
    | 'pay'
    | 'pay-stuck'
    | 'receipts'
    | 'refunds'
    | 'group-paid'
    | 'sharing'
    | 'stopped'
    | 'cards-stopped' = 'pay',
): Promise<void> {
  const { owner, tenantId, venueId, day, tables, sitting } = world
  if (scene === 'stopped' || scene === 'cards-stopped') {
    await seedStoppedNight(world)
    // The same night while the access is still gone (#1290): card payments are stopped now.
    if (scene === 'cards-stopped') await seedLostAccount(world)
    return
  }
  if (scene === 'refunds') {
    await seedRefundsNight(world)
    return
  }
  if (scene === 'group-paid' || scene === 'sharing') {
    await seedGroupNight(world, scene)
    return
  }
  if (scene === 'receipts') {
    // Paper receipts to bring (#200), as a capture leaves them: Table 1's has the POS's receipt
    // number, Table 2's has none (a manager answered "Receipt printed"), Table 3's was brought
    // already. Table 1 was captured first.
    const captured = async (
      number: string,
      receiptNumber: string | null,
      minutesAgo: number,
      broughtBy: string | null,
    ) => {
      const sittingId = await sitting(number)
      const id = newId('py')
      await owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
            amount_minor, tip_minor, captured_minor, currency, provider_kind, receipt_number,
            settled_at, receipt_to_bring_at, receipt_brought_at, receipt_brought_by, source, actor,
            job_id)
         values ($1, $2, $3, $4, $5, $6, 'on_bill', 'captured', $7, 3800, 200, 3800, 'EUR',
                 'sim-pay', $8, now(), now() - make_interval(mins => $9),
                 case when $10::text is not null then now() end, $10, 'worker', 'system',
                 'e2e-seed')`,
        [
          id,
          tenantId,
          venueId,
          tables[number],
          sittingId,
          day,
          createHash('sha256').update(id).digest('hex'),
          receiptNumber,
          minutesAgo,
          broughtBy,
        ],
      )
    }
    await captured('1', 'R-000123', 6, null)
    await captured('2', null, 3, null)
    await captured('3', 'R-000125', 9, 'system')
    return
  }
  if (scene === 'pay-stuck') {
    // A card payment's items not seen back at Table 5: a staff member marks them moved back.
    const sittingId = await sitting('5')
    const id = newId('py')
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, tip_minor, currency, provider_kind, settled_at, source, actor,
          job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', 'stranded', 'stranded', $7, 3800, 200, 'EUR',
               'sim-pay', now(), 'worker', 'system', 'e2e-seed')`,
      [
        id,
        tenantId,
        venueId,
        tables['5'],
        sittingId,
        day,
        createHash('sha256').update(id).digest('hex'),
      ],
    )
    await owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          raised_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'payment_stranded', 'venue', $5, 'alerts.answer', $6::jsonb,
               now() - interval '2 minutes', 'worker', 'system', 'e2e-seed')`,
      [
        newId('al'),
        tenantId,
        venueId,
        day,
        id,
        JSON.stringify({ paymentId: id, tableId: tables['5'], amountMinor: 3800, currency: 'EUR' }),
      ],
    )
    return
  }
  // Four card payments that wait for a manager (#115): Tables 1 and 2 closed on the till with no
  // answer (a receipt?), Tables 3 and 4 paid first with an order nobody knows is on the till.
  // Each has its alert, as the payment route raises it; the hold ends in five days.
  const holdEnds = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString()
  const payment = async (
    number: string,
    kind: 'on_bill' | 'pay_first',
    reason: string,
    reference: string | null,
    minutesAgo: number,
  ) => {
    const sittingId = await sitting(number)
    const id = newId('py')
    let sentOrderId: string | null = null
    if (kind === 'pay_first' && reference !== null) {
      sentOrderId = newId('so')
      await owner.query(
        `insert into restro.sent_orders
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
            lines, total_minor, action_id, sent_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 'pay_first', $7, 'unconfirmed', $8::jsonb, 1800, $9,
                 now() - interval '4 minutes', 'guest', 'guest', 'e2e-seed')`,
        [
          sentOrderId,
          tenantId,
          venueId,
          tables[number],
          sittingId,
          day,
          reference,
          JSON.stringify([
            {
              id: newId('ol'),
              itemId: newId('nd'),
              optionIds: [],
              qty: 2,
              unitMinor: 900,
              name: 'Mojito',
              optionNames: [],
            },
          ]),
          crypto.randomUUID(),
        ],
      )
    }
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, sent_order_id, service_date, kind, state,
          reason, handle_hash, amount_minor, tip_minor, currency, provider_kind, capture_before,
          settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'unconfirmed', $9, $10, 3800, 200, 'EUR', 'sim-pay',
               $11, now(), 'worker', 'system', 'e2e-seed')`,
      [
        id,
        tenantId,
        venueId,
        tables[number],
        sittingId,
        sentOrderId,
        day,
        kind,
        reason,
        createHash('sha256').update(id).digest('hex'),
        holdEnds,
      ],
    )
    if (kind === 'on_bill') {
      // A close was attempted and its outcome unknown: only then is "Receipt printed" asked.
      await owner.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key, source, actor, job_id)
         values ($1, $2, $3, 'payAndClose', 'unknown', null, $4, 'worker', 'system', 'e2e-seed')`,
        [tenantId, venueId, id, `e2e-close-${number}`],
      )
    }
    await owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          raised_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'payment_unconfirmed', 'venue', $5, 'money.follow_up', $6::jsonb,
               now() - ($7 || ' minutes')::interval, 'worker', 'system', 'e2e-seed')`,
      [
        newId('al'),
        tenantId,
        venueId,
        day,
        id,
        JSON.stringify({
          paymentId: id,
          tableId: tables[number],
          amountMinor: 3800,
          tipMinor: 200,
          currency: 'EUR',
          captureBefore: holdEnds,
          ...(kind === 'pay_first' ? { question: 'till', reference } : {}),
        }),
        String(minutesAgo),
      ],
    )
  }
  await payment('1', 'on_bill', 'close_unknown', null, 6)
  await payment('2', 'on_bill', 'close_unknown', null, 5)
  await payment('3', 'pay_first', 'enter_unknown', 'P3X1', 4)
  await payment('4', 'pay_first', 'enter_unknown', 'P4X2', 3)
}

/** Removes the account the `cards-stopped` night left; one another scene made stays. */
export async function clearLostAccount(owner: pg.Pool, tenantId: string): Promise<void> {
  await owner.query(
    'delete from restro.payment_accounts where tenant_id = $1 and account_ref = $2',
    [tenantId, STOPPED_ACCOUNT],
  )
}

/** The venue's payment account, whose access the provider no longer gives Restro. */
async function seedLostAccount({ owner, tenantId, venueId }: PayNightWorld): Promise<void> {
  await owner.query('delete from restro.payment_accounts where venue_id = $1', [venueId])
  await owner.query(
    `insert into restro.payment_accounts
       (tenant_id, venue_id, provider_kind, account_ref, state, account_name, checks, connected_at,
        source, actor, job_id)
     values ($1, $2, 'sim-pay', $3, 'lost_access', 'Tonight Club Ltd', '{}'::jsonb, now(),
             'worker', 'system', 'e2e-seed')`,
    [tenantId, venueId, STOPPED_ACCOUNT],
  )
}

/**
 * A night on which payments ended because of a stop (#1290), as the service leaves it: tonight
 * Restro's access was removed and that ended the payments of Tables 1, 2 and 3 (the last without
 * an answer), then it was removed again and ended none; Table 4's ended tonight too, because of a
 * closed account the night before.
 */
async function seedStoppedNight(world: PayNightWorld): Promise<void> {
  const { owner, tenantId, venueId, day, tables, sitting } = world
  const yesterday = new Date(`${day}T12:00:00Z`)
  yesterday.setUTCDate(yesterday.getUTCDate() - 1)
  const before = yesterday.toISOString().slice(0, 10)
  const log = async (fields: {
    kind: string
    serviceDate?: string
    ago: string
    paymentId?: string
    tableId?: string
    toState?: string
    reason?: string
    causeSeq?: string
    details?: Record<string, unknown>
  }): Promise<string> => {
    const { rows } = await owner.query<{ seq: string }>(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, payment_id, table_id, from_state, to_state,
          reason, cause_seq, details, retention, at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'record',
               now() - $12::interval, 'worker', 'system', 'e2e-seed')
       returning seq`,
      [
        tenantId,
        venueId,
        fields.serviceDate ?? day,
        fields.kind,
        fields.paymentId ?? null,
        fields.tableId ?? null,
        fields.toState === undefined ? null : 'held',
        fields.toState ?? null,
        fields.reason ?? null,
        fields.causeSeq ?? null,
        JSON.stringify(fields.details ?? {}),
        fields.ago,
      ],
    )
    return rows[0]?.seq as string
  }
  const removed = (reason: string, ago: string, payingStopped: boolean, serviceDate = day) =>
    log({
      kind: 'payment_account.removed',
      reason,
      ago,
      serviceDate,
      details: { account: 'current', providerKind: 'sim-pay', payingStopped },
    })
  const ended = async (number: string, toState: string, causeSeq: string) => {
    const sittingId = await sitting(number)
    const id = newId('py')
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, tip_minor, currency, provider_kind, settled_at, source, actor,
          job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, 'provider_account', $8, 3800, 200, 'EUR',
               'sim-pay', now(), 'worker', 'system', 'e2e-seed')`,
      [
        id,
        tenantId,
        venueId,
        tables[number],
        sittingId,
        day,
        toState,
        createHash('sha256').update(id).digest('hex'),
      ],
    )
    await log({
      kind: 'payment.state',
      ago: '3 minutes',
      paymentId: id,
      tableId: tables[number],
      toState,
      causeSeq,
    })
  }
  const closed = await removed('account_closed', '1 day', false, before)
  const cause = await removed('access_removed', '5 minutes', true)
  await ended('1', 'not_charged', cause)
  await ended('2', 'not_charged', cause)
  await ended('3', 'outcome_unknown', cause)
  await ended('4', 'not_charged', closed)
  await removed('access_removed', '1 minute', false)
}

/**
 * The payments of the refunds and disputes test (#222): four captured card payments, one at each of
 * Tables 1 to 4, whose provider ids are still to be made. Nothing of a refund or a dispute is
 * written here: the test's worker-side harness (`apps/worker/src/e2e/refunds-harness.ts`) makes
 * each payment real in the simulated provider and then plays the venue's Dashboard and the
 * guest's bank, and the worker's notice job records what it reads back through `payment.observe`.
 * Table 3's payment also holds an item and its steps, for the evidence.
 */
async function seedRefundsNight(world: PayNightWorld): Promise<void> {
  const { owner, tenantId, venueId, day, tables, sitting } = world
  const payment = async (number: string, receiptNumber: string) => {
    const sittingId = await sitting(number)
    const id = newId('py')
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, currency, provider_kind, provider_payment_ref,
          receipt_number, fiscal_memory_number, three_ds_result, authorisation_code, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', 'captured', $7, 3800, 200, 3800, 'EUR',
               'sim-pay', $8, $9, 'FM-77881', 'authenticated', 'A1B2C3', now(), 'worker', 'system',
               'e2e-seed')`,
      [
        id,
        tenantId,
        venueId,
        tables[number],
        sittingId,
        day,
        createHash('sha256').update(id).digest('hex'),
        `pending_${id.slice(3)}`,
        receiptNumber,
      ],
    )
    return { id, tableId: tables[number] as string }
  }
  await payment('1', 'R-000123')
  await payment('2', 'R-000124')
  const disputed = await payment('3', 'R-000125')
  await payment('4', 'R-000126')
  await owner.query(
    `insert into restro.payment_lines
       (tenant_id, venue_id, payment_id, table_id, position, pos_line_ref, quantity,
        pos_amount_minor, display_name, source, actor, job_id)
     values ($1, $2, $3, (select p.table_id from restro.payments p where p.id = $3), 1, 'e2e-line-1', 2, 3600, 'Gin tonic', 'worker', 'system', 'e2e-seed')`,
    [tenantId, venueId, disputed.id],
  )
  for (const [state, minutes] of [
    ['held', 40],
    ['closed', 30],
    ['captured', 29],
  ] as const) {
    await owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, at, kind, payment_id, table_id, to_state, details,
          retention, source, actor, job_id)
       values ($1, $2, $3, now() - make_interval(mins => $7), 'payment.state', $4, $5, $6,
               '{}'::jsonb, 'record', 'worker', 'system', 'e2e-seed')`,
      [tenantId, venueId, day, disputed.id, disputed.tableId, state, minutes],
    )
  }
}

/**
 * A group payment over Tables 1 and 2 (#545), paid at Table 1, written the way the route leaves it.
 * - `group-paid`: captured, a paper receipt to bring. Its lines are on both tables (€18 and €18,
 *   the payment's €38 being the two and a €2 tip), so Tonight raises a card for each.
 * - `sharing`: a share of €100 gathering its holds, €60 held on one card, the guests' ten minutes
 *   running. Table 1's and Table 2's tiles and sheets read it; nothing of who paid is stored here
 *   beyond the hold's own row.
 */
async function seedGroupNight(
  world: PayNightWorld,
  scene: 'group-paid' | 'sharing',
): Promise<void> {
  const { owner, tenantId, venueId, day, tables, sitting } = world
  const sittingId = await sitting('1')
  await sitting('2')
  const id = newId('py')
  const sharing = scene === 'sharing'
  const now = new Date().toISOString()
  await owner.query(
    `insert into restro.payments
       (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
        amount_minor, tip_minor, captured_minor, shared_minor, gathering_ends_at, currency,
        provider_kind, receipt_number, settled_at, receipt_to_bring_at, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, $8, $9, $10, $11, $12, $13, 'EUR', 'sim-pay',
             $14, $15, $16, 'worker', 'system', 'e2e-seed')`,
    [
      id,
      tenantId,
      venueId,
      tables['1'],
      sittingId,
      day,
      sharing ? 'awaiting_guest' : 'captured',
      createHash('sha256').update(id).digest('hex'),
      sharing ? null : 3800,
      sharing ? 0 : 200,
      sharing ? null : 3800,
      sharing ? 10000 : null,
      sharing ? new Date(Date.now() + 8.5 * 60_000).toISOString() : null,
      sharing ? null : 'R-000321',
      sharing ? null : now,
      sharing ? null : now,
    ],
  )
  for (const [position, number] of [
    [1, '1'],
    [2, '2'],
  ] as const) {
    await owner.query(
      `insert into restro.payment_lines
         (tenant_id, venue_id, payment_id, table_id, position, pos_line_ref, quantity,
          pos_amount_minor, display_name, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 2, $7, 'Gin tonic', 'worker', 'system', 'e2e-seed')`,
      [
        tenantId,
        venueId,
        id,
        tables[number],
        position,
        `e2e-line-${position}`,
        sharing ? 5000 : 1800,
      ],
    )
  }
  if (sharing) {
    const hold = newId('ph')
    await owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor, currency,
          provider_kind, source, actor, job_id)
       values ($1, $2, $3, $4, 'held', $5, 6000, 0, 'EUR', 'sim-pay', 'worker', 'system',
               'e2e-seed')`,
      [hold, tenantId, venueId, id, createHash('sha256').update(hold).digest('hex')],
    )
  }
}
