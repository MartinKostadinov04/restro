// Integration tests of the reads of Tonight's other screens (#86) on a real Postgres, as the
// restro_app role: the day's sent orders (search over the whole day, "Not added", the answer and
// who gave it), one sent order's sheet, the Log (permission, the hidden kind, the filters) and the
// end of the night (permission by role, live totals against a closed day's written ones, the
// message's facts). Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { seedCan } from '../access/seed-authority'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { TEAM_ALERT_KINDS } from './alert-rules'
import type { ServiceActor } from './context'
import {
  MAX_EXPORT_DAYS,
  readExportDays,
  readLog,
  readNight,
  readNightReport,
  readSentOrderDetail,
  readSentOrders,
} from './night-read'

describe.skipIf(!hasDatabase)(
  'the reads of the other Tonight screens (as the restro_app role)',
  () => {
    let world: ServiceWorld
    let nightUser: string
    let managerUser: string
    let waiterUser: string
    let logUser: string
    let staffMemberId: string
    let day: string
    let yesterday: string
    const ids: Record<string, string> = {}
    const sittings = new Map<string, string>()
    const seed = ['worker', 'system', 'test-seed']

    const user = (userId: string): ServiceActor => ({
      kind: 'user',
      userId,
      sessionId: `sess-${randomUUID()}`,
    })
    const input = (actor: ServiceActor) => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
    })

    async function addSent(
      name: string,
      fields: {
        state: string
        reason?: string | null
        reference: string
        tableIndex: number
        serviceDate?: string
        qty?: number
        totalMinor?: number
        createdAt?: string
      },
    ) {
      const tableId = world.tables[fields.tableIndex] as string
      // One open sitting per table: the next order of the table joins it.
      let sittingId = sittings.get(tableId)
      if (sittingId === undefined) {
        sittingId = await world.openSitting(tableId, day)
        sittings.set(tableId, sittingId)
      }
      const id = newId('so')
      ids[name] = id
      const lineId = newId('ol')
      // The line’s item, kept so a read can be held to naming the right one (D147, #437).
      const lineItemId = newId('nd')
      ids[`${name}.item`] = lineItemId
      await world.owner.query(
        `insert into restro.sent_orders
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state, reason,
          lines, total_minor, created_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, $8, $9, $10::jsonb, $11,
               coalesce($12::timestamptz, now()), $13, $14, $15)`,
        [
          id,
          world.tenantId,
          world.venueId,
          tableId,
          sittingId,
          fields.serviceDate ?? day,
          fields.reference,
          fields.state,
          fields.reason ?? null,
          JSON.stringify([
            {
              id: lineId,
              itemId: lineItemId,
              optionIds: [],
              qty: fields.qty ?? 2,
              unitMinor: 250,
              name: 'Gin tonic',
              optionNames: ['no mint'],
            },
          ]),
          fields.totalMinor ?? 500,
          fields.createdAt ?? null,
          ...seed,
        ],
      )
      return { id, tableId, sittingId, lineId }
    }

    async function addLog(fields: {
      kind: string
      sentOrderId?: string
      tableId?: string
      toState?: string
      reason?: string
      actor?: string
      via?: string
      details?: Record<string, unknown>
      serviceDate?: string
      retention?: string
    }) {
      await world.owner.query(
        `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, sent_order_id, table_id, to_state, reason, via,
          details, retention, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'staff', $12, 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          fields.serviceDate ?? day,
          fields.kind,
          fields.sentOrderId ?? null,
          fields.tableId ?? null,
          fields.toState ?? null,
          fields.reason ?? null,
          fields.via ?? null,
          JSON.stringify(fields.details ?? {}),
          fields.retention ?? 'night',
          fields.actor ?? 'system',
        ],
      )
    }

    beforeAll(async () => {
      world = await openServiceWorld('night')
      // Staff with the end of the night's first sections only; a manager with the rest; a waiter
      // who sees Tonight but neither the Log nor the end of the night.
      nightUser = await world.addUser('member')
      staffMemberId = await world.addStaff(['night.view', 'alerts.answer'], nightUser)
      managerUser = await world.addUser('member')
      await world.addStaff(['night.view_full', 'log.view', 'money.follow_up'], managerUser)
      waiterUser = await world.addUser('member')
      await world.addStaff(['alerts.answer'], waiterUser)
      logUser = await world.addUser('member')
      await world.addStaff(['log.view'], logUser)

      const first = await readSentOrders(world.app, input(user(nightUser)))
      if (!first.ok) throw new Error(`refused: ${first.code}`)
      day = first.page.day
      yesterday = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)

      // Oldest first, so the list order is the creation order reversed.
      await addSent('added', {
        state: 'added',
        reference: 'K1A',
        tableIndex: 0,
        createdAt: '2020-01-01T20:00:00Z',
      })
      await addSent('sold', {
        state: 'not_sent',
        reason: 'item_unavailable',
        reference: 'K2B',
        tableIndex: 1,
        createdAt: '2020-01-01T20:10:00Z',
      })
      const unconfirmed = await addSent('unconfirmed', {
        state: 'unconfirmed',
        reason: 'check_timed_out',
        reference: 'K3C',
        tableIndex: 2,
        createdAt: '2020-01-01T20:20:00Z',
      })
      const found = await addSent('found', {
        state: 'added',
        reason: 'staff_found',
        reference: 'K4D',
        tableIndex: 3,
        createdAt: '2020-01-01T20:30:00Z',
      })
      await world.owner.query(
        `insert into restro.sent_order_notes
         (tenant_id, venue_id, sent_order_id, line_id, note, service_date, source, actor, job_id)
       values ($1, $2, $3, $4, 'extra ice', $5, $6, $7, $8)`,
        [world.tenantId, world.venueId, found.id, found.lineId, day, ...seed],
      )
      await addSent('waiting', {
        state: 'waiting',
        reference: 'K5E',
        tableIndex: 0,
        createdAt: '2020-01-01T20:40:00Z',
      })
      await addSent('old', {
        state: 'added',
        reference: 'OLD',
        tableIndex: 0,
        serviceDate: yesterday,
      })

      await addLog({
        kind: 'sent_order.state',
        sentOrderId: found.id,
        toState: 'unconfirmed',
        reason: 'check_timed_out',
      })
      await addLog({
        kind: 'sent_order.state',
        sentOrderId: found.id,
        toState: 'added',
        reason: 'staff_found',
        actor: `staff:${staffMemberId}`,
        via: 'telegram',
      })
      await addLog({ kind: 'sent_order.landed_late', sentOrderId: unconfirmed.id, actor: 'system' })
      await addLog({ kind: 'lease.taken_over', tableId: unconfirmed.tableId })
      await addLog({
        kind: 'waiter_call.called',
        tableId: world.tables[1] as string,
        actor: 'guest',
      })
      await addLog({ kind: 'pause.started', reason: 'staff', details: { scope: 'venue' } })
      await addLog({
        kind: 'settings.changed',
        reason: 'ordering',
        details: { keys: 'capMinor,spot' },
        retention: 'record',
      })
      await addLog({ kind: 'settings.changed', reason: 'payment_table', retention: 'record' })
      await addLog({ kind: 'waiter_call.called', serviceDate: yesterday, actor: 'guest' })
    })

    afterAll(async () => {
      await world?.close()
    })

    describe('the sent orders', () => {
      it('lists the day newest first, with counts that ignore the search', async () => {
        const read = await readSentOrders(world.app, input(user(nightUser)))
        if (!read.ok) throw new Error(read.code)
        expect(read.page.rows.map((row) => row.reference)).toEqual([
          'K5E',
          'K4D',
          'K3C',
          'K2B',
          'K1A',
        ])
        expect(read.page.counts).toEqual({
          all: 5,
          notAdded: 2,
          added: 2,
          notSent: 1,
          unconfirmed: 1,
        })
        const row = read.page.rows[1]
        expect(row?.itemCount).toBe(2)
        expect(row?.totalMinor).toBe(500)
        expect(row?.table).toBe('4')
        expect(row?.numbered).toBe(true)
      })

      it('names who answered an Unconfirmed one, and where the answer came from', async () => {
        const read = await readSentOrders(world.app, input(user(nightUser)))
        if (!read.ok) throw new Error(read.code)
        const answered = read.page.rows.find((row) => row.reference === 'K4D')
        expect(answered?.answer).toEqual({
          answer: 'found',
          who: { kind: 'person', name: 'Waiter' },
          via: 'telegram',
        })
        const late = read.page.rows.find((row) => row.reference === 'K3C')
        expect(late?.landedAt).not.toBeNull()
        expect(late?.answer).toBeNull()
      })

      it('finds by reference (any case, from its first character) or by table, over the whole day', async () => {
        const byRef = await readSentOrders(world.app, { ...input(user(nightUser)), search: 'k2' })
        if (!byRef.ok) throw new Error(byRef.code)
        expect(byRef.page.rows.map((row) => row.reference)).toEqual(['K2B'])
        const byTable = await readSentOrders(world.app, { ...input(user(nightUser)), search: '1' })
        if (!byTable.ok) throw new Error(byTable.code)
        expect(byTable.page.rows.map((row) => row.reference)).toEqual(['K5E', 'K1A'])
        // A `%` is text, not a pattern.
        const wild = await readSentOrders(world.app, { ...input(user(nightUser)), search: '%' })
        if (!wild.ok) throw new Error(wild.code)
        expect(wild.page.rows).toHaveLength(0)
      })

      it('keeps only the ones that never reached the bill for "Not added", and pages', async () => {
        const read = await readSentOrders(world.app, {
          ...input(user(nightUser)),
          notAddedOnly: true,
        })
        if (!read.ok) throw new Error(read.code)
        expect(read.page.rows.map((row) => row.reference)).toEqual(['K3C', 'K2B'])
        const paged = await readSentOrders(world.app, { ...input(user(nightUser)), limit: 2 })
        if (!paged.ok) throw new Error(paged.code)
        expect(paged.page.rows).toHaveLength(2)
        expect(paged.page.hasMore).toBe(true)
      })

      it('shows every role that sees Tonight the list, but an earlier day only to the night screens', async () => {
        const waiter = await readSentOrders(world.app, input(user(waiterUser)))
        expect(waiter.ok).toBe(true)
        const earlier = await readSentOrders(world.app, {
          ...input(user(waiterUser)),
          day: yesterday,
        })
        expect(earlier).toEqual({ ok: false, code: 'permission_denied' })
        const staff = await readSentOrders(world.app, { ...input(user(nightUser)), day: yesterday })
        if (!staff.ok) throw new Error(staff.code)
        expect(staff.page.rows.map((row) => row.reference)).toEqual(['OLD'])
      })

      it('gives one sent order its lines, notes and steps', async () => {
        const read = await readSentOrderDetail(world.app, {
          ...input(user(waiterUser)),
          sentOrderId: ids.found as string,
        })
        if (!read.ok) throw new Error(read.code)
        const detail = read.detail
        // Each line names its item and says whether it is marked sold out tonight (D147,
        // #437), so the sheet can offer the tap without a second read.
        expect(detail?.lines).toEqual([
          {
            itemId: ids['found.item'],
            qty: 2,
            name: 'Gin tonic',
            optionNames: ['no mint'],
            unitMinor: 250,
            note: 'extra ice',
            soldOut: false,
            offSale: null,
          },
        ])
        expect(detail?.steps.map((step) => step.toState)).toEqual(['unconfirmed', 'added'])
        expect(detail?.steps[1]?.who).toEqual({ kind: 'person', name: 'Waiter' })
        const missing = await readSentOrderDetail(world.app, {
          ...input(user(waiterUser)),
          sentOrderId: newId('so'),
        })
        if (!missing.ok) throw new Error(missing.code)
        expect(missing.detail).toBeNull()
      })

      it('opens an earlier day’s order by id only to whoever reads that day (#1243)', async () => {
        const read = (userId: string, name: string) =>
          readSentOrderDetail(world.app, {
            ...input(user(userId)),
            sentOrderId: ids[name] as string,
          })
        // The waiter reads tonight's, and the earlier day's no more by id than in the list.
        expect(await read(waiterUser, 'added')).toMatchObject({
          ok: true,
          detail: { order: { reference: 'K1A' } },
        })
        expect(await read(waiterUser, 'old')).toEqual({ ok: false, code: 'permission_denied' })
        // `night.view`, `night.view_full`, and `log.view`: the Log opens the orders of its day.
        for (const userId of [nightUser, managerUser, logUser])
          expect(await read(userId, 'old')).toMatchObject({
            ok: true,
            detail: { order: { reference: 'OLD' } },
          })
        // The Log's right opens the sheet of a line and not the earlier day's list.
        expect(
          await readSentOrders(world.app, { ...input(user(logUser)), day: yesterday }),
        ).toEqual({ ok: false, code: 'permission_denied' })
      })

      it('says which lines the POS has off sale, and keeps that apart from our own mark (rule 5)', async () => {
        const hash = '0'.repeat(64)
        // A till row must name the till's record it came from (field_values_till_provenance).
        const integrationId = newId('in')
        const recordId = newId('sr')
        await world.owner.query(
          `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'barsy', $3)`,
          [
            integrationId,
            world.tenantId,
            `${integrationId.slice(3, 15).toLowerCase()}.offsale.test`,
          ],
        )
        await world.owner.query(
          `insert into restro.source_records
             (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
           values ($1, $2, $3, 'article', 'ext-off-sale', 'master', $4, '{}', '{}'::jsonb)`,
          [recordId, world.tenantId, integrationId, hash],
        )
        const seedItem = async (name: string, rows: readonly (readonly [string, string])[]) => {
          const itemId = ids[`${name}.item`] as string
          await world.owner.query(
            `insert into restro.nodes (id, tenant_id, node_type) values ($1, $2, 'item')`,
            [itemId, world.tenantId],
          )
          for (const [layer, source] of rows) {
            await world.owner.query(
              `insert into restro.field_values
               (tenant_id, node_id, field_key, layer, scope, value, value_hash, source, job_id,
                actor, observed_at, source_record_id, mapping_version)
               values ($1, $2, 'for_sale', $3, 'master', 'false'::jsonb, $4, $5, 'test', 'system',
                now(), $6, $7)`,
              [
                world.tenantId,
                itemId,
                layer,
                hash,
                source,
                layer === 'till' ? recordId : null,
                layer === 'till' ? 1 : null,
              ],
            )
          }
        }
        const read = async (name: string) => {
          const answer = await readSentOrderDetail(world.app, {
            ...input(user(nightUser)),
            sentOrderId: ids[name] as string,
          })
          if (!answer.ok) throw new Error(answer.code)
          return answer.detail?.lines[0]
        }
        const mark = [`edition:service:${day}`, 'manual'] as const
        try {
          await addSent('off_till', { state: 'added', reference: 'OF1', tableIndex: 0 })
          await addSent('off_both', { state: 'added', reference: 'OF2', tableIndex: 0 })
          await addSent('off_marked', { state: 'added', reference: 'OF3', tableIndex: 0 })
          await addSent('off_on', { state: 'added', reference: 'OF4', tableIndex: 0 })
          await seedItem('off_till', [['till', 'till:sim']])
          await seedItem('off_both', [['till', 'till:sim'], mark])
          await seedItem('off_marked', [mark])
          await seedItem('off_on', [])
          expect(await read('off_till')).toMatchObject({ soldOut: false, offSale: 'till' })
          // Marked by us and off sale in the POS: both facts come back, and the POS's word holds.
          expect(await read('off_both')).toMatchObject({ soldOut: true, offSale: 'till' })
          expect(await read('off_marked')).toMatchObject({ soldOut: true, offSale: null })
          expect(await read('off_on')).toMatchObject({ soldOut: false, offSale: null })
        } finally {
          // Later tests count the day's orders: leave it as found.
          const names = ['off_till', 'off_both', 'off_marked', 'off_on']
          const items = names.map((name) => ids[`${name}.item`])
          await world.owner.query('delete from restro.field_values where node_id = any($1)', [
            items,
          ])
          await world.owner.query('delete from restro.nodes where id = any($1)', [items])
          await world.owner.query('delete from restro.source_records where id = $1', [recordId])
          await world.owner.query('delete from restro.integrations where id = $1', [integrationId])
          await world.owner.query('delete from restro.sent_orders where id = any($1)', [
            names.map((name) => ids[name]),
          ])
        }
      })
    })

    describe('the Log', () => {
      it('is refused without log.view', async () => {
        expect(await readLog(world.app, input(user(nightUser)))).toEqual({
          ok: false,
          code: 'permission_denied',
        })
        expect(await readLog(world.app, input(user(waiterUser)))).toEqual({
          ok: false,
          code: 'permission_denied',
        })
      })

      it('shows the day newest first and never a lease taken over', async () => {
        const read = await readLog(world.app, input(user(managerUser)))
        if (!read.ok) throw new Error(read.code)
        const kinds = read.page.rows.map((row) => row.kind)
        expect(kinds).not.toContain('lease.taken_over')
        expect(kinds[0]).toBe('settings.changed')
        expect(kinds).toContain('waiter_call.called')
        const seqs = read.page.rows.map((row) => row.seq)
        expect(seqs).toEqual([...seqs].sort((a, b) => b - a))
        expect(read.page.days).toContain(yesterday)
      })

      it('keeps the code that words an alert’s title (#1214)', async () => {
        const codeDay = '2026-01-03'
        await addLog({
          kind: 'alert.raised',
          reason: 'ordering_paused',
          details: { alertId: 'al_x', code: 'not_released' },
          serviceDate: codeDay,
        })
        const read = await readLog(world.app, { ...input(user(managerUser)), day: codeDay })
        if (!read.ok) throw new Error(read.code)
        expect(read.page.rows[0]?.alertSaid).toEqual({ code: 'not_released' })
      })

      it('keeps the keys a settings change named, one by one (S15)', async () => {
        const read = await readLog(world.app, input(user(managerUser)))
        if (!read.ok) throw new Error(read.code)
        const changes = read.page.rows.filter((row) => row.kind === 'settings.changed')
        expect(changes.map((row) => [row.reason, row.settingKeys])).toEqual([
          ['payment_table', []],
          ['ordering', ['capMinor', 'spot']],
        ])
      })

      it('filters by kind group and searches by reference or table', async () => {
        const pauses = await readLog(world.app, { ...input(user(managerUser)), group: 'pauses' })
        if (!pauses.ok) throw new Error(pauses.code)
        expect(pauses.page.rows.map((row) => row.kind)).toEqual(['pause.started'])
        expect(pauses.page.rows[0]?.scope).toEqual({ kind: 'venue', name: null })
        const byRef = await readLog(world.app, { ...input(user(managerUser)), search: 'k4' })
        if (!byRef.ok) throw new Error(byRef.code)
        expect(byRef.page.rows.map((row) => row.reference)).toEqual(['K4D', 'K4D'])
        expect(byRef.page.rows[0]?.who).toEqual({ kind: 'person', name: 'Waiter' })
        expect(byRef.page.rows[0]?.via).toBe('telegram')
        const byTable = await readLog(world.app, { ...input(user(managerUser)), search: '2' })
        if (!byTable.ok) throw new Error(byTable.code)
        expect(byTable.page.rows.map((row) => row.kind)).toEqual(['waiter_call.called'])
        expect(byTable.page.rows[0]?.who).toEqual({ kind: 'guest' })
      })

      it('shows the Restro team’s own alerts to the Restro team only (D122 §7)', async () => {
        const operatorId = await world.addUser('member')
        await world.addOperator(operatorId)
        // A venue alert, and a day holding nothing but one of the team's own.
        const lonelyDay = '2026-01-05'
        await addLog({ kind: 'alert.raised', reason: 'ordering_paused' })
        for (const reason of TEAM_ALERT_KINDS) {
          await addLog({ kind: 'alert.raised', reason })
          await addLog({ kind: 'alert.done', reason })
        }
        await addLog({ kind: 'alert.raised', reason: 'order_pace', serviceDate: lonelyDay })

        const alertsFor = async (actor: ServiceActor) => {
          const read = await readLog(world.app, input(actor))
          if (!read.ok) throw new Error(read.code)
          return {
            reasons: read.page.rows
              .filter((row) => row.kind.startsWith('alert.'))
              .map((row) => row.reason),
            others: read.page.rows.filter((row) => !row.kind.startsWith('alert.')).length,
            days: read.page.days,
          }
        }

        const venue = await alertsFor(user(managerUser))
        expect(venue.reasons).toEqual(['ordering_paused'])
        expect(venue.days).not.toContain(lonelyDay)

        const team = await alertsFor({
          kind: 'operator',
          userId: operatorId,
          sessionId: 'sess-operator',
        })
        expect(team.reasons).toContain('ordering_paused')
        for (const reason of TEAM_ALERT_KINDS) expect(team.reasons).toContain(reason)
        expect(team.days).toContain(lonelyDay)
        // Nothing else moves: both read the same other lines.
        expect(team.others).toBe(venue.others)
        // Named as a plain account, as on a shared device, the grant opens nothing.
        expect(await readLog(world.app, input(user(operatorId)))).toMatchObject({
          ok: false,
          code: 'permission_denied',
        })
      })

      it('says Restro’s team for a person of it, never who (D211)', async () => {
        const teamDay = '2026-01-07'
        const operatorId = await world.addUser()
        await addLog({
          kind: 'restro.changed',
          reason: 'menus',
          actor: `operator:${operatorId}`,
          serviceDate: teamDay,
        })
        const read = await readLog(world.app, { ...input(user(managerUser)), day: teamDay })
        if (!read.ok) throw new Error(read.code)
        expect(read.page.rows.map((row) => [row.kind, row.reason, row.who])).toEqual([
          ['restro.changed', 'menus', { kind: 'restro_team' }],
        ])
        expect(JSON.stringify(read.page)).not.toContain(operatorId)
      })

      it('names a device by its pairing code until it is paired (#311)', async () => {
        const codeDay = '2026-01-06'
        const deviceId = newId('dv')
        const { rows } = await world.owner.query<{ id: string }>(
          `select id from restro.roles where tenant_id = $1 order by id limit 1`,
          [world.tenantId],
        )
        expect(rows[0]?.id).toBeDefined()
        await world.owner.query(
          `insert into restro.device_pairing_codes
           (tenant_id, device_id, venue_id, name, selector, code_hash, expires_at, source, actor, job_id)
         values ($1, $2, $3, 'Terrace tablet', 'ABC', $4, now() + interval '5 minutes', $5, $6, $7)`,
          [world.tenantId, deviceId, world.venueId, 'b'.repeat(64), ...seed],
        )
        await addLog({
          kind: 'device.changed',
          toState: 'code_issued',
          // The role picked for it is in the entry too; the entry is about the tablet.
          details: { deviceId, roleId: rows[0]?.id },
          serviceDate: codeDay,
        })
        const read = await readLog(world.app, { ...input(user(managerUser)), day: codeDay })
        if (!read.ok) throw new Error(read.code)
        expect(read.page.rows.map((row) => [row.toState, row.subject])).toEqual([
          ['code_issued', 'Terrace tablet'],
        ])
      })

      it('reads an earlier night by its date, and a future one as today', async () => {
        const earlier = await readLog(world.app, { ...input(user(managerUser)), day: yesterday })
        if (!earlier.ok) throw new Error(earlier.code)
        expect(earlier.page.today).toBe(false)
        expect(earlier.page.rows).toHaveLength(1)
        const future = await readLog(world.app, { ...input(user(managerUser)), day: '2999-01-01' })
        if (!future.ok) throw new Error(future.code)
        expect(future.page.day).toBe(day)
      })
    })

    describe('the end of the night', () => {
      it('is refused to a role without night.view or night.view_full', async () => {
        expect(await readNight(world.app, input(user(waiterUser)))).toEqual({
          ok: false,
          code: 'permission_denied',
        })
      })

      it('gives staff the first sections and no money; a manager the whole page', async () => {
        const staff = await readNight(world.app, input(user(nightUser)))
        if (!staff.ok) throw new Error(staff.code)
        expect(staff.night.full).toBe(false)
        expect(staff.night.money).toBeNull()
        const manager = await readNight(world.app, input(user(managerUser)))
        if (!manager.ok) throw new Error(manager.code)
        expect(manager.night.full).toBe(true)
        expect(manager.night.money).toEqual({
          payments: 0,
          capturedMinor: 0,
          tipMinor: 0,
          paymentsTipped: 0,
          paymentsUnconfirmed: 0,
          unconfirmedMinor: 0,
        })
      })

      it('lists the Unconfirmed order to fix and counts the live night', async () => {
        const read = await readNight(world.app, input(user(managerUser)))
        if (!read.ok) throw new Error(read.code)
        const { night } = read
        expect(night.today).toBe(true)
        expect(night.hasService).toBe(true)
        expect(night.fix.map((row) => row.reference)).toEqual(['K3C'])
        expect(night.fix[0]?.items).toEqual([{ name: 'Gin tonic', options: ['no mint'], qty: 2 }])
        expect(night.fix[0]?.landedAt).not.toBeNull()
        expect(night.sent.counts.all).toBe(5)
        expect(night.sent.notAdded.rows.map((row) => row.reference)).toEqual(['K3C', 'K2B'])
        expect(night.totals).toMatchObject({
          sentOrders: 5,
          sentOrdersAdded: 2,
          sentOrdersNotSent: 1,
          sentOrdersUnconfirmed: 1,
          addedMinor: 1000,
        })
        expect(night.days).toContain(yesterday)
      })

      it('reads a closed day from its written totals and lists its answered problems', async () => {
        await world.owner.query(
          `insert into restro.service_days (tenant_id, venue_id, service_date, totals, source, actor, job_id)
         values ($1, $2, $3, $4::jsonb, 'worker', 'system', 'test-seed')`,
          [
            world.tenantId,
            world.venueId,
            yesterday,
            JSON.stringify({ sittings: 7, sentOrders: 9, sentOrdersAdded: 6, addedMinor: 4200 }),
          ],
        )
        const read = await readNight(world.app, { ...input(user(managerUser)), day: yesterday })
        if (!read.ok) throw new Error(read.code)
        expect(read.night.today).toBe(false)
        // The written totals win over a recount (the rows of the day were not the whole night).
        expect(read.night.totals).toMatchObject({ sittings: 7, sentOrders: 9, addedMinor: 4200 })
        expect(read.night.totals.waiterCalls).toBe(0)
        // A night closed before the funnel was written: unknown, never 0 (#358).
        expect(read.night.totals).toMatchObject({
          menusOpened: null,
          sendsTried: null,
          languageChosen: null,
          posAnswerSeconds: null,
        })
        expect(read.night.money?.paymentsTipped).toBeNull()
      })

      it('gives the funnel to night.view and the tip count only to night.view_full', async () => {
        const staff = await readNight(world.app, input(user(nightUser)))
        if (!staff.ok) throw new Error(staff.code)
        // Counted live: a day with no events reads zeros, and the funnel is in the totals.
        expect(staff.night.totals).toMatchObject({
          menusOpened: 0,
          sendsRefused: 0,
          languageChosen: {},
        })
        expect(staff.night.money).toBeNull()
        expect(JSON.stringify(staff.night)).not.toContain('paymentsTipped')
        const manager = await readNight(world.app, input(user(managerUser)))
        if (!manager.ok) throw new Error(manager.code)
        expect(manager.night.totals).toMatchObject({ menusOpened: 0 })
        expect(manager.night.money).toMatchObject({ paymentsTipped: 0 })
      })

      it('holds the message of a closed day: counts and the problems, nothing else', async () => {
        await world.owner.query(
          `insert into restro.service_days (tenant_id, venue_id, service_date, totals, source, actor, job_id)
         values ($1, $2, $3, $4::jsonb, 'worker', 'system', 'test-seed')
         on conflict do nothing`,
          [
            world.tenantId,
            world.venueId,
            day,
            JSON.stringify({
              sentOrders: 5,
              sentOrdersAdded: 2,
              sentOrdersNotSent: 1,
              sentOrdersUnconfirmed: 1,
              tipMinor: 999,
            }),
          ],
        )
        const report = await readNightReport(world.app, {
          tenantId: world.tenantId,
          venueId: world.venueId,
          day,
        })
        expect(report).toMatchObject({
          day,
          sentOrders: 5,
          added: 2,
          notSent: 1,
          unconfirmed: 1,
          fix: [{ reference: 'K3C', name: null, number: '3' }],
        })
        expect(JSON.stringify(report)).not.toContain('999')
        expect(
          await readNightReport(world.app, {
            tenantId: world.tenantId,
            venueId: world.venueId,
            day: '2001-01-01',
          }),
        ).toBeNull()
      })
    })

    describe('the export of a date range (#87)', () => {
      const exporting = () => seedCan('records.export', world.tenantId, world.venueId)

      it('lists the days of the range that hold sent orders and Log lines, oldest first', async () => {
        const read = await readExportDays(world.app, exporting(), {
          ...input(user(managerUser)),
          from: yesterday,
          to: day,
        })
        if (!read.ok) throw new Error(read.code)
        expect(read.sentDays).toEqual([yesterday, day])
        expect(read.logDays.every((d) => d >= yesterday && d <= day)).toBe(true)
        const narrow = await readExportDays(world.app, exporting(), {
          ...input(user(managerUser)),
          from: day,
          to: day,
        })
        expect(narrow.ok && narrow.sentDays).toEqual([day])
      })

      it('takes the proof of its own permission at that venue, and no other', async () => {
        const range = { ...input(user(managerUser)), from: yesterday, to: day }
        const elsewhere = seedCan('records.export', world.tenantId, newId('vn'))
        expect(await readExportDays(world.app, elsewhere, range)).toEqual({
          ok: false,
          code: 'permission_denied',
        })
        const log = seedCan('records.log', world.tenantId, world.venueId)
        // @ts-expect-error the Log's own proof is not enough for a file of it
        expect(await readExportDays(world.app, log, range)).toEqual({
          ok: false,
          code: 'permission_denied',
        })
      })

      it('refuses a range that is backwards, not a date or too long', async () => {
        const refused = (from: string, to: string) =>
          readExportDays(world.app, exporting(), { ...input(user(managerUser)), from, to })
        expect(await refused(day, yesterday)).toEqual({ ok: false, code: 'invalid_range' })
        expect(await refused('soon', day)).toEqual({ ok: false, code: 'invalid_range' })
        const long = new Date(Date.parse(`${day}T00:00:00Z`) - MAX_EXPORT_DAYS * 86_400_000)
        expect(await refused(long.toISOString().slice(0, 10), day)).toEqual({
          ok: false,
          code: 'invalid_range',
        })
      })
    })
  },
)
