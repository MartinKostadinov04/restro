// Fixtures for the booking page's end-to-end tests (#577, #580). Run by the tests themselves
// (`seed <sim host> <on|off> [night|area|spot]`):
//
//   seed   an organisation "Booking Club" of its own with Demo Bar (scripts/lib/seed-demo-bar-table.ts:
//          the menu published in the Editorial Style, which draws the booking page), open every
//          night 22:00–05:00, its reservation rules with online booking on or off, one closed
//          date three nights from today and the club's own website (`e2eVenueWebsite`, #609); then
//          the venue's booking file, written as the worker's `publish-booking` job writes it.
//          The Style is Editorial, or the one E2E_SEED_STYLE names.
//          With `area` or `spot` (#580) it also draws the plan "Ground floor": "Table 1" on Demo
//          Bar's Table 1 (in the Area "Main hall"), and the bar stools "Bar 1" and "Bar 2" and the
//          long thin "Bar counter" with no Table (scripts/e2e/booking-plan.ts). Guests then choose an Area, or pick their own spot with bookings that confirm
//          themselves. Every run starts with every spot free: the spots earlier runs held are let go.
//
//   booked <night>      prints the venue's online bookings on that night, Requested or Reserved, with
//                       the Area each asked for and the spots it holds (`seed_booking_e2e_booked`).
//
//   requested <night>   prints how many Requested reservations the venue has on that night, with
//                       their party sizes and spots (`seed_booking_e2e_requested`): what the request
//                       left behind, read as the database owner.
//
//   booked <night> <name>   prints the id and status of the newest booking that night for the guest
//                       of that name (`seed_booking_e2e_booked`), for the guest link's test (#579),
//                       and the path of the guest's own link as the worker writes it into his
//                       emails (with GUEST_LINK_KEY set: the test servers' key; null when the
//                       stored hash is not that key's).
//
//   owner <email>       makes that account (the admin password of .env.local) the owner of Booking
//                       Club, so the guest link's test can read the club's list (#579).
//
//   prepay <provider kind> <account>   connects Booking Club's venue to that test account of the
//                       provider (the spec names both: this script names no provider), gives the
//                       club an admin for the hostess's Confirm, and asks every booking for a
//                       prepayment of 20.00 with the club's own wording (#582); then writes the
//                       booking file again with the platform's prepayment gate open. It prints the
//                       club's and the venue's ids (`seed_booking_e2e_prepay`). The `seed` step after
//                       it turns the prepayment off again (it writes the online settings whole).
//
//   prepayment <minor>   after `prepay`: the club asks for that amount from now on, and the booking
//                       file is not written again, so a page already open still shows the old one
//                       (#1480). It prints `seed_booking_e2e_prepayment`.
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on this
// machine. It prints one JSON line (`seed_booking_e2e_done`) with the page's path, a night that can
// be booked (two from today) and the closed one.
import { createPublishStore, publishStoreConfig } from '@restro/assets'
import { addDaysToDay, guestBookingPath, serviceDate, type TenantId, WEEKDAYS } from '@restro/core'
import { integrations, venues, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import pg from 'pg'

import { guestLinkOf } from '../../worker/src/guest-email/link'
import { writeBookingFile } from '../../worker/src/publish/booking'
import { e2eVenueWebsite } from '../e2e/support'
import { createAuth } from '../src/server/auth'
import { getPool } from '../src/server/db'
import { runWorkerCommand } from '../src/server/seed/service'
import { runSettingsCommand } from '../src/server/settings/command'
import { drawBookingPlan } from './e2e/booking-plan'
import { seedBookingSettings } from './e2e/booking-settings'
import { DEMO_BAR_VENUE } from './lib/demo-bar'
import { readAdminCredentials } from './lib/guard'
import { seedDemoBarTable, seedStyleFromEnv } from './lib/seed-demo-bar-table'
import { memberAs } from './lib/seed-member'

const TENANT_ID = `tn_${'E2eBookingClub'.padEnd(22, '0')}` as TenantId
const ORGANIZATION_SLUG = 'booking-club'
const NIGHTLY = { opens: '22:00', lastOrders: '04:30', closes: '05:00' }

/** What guests may choose on the page. */
type GuestMay = 'night' | 'area' | 'spot'

async function seed(simHost: string, on: boolean, guestMay: GuestMay): Promise<void> {
  await seedDemoBarTable({
    tenantId: TENANT_ID,
    organizationName: 'Booking Club',
    organizationSlug: ORGANIZATION_SLUG,
    simHost,
    style: seedStyleFromEnv('editorial'),
    ordering: {
      locationCheck: false,
      serviceHours: Object.fromEntries(WEEKDAYS.map((day) => [day, NIGHTLY])),
    },
    features: {
      filters: true,
      call_waiter: { enabled: false, kinds: [] },
      bill: false,
      ordering: false,
      pay: false,
    },
  })
  const pool = getPool()
  const [venue] = await withTenant(pool, TENANT_ID, (tx) =>
    tx.select().from(venues).where(eq(venues.slug, DEMO_BAR_VENUE.slug)),
  )
  if (venue === undefined) throw new Error('Demo Bar went missing')
  const today = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
  const open = addDaysToDay(today, 2)
  const closed = addDaysToDay(today, 3)

  const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 })
  try {
    if (guestMay !== 'night') await drawBookingPlan(owner, TENANT_ID, venue.id)
    await seedBookingSettings(
      owner,
      { tenantId: TENANT_ID, venueId: venue.id },
      {
        bookingPage: on,
        closedDates: [closed],
        guestMay,
        autoConfirm: guestMay === 'spot',
        // Every run names the same site (#609), so every booking spec publishes the same file.
        websites: [e2eVenueWebsite()],
      },
    )
  } finally {
    await owner.end()
  }

  const store = await createPublishStore(publishStoreConfig(process.env))
  const written = await writeBookingFile(
    { pool, store, now: () => new Date() },
    { tenantId: TENANT_ID, venueId: venue.id },
  )
  if (written.status !== 'done')
    throw new Error(`the booking file was not written: ${written.status}`)
  const path = guestBookingPath({ organization: ORGANIZATION_SLUG, venue: DEMO_BAR_VENUE.slug })
  console.log(JSON.stringify({ level: 'info', event: 'seed_booking_e2e_done', path, open, closed }))
}

