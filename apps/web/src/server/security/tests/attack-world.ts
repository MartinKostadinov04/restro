// Two seeded organisations for the attack tests (the repair-review's A7). Each has an owner, an
// admin and a plain member, two venues, and one row of nearly everything a command can name: menu,
// section, item, tag, area, table with a code, person, role, device, sitting, sent order, payment,
// refund, alert, call, pause, snapshots, asset, integration, bar, reservation. Every name carries a marker, so a
// leak in an answer shows; `fingerprint` hashes every tenant-bound row, so a write shows.

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import {
  BASIC_DESIGN_VALUES,
  DEFAULT_ORDERING_SETTINGS,
  hashTableCode,
  newId,
  type ServiceHours,
  serviceDate,
  styleValuesOf,
} from '@restro/core'
import {
  createArea,
  createIntegration,
  createTable,
  findOrCreateAttribute,
  startEnrichmentRun,
} from '@restro/core/apply'
import {
  prepareMenu,
  preparePosHeading,
  prepareTenant,
  prepareVenue,
} from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
  deviceCodeSelector,
  endpointHashOf,
  generateDeviceCode,
  PHONE_ACCOUNT_EMAIL_DOMAIN,
} from '@restro/core/service'
import type pg from 'pg'

import { createItemAction, createSectionAction } from '@/composer/actions'
import { createTagAction } from '@/composer/tag-actions'

import { openHoursAround } from '../../../../../../packages/core/src/testing/open-hours'
import { useTestServerEnvironment } from '../../test-database'
import { asked } from '../attack-session'

const SEED = ['restro', 'system', 'attack-seed'] as const

/**
 * The server's environment for a call of the attack table. Every key a write needs is there: without
 * one it answers `failed` and writes nothing, whoever asks, so a refusal would show nothing.
 * `tenancy-control.test.ts` holds that no call fails for want of one.
 */
export function useAttackEnvironment(): void {
  useTestServerEnvironment()
  // The worker is never reached.
  process.env.WORKER_REVEAL_URL = 'http://localhost:9/attack-no-worker'
  process.env.REVEAL_SERVICE_TOKEN = 'attack-test-token-attack-test-token-000'
  // The booking link's key, so the payment link's attack reaches the booking's own check.
  process.env.GUEST_LINK_KEY ??= `attack-test-guest-link-key-${'k'.repeat(32)}`
  // What a new person, a PIN and a table code are looked up and sealed with.
  process.env.STAFF_PIN_PEPPER = 'a-test-pepper-of-at-least-32-characters'
  process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64url')
}

export interface SeededVenue {
  readonly id: string
  readonly name: string
  /**
   * The service day the venue's rows are dated: tonight by the venue's own clock (D45), as the app
   * counts it. Between midnight UTC and the end of that day, the UTC date is already the next one.
   */
  readonly night: string
  readonly menu: string
  readonly section: string
  readonly item: string
  readonly tag: string
  /** An attribute of the venue's own, staff's alone, named after the marker (#1447). */
  readonly attribute: string
  readonly area: string
  readonly table: string
  readonly table2: string
  readonly tableCode: string
  readonly role: string
  readonly staff: string
  readonly device: string
  /** Somebody who signs in on their own phone (#1280), with the phone and its account. */
  readonly phonePerson: string
  readonly phoneAccount: string
  readonly phone: string
  /** A live code `staff` could add a phone with. */
  readonly phoneCode: string
  /** The venue's floor plan, named after the organisation's marker (#327). */
  readonly plan: string
  /** A spot on the venue's floor plan, with its seats (#325), named after the marker too. */
  readonly spot: string
  /** A spot of the same plan kept out of use, and the block that holds it (#327). */
  readonly blockedSpot: string
  readonly block: string
  readonly deviceSession: string
  readonly sitting: string
  readonly sentOrder: string
  readonly reservation: string
  /** The booking's guest, a regular named after the marker, with a private note (#333). */
  readonly guest: string
  readonly payment: string
  /** A booking's captured prepayment whose receipt the till owes (#585). */
  readonly prepayment: string
  /**
   * A captured payment of tonight with one paid line the POS closed (148): refundable by its own
   * venue's staff, so only tenancy stands between another tenant and a refund of it.
   */
  readonly paidPayment: string
  readonly refund: string
  readonly alert: string
  readonly waiterCall: string
  readonly pause: string
  readonly bar: string
  readonly heldSnapshot: string
  readonly publishedSnapshot: string
  /** An open upload of the menu, over its item (D208). */
  readonly fillRun: string
}

