// @vitest-environment jsdom
// #1384: a guest who took a part of a shared bill with a tip read the tip twice. Core's hold is
// already the part and its tip together, and the share's sheet added the tip once more. So the
// amount here is never typed in: core's own `share.hold` makes it from a part and a tip, the guest
// route answers it, and the real page draws it, at the card form and on the paid screen.
// Needs a real Postgres; no provider and no POS is called.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { type MenuSnapshot, newId, serviceDate } from '@restro/core'
import { createArea, createIntegration, createTable, upsertBarsyVenues } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { applyService, forgetGuestCodes, hashPaymentHandle } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { type GuestTableState, payMoney } from '@restro/shell'
import { fixture } from '@restro/shell/testing'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { DEFAULT_FACE_ID, faceEntry } from '@/faces/registry'
import { files } from '@/guest/load'
import { shareHandleKey } from '@/guest/services-client'
import { type GuestApiDeps, handleGuestState } from './guest-api'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from './test-database'

vi.mock('../connectors/card-forms', async (importOriginal) => {
  const real = await importOriginal<typeof import('../connectors/card-forms')>()
  return {
    ...real,
    cardFormFor: () => ({
      kind: 'sim-pay',
      processor: 'Simulated payments',
      returnKeys: [],
      // The provider's form draws the label the sheet hands it on its own confirm button.
      mount: (target: HTMLElement, props: { label: string }) => {
        const button = target.ownerDocument.createElement('button')
        button.dataset.slot = 'pay.form.submit'
        button.textContent = props.label
        target.replaceChildren(button)
        return { update: () => {}, unmount: () => target.replaceChildren() }
      },
    }),
  }
})

vi.setConfig({ testTimeout: 40_000 })

const SEED = ['restro', 'system', 'test-seed'] as const
const PART_MINOR = 4_000
const TIP_PERCENT = 10
const TIP_MINOR = 400

const PUBLIC_CODE = 'k3x9p2m7qa1z'
const SLUG = 'demo-club'
const PARAM = `${SLUG}-${PUBLIC_CODE}`

/** The published files the page reads, for the table whose code is `token`. */
function published(token: string): Map<string, unknown> {
  const snapshot: MenuSnapshot = fixture('features-on').snapshot
  const { id, version, hash, venue_id, menu_id } = snapshot.snapshot
  const index = { venue_id, menu_id, slug: SLUG }
  const pointer = { snapshot_id: id, version, hash }
  return new Map<string, unknown>([
    [files.index('/cdn', PUBLIC_CODE), index],
    [files.current('/cdn', index), pointer],
    [files.snapshot('/cdn', pointer), snapshot],
    [files.live('/cdn', index), { version, items: {} }],
    [
      files.table('/cdn', createHash('sha256').update(token).digest('hex')),
      { venue_public_id: PUBLIC_CODE, venue_slug: SLUG, table_label: '1' },
    ],
  ])
}

/** A table where paying, tips and sharing are on; its share comes from the real route. */
const tableState = (): GuestTableState =>
  ({
    unchanged: false,
    version: 1,
    next: 10_000,
    table: { label: '1' },
    groupKey: 0,
    group: null,
    ordering: {
      state: 'on',
      notesAndOptions: true,
      payFirst: 'off',
      paying: 'on',
      payingProvider: 'sim-pay',
      payingLegal: null,
      minCardMinor: 50,
      tips: true,
      sharing: true,
      receiptEmail: false,
      night: { state: 'open', at: null },
    },
    location: {
      state: 'off',
      passSeconds: null,
      dayEndsInSeconds: 3_600,
      venueName: 'Club',
      privacyUrl: null,
    },
    order: { lines: [], removed: [], earlier: null },
    sentOrders: [],
    waiterCall: null,
    bill: null,
  }) as GuestTableState