async function requested(night: string): Promise<void> {
  const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 })
  try {
    const { rows } = await owner.query<{ party_size: number; spots: number }>(
      `select r.party_size,
              (select count(*) from restro.reservation_spots s where s.reservation_id = r.id)::int as spots
         from restro.reservations r
         join restro.venues v on v.id = r.venue_id
        where r.tenant_id = $1 and v.slug = $2 and r.service_date = $3 and r.status = 'requested'`,
      [TENANT_ID, DEMO_BAR_VENUE.slug, night],
    )
    console.log(JSON.stringify({ level: 'info', event: 'seed_booking_e2e_requested', rows }))
  } finally {
    await owner.end()
  }
}

/** The online bookings of a night, Requested or Reserved, with the Area asked for and the spots (#580). */
async function asked(night: string): Promise<void> {
  const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 })
  try {
    const { rows } = await owner.query<{ status: string; area: string | null; spots: string[] }>(
      `select r.status,
              a.name as area,
              coalesce((select array_agg(s.name order by s.name)
                          from restro.reservation_spots rs
                          join restro.spots s on s.tenant_id = rs.tenant_id and s.id = rs.spot_id
                         where rs.reservation_id = r.id), '{}') as spots
         from restro.reservations r
         join restro.venues v on v.id = r.venue_id
         left join restro.areas a on a.tenant_id = r.tenant_id and a.id = r.requested_area_id
        where r.tenant_id = $1 and v.slug = $2 and r.service_date = $3
          and r.status in ('requested', 'reserved')`,
      [TENANT_ID, DEMO_BAR_VENUE.slug, night],
    )
    console.log(JSON.stringify({ level: 'info', event: 'seed_booking_e2e_asked', rows }))
  } finally {
    await owner.end()
  }
}