export interface SeededOrg {
  readonly tenantId: string
  readonly marker: string
  readonly ownerId: string
  readonly adminId: string
  readonly memberId: string
  readonly integration: string
  readonly asset: string
  /** A picture that is stored with its phone sizes: only its owner stands in the way of using it. */
  readonly readyAsset: string
  /** A saved Style of the organisation (D129, My styles), which no other organisation may name. */
  readonly styleId: string
  /** A device of the owner's for Web Push, which an attack may name but never end. */
  readonly pushEndpoint: string
  /** An option heading from the POS at the first venue, in a menu of its own (#1447). */
  readonly heading: string
  readonly venues: readonly [SeededVenue, SeededVenue]
}

/** Every id the organisation holds: what must never show up in another's rows. */
export function idsOf(org: SeededOrg): string[] {
  const ids = [org.tenantId, org.integration, org.asset, org.readyAsset, org.styleId]
  for (const venue of org.venues) {
    for (const value of Object.values(venue)) {
      if (/^(?:[a-z]{2}|attr)_/.test(value)) ids.push(value)
    }
  }
  return ids
}

const selectors = new Set<string>()
/**
 * The first three characters of a code, never the same twice: an organisation's live codes may not
 * share them, and two drawn at random are the same once in 32,768 times.
 */
function newSelector(): string {
  const selector = deviceCodeSelector(generateDeviceCode())
  if (selectors.has(selector)) return newSelector()
  selectors.add(selector)
  return selector
}

/** A random 64-character hash, as the hash columns want. */
function hex64(): string {
  return `${randomUUID()}${randomUUID()}`.replaceAll('-', '')
}