describe.skipIf(!hasDatabase)('a part of a shared bill with a tip, on the guest’s phone', () => {
  let owner: pg.Pool
  let app: DbPool
  let tenantId = ''
  let venueId = ''
  let night = ''
  let tableId = ''
  let sitting = ''
  const code = newId('tb')
  const account = `simacct_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    await faceEntry(DEFAULT_FACE_ID).load()
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { max: 4 })
    const slug = testSlug('share-tip')
    tenantId = newId('tn')
    await prepareTenant(app, { tenantId, name: slug })
    const venue = await prepareVenue(app, tenantId, { name: slug, slug })
    venueId = venue.id
    night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
    const area = await createArea(app, seedAuthority(tenantId), venueId, 'Hall')
    if (!area.ok) throw new Error('area refused')
    const made = await createTable(app, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: 'Table 1',
      number: '1',
    })
    if (!made.ok) throw new Error('table refused')
    tableId = made.table.id
    await owner.query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
      tableId,
      code,
      createHash('sha256').update(code).digest('hex'),
    ])
    // The table's POS puts a tip on the receipt: without that no tip is taken.
    const pos = await createIntegration(app, seedAuthority(tenantId), {
      kind: 'sim',
      host: `${slug}.test`,
    })
    await upsertBarsyVenues(app, seedAuthority(tenantId), pos.id, [{ bid: 1, name: slug }])
    await owner.query(
      `update restro.integrations
          set config = config || '{"service_capabilities": {"record_tip_on_close": true}}'::jsonb
        where id = $1`,
      [pos.id],
    )
    await owner.query(
      `insert into restro.places
         (id, tenant_id, integration_id, bid, place_id, place_num, is_public, table_id)
       values ($1, $2, $3, 1, '1', '1', true, $1)`,
      [tableId, tenantId, pos.id],
    )
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), $4, $5, $6)`,
      [tenantId, venueId, account, ...SEED],
    )
    sitting = newId('st')
    await owner.query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
      [sitting, tenantId, venueId, tableId, night, ...SEED],
    )
  }, 120_000)

  afterAll(async () => {
    const client = await owner.connect()
    try {
      await client.query("set session_replication_role = 'replica'")
      const { rows } = await client.query<{ name: string }>(
        `select c.table_name as name from information_schema.columns c
           join information_schema.tables t using (table_schema, table_name)
          where c.table_schema = 'restro' and c.column_name = 'tenant_id'
            and t.table_type = 'BASE TABLE'`,
      )
      for (const { name } of rows) {
        await client.query(`delete from restro."${name}" where tenant_id = $1`, [tenantId])
      }
      await client.query('delete from restro.tenants where id = $1', [tenantId])
    } finally {
      await client.query("set session_replication_role = 'origin'")
      client.release()
    }
    await app.end()
    await owner.end()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  const run = async (origin: 'guest' | 'worker', command: Record<string, unknown>) => {
    const { result } = await applyService(app, command, {
      tenantId,
      venueId,
      origin,
      actor: { kind: origin === 'guest' ? 'guest' : 'system' },
      jobId: `test-${randomUUID()}`,
    })
    expect(result).toMatchObject({ status: 'accepted' })
  }

  /** A guest takes a part of a shared bill and adds a tip: core makes the hold, up to its form. */
  async function takePart() {
    await owner.query(
      `update restro.payments set state = 'released', settled_at = now()
        where venue_id = $1 and settled_at is null`,
      [venueId],
    )
    const paymentId = newId('py')
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, shared_minor, currency, provider_kind, provider_account_ref,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', 'requested', $7, 10000, 0, 10000, 'EUR',
               'sim-pay', $8, $9, $10, $11)`,
      [
        paymentId,
        tenantId,
        venueId,
        tableId,
        sitting,
        night,
        hashPaymentHandle(randomBytes(16).toString('base64url')),
        account,
        ...SEED,
      ],
    )
    const handle = randomBytes(16).toString('base64url')
    await run('guest', {
      type: 'share.hold',
      tableId,
      actionId: randomUUID(),
      ageMs: 0,
      handleHash: hashPaymentHandle(handle),
      paymentId,
      part: { kind: 'amount', minor: PART_MINOR },
      tip: { kind: 'percent', percent: TIP_PERCENT },
    })
    const { rows } = await owner.query<{ id: string; amount: string; tip: string }>(
      `select id, amount_minor as amount, tip_minor as tip
         from restro.payment_holds where payment_id = $1`,
      [paymentId],
    )
    const hold = rows[0]
    if (hold === undefined) throw new Error('core made no hold')
    // What core means by the hold's amount: the part and its tip.
    expect({ amount: Number(hold.amount), tip: Number(hold.tip) }).toEqual({
      amount: PART_MINOR + TIP_MINOR,
      tip: TIP_MINOR,
    })
    await run('worker', {
      type: 'share.hold_created',
      paymentId,
      holdId: hold.id,
      providerPaymentRef: `simpay_${hold.id}`,
      formValues: { clientSecret: 'cs_test' },
    })
    return { paymentId, holdId: hold.id, handle, charged: Number(hold.amount) }
  }

  /** Opens the sheet on the real page, on the phone that holds this part. */
  async function openShare(handle: string): Promise<void> {
    const bodies = published(code)
    const deps: GuestApiDeps = {
      pool: app,
      passKey: null,
      queueReading: async () => undefined,
      queuePayment: async () => undefined,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/guest/state')) {
          forgetGuestCodes()
          // jsdom's abort signal is not the one Node's Request takes.
          const { signal: _signal, ...rest } = init ?? {}
          const response = await handleGuestState(
            new Request(new URL(url, 'http://localhost'), rest),
            deps,
          )
          const { share } = (await response.json()) as Pick<GuestTableState, 'share'>
          return Response.json({ ...tableState(), share })
        }
        const body = bodies.get(url)
        return body === undefined ? new Response(null, { status: 404 }) : Response.json(body)
      }),
    )
    window.localStorage.setItem(shareHandleKey(code), `${handle}|${Date.now() + 3_600_000}`)
    window.history.replaceState(null, '', `/m/${PARAM}?lang=en#t=${code}`)
    const { GuestMenu } = await import('@/guest/guest-menu')
    render(<GuestMenu venue={PARAM} />)
    fireEvent.click(await drawn('[data-slot="menu.pay"]'))
  }

  const drawn = (selector: string) =>
    waitFor(
      () => {
        const found = document.querySelector<HTMLElement>(selector)
        if (found === null) throw new Error(`not drawn: ${selector}`)
        return found
      },
      { timeout: 20_000 },
    )

  const total = () => drawn('.ro-sum.is-big b')

  it('says what the card is asked for above the card form', async () => {
    const part = await takePart()
    await openShare(part.handle)
    await drawn('[data-slot="pay.form.submit"]')
    expect((await total()).textContent).toBe(payMoney(part.charged, 'EUR', 'en_US'))
  })

  it('says the same amount on the button that confirms the card', async () => {
    const part = await takePart()
    await openShare(part.handle)
    const submit = await drawn('[data-slot="pay.form.submit"]')
    expect(submit.textContent).toContain(payMoney(part.charged, 'EUR', 'en_US'))
  })

  it('says what was charged on the paid screen', async () => {
    const part = await takePart()
    // The bill closed and this card was charged what core's hold asked for.
    await owner.query(
      `update restro.payment_holds
          set state = 'captured', captured_minor = amount_minor, form_values = null,
              settled_at = now()
        where id = $1`,
      [part.holdId],
    )
    await owner.query(
      `update restro.payments
          set state = 'captured', captured_minor = $2, settled_at = now() where id = $1`,
      [part.paymentId, part.charged],
    )
    await openShare(part.handle)
    await drawn('[data-slot="share.number"]')
    expect((await total()).textContent).toBe(payMoney(part.charged, 'EUR', 'en_US'))
  })
})