async function booked(night: string, name: string): Promise<void> {
  const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 })
  try {
    const { rows } = await owner.query<{
      id: string
      status: string
      venue_id: string
      guest_token_hash: string | null
    }>(
      `select r.id, r.status, r.venue_id, r.guest_token_hash
         from restro.reservations r
         join restro.venues v on v.id = r.venue_id
         join restro.guests g on g.id = r.guest_id
        where r.tenant_id = $1 and v.slug = $2 and r.service_date = $3 and g.name = $4
        order by r.created_at desc
        limit 1`,
      [TENANT_ID, DEMO_BAR_VENUE.slug, night, name],
    )
    const found = rows[0]
    if (found === undefined) throw new Error(`no booking that night for ${name}`)
    // The link's path as the worker writes it into the guest's emails: worked out again from the id
    // with the test servers' key, and only when it matches the hash the request stored.
    const key = process.env.GUEST_LINK_KEY
    const link =
      key === undefined
        ? undefined
        : guestLinkOf(
            found.id,
            {
              linkParts: {
                tokenHash: found.guest_token_hash,
                organization: ORGANIZATION_SLUG,
                venue: DEMO_BAR_VENUE.slug,
              },
            },
            { key, baseUrl: '' },
          )
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'seed_booking_e2e_booked',
        id: found.id,
        status: found.status,
        venue_id: found.venue_id,
        link: link ?? null,
      }),
    )
  } finally {
    await owner.end()
  }
}

/** The prepayment's wording on the page, in English: the spec reads it back. */
const PREPAY_WORDING = 'The prepayment is part of your bill on the night.'
const REFUND_WORDING = 'If the club declines, nothing is taken.'

/** The prepayment's amount, and a smallest amount below it (the screen reads the provider's). */
const PREPAY_MINOR = 2000
const PROVIDER_MINIMUM_MINOR = 50

/**
 * The venue's connected test account and its prepayment settings, written as the app writes them:
 * the owner's commands and the worker's two readings of the account (as the demo seed does).
 */
async function connectAndAskPrepayment(
  venueId: string,
  providerKind: string,
  accountRef: string,
): Promise<void> {
  const pool = getPool()
  const [instance] = await withTenant(pool, TENANT_ID, (tx) =>
    tx
      .select({ id: integrations.id })
      .from(integrations)
      .where(and(eq(integrations.kind, 'sim'), isNull(integrations.removedAt))),
  )
  if (instance === undefined) throw new Error('Demo Bar has no simulated till: run `seed` first')
  const scope = await prepayAdmin(venueId)
  const by = { integrationId: instance.id }
  const connected = await runSettingsCommand(scope, {
    type: 'payment_account.connect',
    providerKind,
  })
  // A second run against the same database finds the account already connected.
  if (!connected.ok && connected.error !== 'already_connected') accepted('connecting', connected)
  accepted(
    'the account',
    await runWorkerCommand(
      scope,
      { type: 'payment_account.started', accountRef, guestHost: null },
      by,
    ),
  )
  accepted(
    'the account’s reading',
    await runWorkerCommand(
      scope,
      {
        type: 'payment_account.observed',
        accountRef,
        canTakePayments: true,
        missing: [],
        afterReturn: true,
        guestHost: null,
        displayName: 'Booking Club',
      },
      by,
    ),
  )
  await askPrepayment(scope, PREPAY_MINOR)
}

function accepted(step: string, result: { ok: boolean; error?: string }): void {
  if (!result.ok) throw new Error(`${step} was refused: ${result.error}`)
}

/**
 * The admin who sets it up, and whose Confirm the spec's worker harness sends. Not an owner: an
 * organisation has one, and the booking link's spec makes it (`owner <email>`).
 */
async function prepayAdmin(venueId: string): Promise<Parameters<typeof runSettingsCommand>[0]> {
  const context = await createAuth({ scripts: true }).$context
  const email = 'booking-prepay-admin@example.test'
  const userId =
    (await context.internalAdapter.findUserByEmail(email))?.user.id ??
    (
      await context.internalAdapter.createUser(
        { email, name: 'Booking Admin', emailVerified: true },
        { method: 'admin' },
      )
    ).id
  await memberAs(TENANT_ID, userId, 'admin')
  return {
    pool: getPool(),
    tenantId: TENANT_ID,
    venueId,
    userId,
    sessionId: 'seed-booking-prepay',
    signedInAt: new Date(),
    operator: false,
  }
}

async function askPrepayment(
  scope: Parameters<typeof runSettingsCommand>[0],
  prepaymentMinor: number,
): Promise<void> {
  accepted(
    'the prepayment',
    await runSettingsCommand(scope, {
      type: 'reservation_online_prepayment.set',
      prepayment: true,
      prepaymentMinor,
      prepaymentWording: { language: 'en', text: PREPAY_WORDING },
      refundWording: { language: 'en', text: REFUND_WORDING },
      providerMinimumMinor: PROVIDER_MINIMUM_MINOR,
    }),
  )
}