/** A person with a phone of their own, as setting one up leaves the rows, and a code for `staff`. */
async function seedOwnPhone(
  owner: pg.Pool,
  at: { tenantId: string; venueId: string; staff: string; marker: string },
): Promise<Pick<SeededVenue, 'phonePerson' | 'phoneAccount' | 'phone' | 'phoneCode'>> {
  const phonePerson = newId('sm')
  const phoneAccount = `phone-${randomUUID()}`
  const phone = newId('pn')
  const phoneCode = newId('pc')
  await owner.query(
    'insert into restro.auth_user (id, name, email, email_verified) values ($1, $2, $3, true)',
    [phoneAccount, 'A made-up person', `${randomUUID()}@${PHONE_ACCOUNT_EMAIL_DOMAIN}`],
  )
  await owner.query(
    `insert into restro.auth_member (id, organization_id, user_id, role)
     values ($1, $2, $3, 'member')`,
    [`mb-${phoneAccount}`, at.tenantId, phoneAccount],
  )
  await owner.query(
    `insert into restro.auth_passkey
       (id, user_id, credential_id, public_key, rp_id, device, copyable, copied)
     values ($1, $1, $1, 'key', 'localhost', 'iPhone', true, true)`,
    [phoneAccount],
  )
  await owner.query(
    `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [phonePerson, at.tenantId, `${at.marker} on a phone`, phoneAccount, ...SEED],
  )
  await owner.query(
    `insert into restro.person_phones
       (id, tenant_id, staff_member_id, passkey_id, given_by, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [phone, at.tenantId, phonePerson, phoneAccount, 'operator:attack-seed', ...SEED],
  )
  await owner.query(
    `insert into restro.person_phone_codes
       (id, tenant_id, staff_member_id, venue_id, given_by, selector, code_hash, expires_at,
        source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7, now() + interval '1 hour', $8, $9, $10)`,
    [
      phoneCode,
      at.tenantId,
      at.staff,
      at.venueId,
      'operator:attack-seed',
      newSelector(),
      hex64(),
      ...SEED,
    ],
  )
  return { phonePerson, phoneAccount, phone, phoneCode }
}

/**
 * Links an account to a person at the first venue, by the owner. The command only: no screen of the
 * web app links one any more (#1280), and organisations from before still have linked people.
 */
export async function linkAccount(
  app: Parameters<typeof prepareVenue>[0],
  org: SeededOrg,
  staffMemberId: string,
  userId: string,
): Promise<void> {
  const { result } = await applyService(
    app,
    { type: 'staff.link_account', staffMemberId: staffMemberId as `sm_${string}`, userId },
    {
      tenantId: org.tenantId,
      venueId: org.venues[0].id,
      origin: 'staff',
      actor: { kind: 'user', userId: org.ownerId, sessionId: `s-${org.ownerId}` },
      jobId: `req-${randomUUID()}`,
      signedInAt: new Date(),
    },
  )
  if (result.status !== 'accepted') throw new Error(`not linked: ${JSON.stringify(result)}`)
}

/** When a venue's night turns: its time zone and the hour its service day ends. */
export interface VenueClock {
  readonly timezone: string
  readonly serviceDayEndsAt: string
}

async function seedVenue(
  app: Parameters<typeof prepareVenue>[0],
  owner: pg.Pool,
  org: { tenantId: string; marker: string; ownerId: string },
  index: number,
  clock?: VenueClock,
): Promise<SeededVenue> {
  const { tenantId, marker } = org
  const name = `${marker} club ${index}`
  const venue = await prepareVenue(app, tenantId, {
    name,
    slug: `attack-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
    ...clock,
  })
  const menu = await prepareMenu(app, tenantId, venue.id)
  const menuId = menu.id
  asked.person = { userId: org.ownerId, tenantId, role: 'owner', sessionId: `s-${org.ownerId}` }

  const section = newId('nd')
  const sectionDone = await createSectionAction({
    venueId: venue.id,
    menuId,
    id: section,
    parentId: null,
    title: { bg_BG: `${marker} section` },
    sortKey: 'a0',
  })
  if (!sectionDone.ok) throw new Error(`section refused: ${JSON.stringify(sectionDone)}`)
  const item = newId('nd')
  const itemDone = await createItemAction({
    venueId: venue.id,
    menuId,
    id: item,
    sectionId: section,
    name: { bg_BG: `${marker} item` },
    price: '4.50',
    sortKey: 'a0',
  })
  if (!itemDone.ok) throw new Error(`item refused: ${JSON.stringify(itemDone)}`)
  const tag = newId('tg')
  const tagDone = await createTagAction({
    venueId: venue.id,
    id: tag,
    label: { bg_BG: `${marker} tag` },
    color: 'accent',
  })
  if (!tagDone.ok) throw new Error(`tag refused: ${JSON.stringify(tagDone)}`)
  asked.person = null
  const attribute = await findOrCreateAttribute(app, seedAuthority(tenantId), {
    venueId: venue.id,
    label: { bg_BG: `${marker} attribute` },
    guestsSee: false,
  })
  if (!attribute.ok) throw new Error(`attribute refused: ${JSON.stringify(attribute)}`)

  const area = await createArea(app, seedAuthority(tenantId), venue.id, `${marker} hall`)
  if (!area.ok) throw new Error('area refused')
  const tableOne = await createTable(app, seedAuthority(tenantId), {
    areaId: area.area.id,
    name: `${marker} table`,
    number: '1',
  })
  const tableTwo = await createTable(app, seedAuthority(tenantId), {
    areaId: area.area.id,
    name: `${marker} table 2`,
    number: '2',
  })
  if (!tableOne.ok || !tableTwo.ok) throw new Error('table refused')
  const table = tableOne.table.id
  const table2 = tableTwo.table.id
  const tableCode = `code${randomUUID().replaceAll('-', '')}`
  await owner.query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
    table,
    tableCode,
    await hashTableCode(tableCode),
  ])

  const night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
  const role = newId('rl')
  const staff = newId('sm')
  await owner.query(
    `insert into restro.staff_members (id, tenant_id, display_name, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6)`,
    [staff, tenantId, `${marker} waiter`, ...SEED],
  )
  const roles = roleRows(owner, tenantId, 'attack-seed')
  await roles.venueRole({
    id: role,
    venueId: venue.id,
    name: `${marker} role`.slice(0, 40),
    permissions: ['night.view', 'tables.open_close'],
  })
  await roles.holdAtVenue(staff, venue.id, role)
  const own = await seedOwnPhone(owner, { tenantId, venueId: venue.id, staff, marker })
  await roles.holdAtVenue(own.phonePerson, venue.id, role)
  const device = newId('dv')
  const deviceSession = `device-${randomUUID()}`
  await owner.query(
    `insert into restro.shared_devices
       (id, tenant_id, venue_id, name, session_id, role_id, role_holder, source, actor, job_id)
     select $1, $2, $3, $4, $5, r.id, r.holder, $7, $8, $9 from restro.roles r where r.id = $6`,
    [
      device,
      tenantId,
      venue.id,
      `${marker} tablet`.slice(0, 40),
      deviceSession,
      await roles.organizationRole('shared_tablet'),
      ...SEED,
    ],
  )
  // The venue's reservation settings, floor plan and one spot with seats (#325): what an attack on
  // Settings › Reservations must find unmoved. The plan and the spot are named after the
  // organisation's marker (#327), so A's floor showing up in B's plan answer shows in the string
  // rather than in an id nobody reads.
  const plan = newId('fp')
  const spot = newId('sp')
  await owner.query(
    `insert into restro.floor_plans (id, tenant_id, venue_id, name, is_current, source, actor, job_id)
     values ($1, $2, $3, $4, true, $5, $6, $7)`,
    [plan, tenantId, venue.id, `${marker} floor`.slice(0, 60), ...SEED],
  )
  await owner.query(
    `insert into restro.venue_spot_kinds
       (tenant_id, venue_id, key, label, symbol, default_seats, source, actor, job_id)
     values ($1, $2, 'table', $3, 'table', 4, $4, $5, $6)`,
    [tenantId, venue.id, `${marker} table`.slice(0, 40), ...SEED],
  )
  await owner.query(
    `insert into restro.spots (id, tenant_id, venue_id, plan_id, name, kind, x, y, width, height, seats, source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'table', 0, 0, 10, 10, 6, $6, $7, $8)`,
    [spot, tenantId, venue.id, plan, `${marker} 12`.slice(0, 40), ...SEED],
  )
  await owner.query(
    `insert into restro.reservation_settings (tenant_id, venue_id, turn_minutes, source, actor, job_id)
     values ($1, $2, 120, $3, $4, $5)`,
    [tenantId, venue.id, ...SEED],
  )
  const sitting = newId('st')
  await owner.query(
    `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
    [sitting, tenantId, venue.id, table, night, ...SEED],
  )
  const sentOrder = newId('so')
  await owner.query(
    `insert into restro.sent_orders
       (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state, lines,
        total_minor, action_id, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, 'waiting', $8::jsonb, 500, $9, 'guest', 'guest', 'attack-seed')`,
    [
      sentOrder,
      tenantId,
      venue.id,
      table,
      sitting,
      night,
      `REF${index}`,
      JSON.stringify([{ name: `${marker} line`, n: 1 }]),
      randomUUID(),
    ],
  )
  const payment = newId('py')
  await owner.query(
    `insert into restro.payments
       (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
        currency, provider_kind, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, 'on_bill', 'entered', $7, 'EUR', 'sim', 'guest', 'guest', 'attack-seed')`,
    [payment, tenantId, venue.id, table, sitting, night, hex64()],
  )
  const paidPayment = newId('py')
  await owner.query(
    `insert into restro.payments
       (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
        amount_minor, tip_minor, captured_minor, currency, provider_kind, provider_payment_ref,
        receipt_number, fiscal_memory_number, settled_at, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, 'on_bill', 'captured', $7, 1200, 0, 1200, 'EUR', 'sim-pay', $8,
             'R-000001', 'FM-1', now(), 'restro', 'system', 'attack-seed')`,
    [paidPayment, tenantId, venue.id, table, sitting, night, hex64(), `simpay_${paidPayment}`],
  )
  await owner.query(
    `insert into restro.payment_lines
       (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
        display_name, closed_minor, closed_quantity, open, source, actor, job_id)
     values ($1, $2, $3, (select p.table_id from restro.payments p where p.id = $3), 1, 1, 1200, $4, 1200, 1, false, 'restro', 'system', 'attack-seed')`,
    [tenantId, venue.id, paidPayment, `${marker} drink`.slice(0, 60)],
  )
  const refund = newId('rf')
  await owner.query(
    `insert into restro.payment_refunds
       (id, tenant_id, venue_id, payment_id, amount_minor, service_date, source, actor, job_id)
     values ($1, $2, $3, $4, 100, $5, $6, $7, $8)`,
    [refund, tenantId, venue.id, payment, night, ...SEED],
  )
  const alert = newId('al')
  await owner.query(
    `insert into restro.alerts (id, tenant_id, venue_id, service_date, kind, subject_id, source, actor, job_id)
     values ($1, $2, $3, $4, 'till_down', $5, $6, $7, $8)`,
    [alert, tenantId, venue.id, night, table, ...SEED],
  )
  const waiterCall = newId('wc')
  await owner.query(
    `insert into restro.waiter_calls (id, tenant_id, venue_id, table_id, sitting_id, service_date, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, 'guest', 'guest', 'attack-seed')`,
    [waiterCall, tenantId, venue.id, table, sitting, night],
  )
  const pause = newId('pa')
  await owner.query(
    `insert into restro.pauses (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started, source, actor, job_id)
     values ($1, $2, $3, $4, 'table', $5, 'staff', true, $6, $7, $8)`,
    [pause, tenantId, venue.id, night, table, ...SEED],
  )
  // What the night's list reads (#326): one booking named after the organisation's marker, so a
  // leak of A's book into B's answer shows. The venue's turn time is seeded above (#325).
  const reservation = newId('rv')
  await owner.query(
    `insert into restro.reservations
       (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
        source, actor, job_id)
     values ($1, $2, $3, $4, now(), 'booking', 'reserved', 2, $5, $6, $7, $8)`,
    [reservation, tenantId, venue.id, night, `${marker} party`.slice(0, 80), ...SEED],
  )
  // The booking's guest (#333): a regular named after the marker, linked to the booking, with a
  // private note kept by the venue's staff member — what the guest reads, edits and the erasure
  // name, and what must never come back to another organisation.
  const guest = newId('gu')
  const digits = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')
  await owner.query(
    `insert into restro.guests
       (id, tenant_id, venue_id, phone_key, name, phone, email, note, is_regular, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10, $11)`,
    [
      guest,
      tenantId,
      venue.id,
      `359888${digits}`,
      `${marker} guest`.slice(0, 80),
      `+359888${digits}`,
      `${marker.toLowerCase()}@example.test`,
      `${marker} note`,
      ...SEED,
    ],
  )
  await owner.query('update restro.reservations set guest_id = $1 where id = $2', [
    guest,
    reservation,
  ])
  // The booking's captured prepayment whose receipt the till owes (#585): what the receipt number's
  // action names, so only the venue check stands between another tenant and its to-do.
  const prepayment = newId('py')
  await owner.query(
    `insert into restro.payments
       (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
        amount_minor, captured_minor, currency, provider_kind, settled_at, receipt_to_bring_at,
        source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'prepayment', 'captured', $6, 2000, 2000, 'EUR', 'sim', now(),
             now(), $7, $8, $9)`,
    [prepayment, tenantId, venue.id, reservation, night, hex64(), ...SEED],
  )
  await owner.query(
    `insert into restro.guest_private_notes
       (tenant_id, venue_id, guest_id, staff_member_id, note, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [tenantId, venue.id, guest, staff, `${marker} private`, ...SEED],
  )
  // One spot kept out of use, and the block that holds it (#327): what an attack on Unblock names,
  // and what the positive control lifts. It sits on a spot of its own, so blocking `spot` is still
  // a write nothing refuses.
  const blockedSpot = newId('sp')
  await owner.query(
    `insert into restro.spots (id, tenant_id, venue_id, plan_id, name, kind, x, y, width, height, seats, source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'table', 20, 0, 10, 10, 2, $6, $7, $8)`,
    [blockedSpot, tenantId, venue.id, plan, `${marker} 13`.slice(0, 40), ...SEED],
  )
  const block = newId('rv')
  await owner.query(
    `insert into restro.reservations
       (id, tenant_id, venue_id, service_date, starts_at, kind, status, reason,
        source, actor, job_id)
     values ($1, $2, $3, $4, now(), 'block', 'reserved', 'repair', $5, $6, $7)`,
    [block, tenantId, venue.id, night, ...SEED],
  )
  await owner.query(
    `insert into restro.reservation_spots
       (tenant_id, reservation_id, spot_id, held_from, source, actor, job_id)
     values ($1, $2, $3, now(), $4, $5, $6)`,
    [tenantId, block, blockedSpot, ...SEED],
  )
  const bar = newId('br')
  await owner.query(
    `insert into restro.bars (id, tenant_id, venue_id, name, source_key) values ($1, $2, $3, $4, $5)`,
    [bar, tenantId, venue.id, `${marker} bar`, bar],
  )
  const heldSnapshot = newId('sn')
  const publishedSnapshot = newId('sn')
  await owner.query(
    `insert into restro.snapshots
       (id, tenant_id, menu_id, venue_id, version, hash, status, reason, actor, body, held_reason, published_at)
     values ($1, $2, $4, $3, 1, $6, 'held', 'auto_sync', 'system', '{}'::jsonb, '{"why":"attack seed"}'::jsonb, null),
            ($5, $2, $4, $3, 2, $7, 'published', 'manual', 'system', '{}'::jsonb, null, now())`,
    [heldSnapshot, tenantId, venue.id, menuId, publishedSnapshot, hex64(), hex64()],
  )
  const fill = await startEnrichmentRun(
    app,
    tenantId,
    { venueId: venue.id, menuId, itemIds: [item], actor: 'system' },
    seedAuthority(tenantId, 'fill', { venueId: venue.id }),
  )
  if (!fill.ok) throw new Error(`upload refused: ${fill.reason}`)
  return {
    id: venue.id,
    name,
    night,
    menu: menuId,
    section,
    item,
    tag,
    attribute: attribute.attribute.key,
    area: area.area.id,
    table,
    table2,
    tableCode,
    role,
    staff,
    device,
    ...own,
    plan,
    spot,
    blockedSpot,
    block,
    deviceSession,
    sitting,
    sentOrder,
    reservation,
    guest,
    payment,
    prepayment,
    paidPayment,
    refund,
    alert,
    waiterCall,
    pause,
    bar,
    heldSnapshot,
    publishedSnapshot,
    fillRun: fill.runId,
  }
}

/**
 * Opens both venues' hours. A new venue has none, so it is closed and Tonight asks before it opens
 * a table (#1338): a test about anything else than that question calls this. The hours hold any
 * moment, unless the caller gives its own.
 */
export async function openTheVenues(
  owner: pg.Pool,
  org: SeededOrg,
  hours?: { readonly serviceDayEndsAt: string; readonly serviceHours: ServiceHours },
): Promise<void> {
  for (const venue of org.venues) {
    const { rows } = await owner.query<{ timezone: string }>(
      'select timezone from restro.venues where id = $1',
      [venue.id],
    )
    const open = hours ?? openHoursAround(new Date(), rows[0]?.timezone as string)
    await owner.query(
      `update restro.venues
          set service_day_ends_at = $2, settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{ordering}', $3::jsonb)
        where id = $1`,
      [
        venue.id,
        open.serviceDayEndsAt,
        JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: open.serviceHours }),
      ],
    )
  }
}

/**
 * One organisation with its people and two venues. `marker` is in every name it holds. `clock` is
 * for a world that needs another clock than a new venue's: the rows are dated by it, so it is
 * given here and never changed afterwards.
 */
export async function seedOrg(
  app: Parameters<typeof prepareVenue>[0],
  owner: pg.Pool,
  marker: string,
  clock?: VenueClock,
): Promise<SeededOrg> {
  const tenantId = newId('tn')
  await prepareTenant(app, { tenantId, name: `${marker} organisation` })
  await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
    tenantId,
    `${marker} organisation`,
    tenantId.toLowerCase().replaceAll('_', '-'),
  ])
  const people: Record<string, string> = {}
  const roles = roleRows(owner, tenantId, 'attack-seed')
  for (const role of ['owner', 'admin', 'member'] as const) {
    const userId = `atk-${newId('us').slice(3)}`
    people[role] = userId
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      `${marker} ${role}`,
      `${userId}@example.test`,
    ])
    await owner.query(
      `insert into restro.auth_member (id, organization_id, user_id, role)
       values ($1, $2, $3, 'member')`,
      [`mb-${userId}`, tenantId, userId],
    )
    if (role !== 'member') await roles.holdEverywhere(userId, role, `${marker} ${role}`)
  }
  const ownerId = people.owner as string
  const adminId = people.admin as string
  const memberId = people.member as string
  const context = { tenantId, marker, ownerId }
  const one = await seedVenue(app, owner, context, 1, clock)
  const two = await seedVenue(app, owner, context, 2, clock)
  const heading = `${marker} heading`
  const posMenu = await prepareMenu(app, tenantId, one.id)
  await preparePosHeading(app, tenantId, { menuId: posMenu.id, words: heading })
  const integration = await createIntegration(app, seedAuthority(tenantId), {
    kind: 'sim',
    host: `${tenantId.slice(3, 15).toLowerCase()}.attack.test`,
  })
  const asset = newId('as')
  await owner.query(`insert into restro.assets (id, tenant_id, origin) values ($1, $2, 'upload')`, [
    asset,
    tenantId,
  ])
  const readyAsset = newId('as')
  await owner.query(
    `insert into restro.assets
       (id, tenant_id, origin, status, checksum, storage_key, content_type, variants)
     values ($1, $2, 'upload', 'stored', $3, $4, 'image/png', '{"thumb":320,"card":640,"full":800}')`,
    [readyAsset, tenantId, hex64(), `attack/${readyAsset}`],
  )
  const styleId = newId('ds')
  await owner.query(
    `insert into restro.design_styles
       (id, tenant_id, name, style, style_values, layer, source, actor, job_id, change_set_id)
     values ($1, $2, $3, 'basic', $4::jsonb, 'manual', 'manual', $5, $6, $7)`,
    [
      styleId,
      tenantId,
      `${marker} style`,
      JSON.stringify(styleValuesOf(BASIC_DESIGN_VALUES)),
      `user:${ownerId}`,
      newId('jb'),
      newId('cs'),
    ],
  )
  const pushEndpoint = `https://fcm.googleapis.com/fcm/send/${tenantId}-${'x'.repeat(30)}`
  await owner.query(
    `insert into restro.push_subscriptions
       (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      tenantId,
      ownerId,
      endpointHashOf(pushEndpoint),
      pushEndpoint,
      `B${'p'.repeat(86)}`,
      'a'.repeat(22),
      ...SEED,
    ],
  )
  return {
    tenantId,
    marker,
    ownerId,
    adminId,
    memberId,
    integration: integration.id,
    asset,
    readyAsset,
    styleId,
    pushEndpoint,
    heading,
    venues: [one, two],
  }
}

/** The tenant-bound tables, found once per call. */
async function tenantTables(owner: pg.Pool): Promise<string[]> {
  const { rows } = await owner.query<{ table_name: string }>(
    `select c.table_name from information_schema.columns c
       join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'restro' and c.column_name = 'tenant_id' and t.table_type = 'BASE TABLE'
      order by 1`,
  )
  return rows.map((row) => row.table_name)
}

/** Ends the organisation's open payments as released: no card was charged. */
export async function endOpenPayments(pool: pg.Pool, tenantId: string): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId])
    await client.query(
      `update restro.payments set state = 'released', settled_at = now()
        where tenant_id = $1 and settled_at is null`,
      [tenantId],
    )
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}

/** Per table, a hash of the organisation's rows (with its members and its name). */
export async function fingerprint(owner: pg.Pool, tenantId: string): Promise<Map<string, string>> {
  const { rows } = await owner.query<{ table_name: string; hash: string }>(
    (await tenantTables(owner))
      .map(
        (table) =>
          `select '${table}' as table_name, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as hash
             from restro."${table}" t where tenant_id = $1`,
      )
      .concat(
        [
          ['auth_member', 'organization_id'],
          ['auth_organization', 'id'],
          ['auth_invitation', 'organization_id'],
          ['tenants', 'id'],
        ].map(
          ([table, column]) =>
            `select '${table}' as table_name, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as hash
               from restro."${table}" t where "${column}" = $1`,
        ),
      )
      .join(' union all '),
    [tenantId],
  )
  return new Map(rows.map((row) => [row.table_name, row.hash]))
}

/** The tables whose hash moved between two fingerprints. */
export function changedTables(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after.entries()]
    .filter(([table, hash]) => before.get(table) !== hash)
    .map(([table]) => table)
}

/** The tables where `tenantId`'s rows mention any of `ids`: a mix of two organisations. */
export async function rowsMentioning(
  owner: pg.Pool,
  tenantId: string,
  ids: readonly string[],
): Promise<string[]> {
  const pattern = ids.join('|')
  const found: string[] = []
  for (const table of await tenantTables(owner)) {
    const { rows } = await owner.query<{ n: string }>(
      `select count(*) as n from restro."${table}" t where tenant_id = $1 and t::text ~ $2`,
      [tenantId, pattern],
    )
    if (Number(rows[0]?.n) > 0) found.push(table)
  }
  return found
}

/** What removing an organisation needs to know of it. */
type RemovableOrg = Pick<SeededOrg, 'tenantId' | 'ownerId' | 'adminId' | 'memberId'> & {
  readonly venues: readonly Pick<SeededVenue, 'phoneAccount'>[]
}

/** Removes the organisations and everything they hold (owner pool, foreign keys off). */
export async function removeOrgs(owner: pg.Pool, orgs: readonly RemovableOrg[]): Promise<void> {
  const client = await owner.connect()
  try {
    await client.query("set session_replication_role = 'replica'")
    const tables = await tenantTables(owner)
    for (const org of orgs) {
      for (const table of tables) {
        await client.query(`delete from restro."${table}" where tenant_id = $1`, [org.tenantId])
      }
      await client.query('delete from restro.auth_member where organization_id = $1', [
        org.tenantId,
      ])
      await client.query('delete from restro.auth_organization where id = $1', [org.tenantId])
      const phones = org.venues.map((venue) => venue.phoneAccount)
      await client.query('delete from restro.auth_passkey where user_id = any($1)', [phones])
      await client.query('delete from restro.auth_user where id = any($1)', [
        [org.ownerId, org.adminId, org.memberId, ...phones],
      ])
      await client.query('delete from restro.tenants where id = $1', [org.tenantId])
    }
  } finally {
    await client.query("set session_replication_role = 'origin'")
    client.release()
  }
}

/** Every id a venue holds. */
export function idsOfVenue(venue: SeededVenue): string[] {
  return Object.values(venue).filter((value) => /^(?:[a-z]{2}|attr)_/.test(value))
}

/** Every row of `tenantId` whose `actor` is `actor`, as `table: row`. */
export async function rowsActedBy(
  owner: pg.Pool,
  tenantId: string,
  actor: string,
): Promise<Set<string>> {
  const { rows } = await owner.query<{ line: string }>(
    (await tenantTables(owner))
      .map(
        (table) =>
          `select '${table}: ' || t::text as line
             from restro."${table}" t where tenant_id = $1 and to_jsonb(t)->>'actor' = $2`,
      )
      .join(' union all '),
    [tenantId, actor],
  )
  return new Set(rows.map((row) => row.line))
}

/** Per table, a hash of the organisation's rows that mention one of `ids`. */
export async function fingerprintMentioning(
  owner: pg.Pool,
  tenantId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const pattern = ids.join('|')
  const { rows } = await owner.query<{ table_name: string; hash: string }>(
    (await tenantTables(owner))
      .map(
        (table) =>
          `select '${table}' as table_name, md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as hash
             from restro."${table}" t where tenant_id = $1 and t::text ~ $2`,
      )
      .join(' union all '),
    [tenantId, pattern],
  )
  return new Map(rows.map((row) => [row.table_name, row.hash]))
}