/** Another amount from now on; the booking file is left as the open pages read it (#1480). */
async function changePrepayment(minor: number): Promise<void> {
  const [venue] = await withTenant(getPool(), TENANT_ID, (tx) =>
    tx.select({ id: venues.id }).from(venues).where(eq(venues.slug, DEMO_BAR_VENUE.slug)),
  )
  if (venue === undefined) throw new Error('Demo Bar went missing: run `seed` first')
  await askPrepayment(await prepayAdmin(venue.id), minor)
  console.log(JSON.stringify({ level: 'info', event: 'seed_booking_e2e_prepayment', minor }))
}

/** That account as an owner of Booking Club. */
async function ownerMembership(userId: string): Promise<void> {
  await memberAs(TENANT_ID, userId, 'owner')
}

/** Booking Club asks for a prepayment through that provider's test account (#582). */
async function prepay(providerKind: string, accountRef: string): Promise<void> {
  if (!/^[0-9A-Za-z_-]{3,64}$/.test(accountRef)) {
    throw new Error('the account is not an account reference')
  }
  const pool = getPool()
  const [venue] = await withTenant(pool, TENANT_ID, (tx) =>
    tx.select().from(venues).where(eq(venues.slug, DEMO_BAR_VENUE.slug)),
  )
  if (venue === undefined) throw new Error('Demo Bar went missing: run `seed` first')
  await connectAndAskPrepayment(venue.id, providerKind, accountRef)
  const store = await createPublishStore(publishStoreConfig(process.env))
  const written = await writeBookingFile(
    { pool, store, now: () => new Date(), prepaymentsAllowed: true },
    { tenantId: TENANT_ID, venueId: venue.id },
  )
  if (written.status !== 'done')
    throw new Error(`the booking file was not written: ${written.status}`)
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'seed_booking_e2e_prepay',
      tenant_id: TENANT_ID,
      venue_id: venue.id,
      wording: PREPAY_WORDING,
      refund_wording: REFUND_WORDING,
    }),
  )
}

/** The account as Booking Club's owner, made or given back its password (as seed-tonight-e2e does). */
async function makeOwner(email: string): Promise<void> {
  const { password } = readAdminCredentials(process.env)
  const auth = createAuth({ scripts: true })
  const context = await auth.$context
  const hash = await context.password.hash(password)
  const existing = await context.internalAdapter.findUserByEmail(email)
  let userId: string
  if (existing) {
    await context.internalAdapter.updatePassword(existing.user.id, hash)
    userId = existing.user.id
  } else {
    const user = await context.internalAdapter.createUser(
      { email, name: 'Booking Owner', emailVerified: true },
      { method: 'admin' },
    )
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: 'credential',
      accountId: user.id,
      password: hash,
    })
    userId = user.id
  }
  await ownerMembership(userId)
  console.log(JSON.stringify({ level: 'info', event: 'seed_booking_e2e_owner' }))
}

const [step, first, second, third] = process.argv.slice(2)
const guestMay: GuestMay | null =
  third === undefined
    ? 'night'
    : third === 'night' || third === 'area' || third === 'spot'
      ? third
      : null
const run =
  step === 'seed' &&
  first !== undefined &&
  (second === 'on' || second === 'off') &&
  guestMay !== null
    ? seed(first, second === 'on', guestMay)
    : step === 'requested' && first !== undefined
      ? requested(first)
      : step === 'asked' && first !== undefined
        ? asked(first)
        : step === 'booked' && first !== undefined && second !== undefined
          ? booked(first, second)
          : step === 'owner' && first !== undefined
            ? makeOwner(first)
            : step === 'prepay' && first !== undefined && second !== undefined
              ? prepay(first, second)
              : step === 'prepayment' && first !== undefined && /^\d+$/.test(first)
                ? changePrepayment(Number(first))
                : Promise.reject(
                    new Error(
                      'seed <sim host> <on|off> [night|area|spot] | requested <night> | asked <night> | booked <night> <name> | owner <email> | prepay <provider kind> <account> | prepayment <minor>',
                    ),
                  )
run
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-booking-e2e failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
