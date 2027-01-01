// The song tables for the guest's flow end-to-end test (#524), as the service paths leave them. Raw
// SQL on the song tables, so it lives under `e2e/` like the other fixtures do (the write-target
// guard skips such folders; a fixture is not app code). Run by the test itself, as the database
// owner, after `seed-songs-guest-e2e.ts seed`:
//
//   night   the venue takes requests: the door open, one price (5.00 EUR), names shown, and no
//           greetings at all — its own switch for them is off, so a greeting order (D203) is not
//           offered here; a connected payment account of the simulated provider (the
//           e2e worker's engine knows it: `WORKER_PAYMENTS_SIM_ACCOUNT`), and three songs already
//           in our own table, so the search needs no key and calls no service. **Another guest's
//           song is already with the DJ, in a set of one**, because the awaiting-play set fills
//           itself (D164): with room in it the next song asked for goes straight to the DJ, and
//           only a full set leaves a guest waiting with a place of their own to see.
//   closed  the same with the door closed.
//   free-door  the priced night with the second door open (D162): the same venue as `night`, with
//           the free-requests switch on, and its set full in the same way (one song of another
//           guest's with the DJ, a set of one): a request asked for next waits, as it does where a
//           paid request is live for a guest to be refused a free ask on (a set with room would send
//           it straight to the DJ, where a free ask is backed, D200).
//   pay-live <title>  **additive, clears nothing**: plants one live paid request, `waiting`, for the
//           seeded song with that title (a priced night must already be written, by `night` or
//           `free-door`), as another guest's phone would have left it: the request, and the
//           `song_supports` row its asker has, and the `held` payment that row must name (a paid
//           `song_supports` row cannot have none: its check refuses it). It stands in for the moment
//           a request goes live after a guest's screen was read. Exits non-zero, with a message, when
//           no seeded song has that title. `read` leaves the planted payment out too, like every
//           row this fixture writes.
//   free    the venue of D196: the door open and **no price at all**, so every request it takes is
//           free. No payment account either, because nothing here can take money: a free venue
//           needs neither, and the guest's screen must ask for neither.
//   free-greetings  the free venue with the three switches that give greetings away turned on:
//           the standing-kind switch (a greeting on its own is a kind this venue takes at all), and
//           the free tied and free standalone switches. The schema default for each is off, and the
//           `free` state leaves them so: its tied kind is on with its free door shut (#994).
//   refuse-greetings  what the DJ's "won't read" leaves on every greeting this story's guests
//           ordered and nobody has answered: the row is `not_played` and settled, marked by the
//           system (the fixture stands in for the DJ's tap; money, if any, is not touched here, so
//           it is used with the free-greetings venue, where a greeting holds none).
//   play-songs  the same for the songs: every song a story's guests asked for is marked played and
//           leaves the DJ's set, as it does when it plays between the guest's pick and their order.
//   price <minor>  **additive, clears nothing**: the club's price for a song becomes this one, while
//           a page already open still shows the old one (#1480). A priced night must be written.
//   read    prints one JSON line: this night's requests (status, whether it carries a table, its
//           greeting), their payments' states, and the song_requests table's column names (so a test
//           can assert that none of them is a table), then the `song_supports` rows' payments.
//           The rows the story itself wrote, never the ones this fixture planted: a test reads back
//           what the app did.
//
// Every writing mode that starts the night again also removes the venue's published queue file, so
// the room's list starts as empty as the tables do: a run's retry reads no earlier attempt's songs.
//
// Refuses a database that is not on this machine.
import { createPublishStore, publishStoreConfig, songQueuePath } from '@restro/assets'
import { newId, serviceDate, type VenueId } from '@restro/core'
import pg from 'pg'

import { assertDevEnvironment } from '../lib/guard'

const SEED = ['restro', 'system', 'e2e-songs-guest'] as const
const PROVIDER = 'youtube'
/** The organisation the seed makes (scripts/seed-songs-guest-e2e.ts). */
const TENANT_ID = `tn_${'E2eSongsGuestClub'.padEnd(22, '0')}`
/** The simulated provider's account the e2e worker's engine is told about (playwright.config.ts). */
const SIM_ACCOUNT = 'simpay_songs_e2e'

const [state, songTitle] = process.argv.slice(2)
if (
  state !== 'night' &&
  state !== 'closed' &&
  state !== 'free-door' &&
  state !== 'pay-live' &&
  state !== 'price' &&
  state !== 'free' &&
  state !== 'free-greetings' &&
  state !== 'refuse-greetings' &&
  state !== 'play-songs' &&
  state !== 'read'
) {
  console.error(
    'songs-guest <night|closed|free-door|free|free-greetings|refuse-greetings|play-songs|read|pay-live <title>|price <minor>>',
  )
  process.exit(1)
}

const url = process.env.DATABASE_URL_OWNER
if (!url) throw new Error('songs-guest needs DATABASE_URL_OWNER (see .env.example).')
assertDevEnvironment({ ...process.env, DATABASE_URL: url })
const owner = new pg.Pool({ connectionString: url, max: 1 })

try {
  const { rows } = await owner.query<{
    tenant_id: string
    id: string
    timezone: string
    service_day_ends_at: string
  }>(
    `select tenant_id, id, timezone, service_day_ends_at::text from restro.venues where tenant_id = $1`,
    [TENANT_ID],
  )
  const venue = rows[0]
  if (!venue) throw new Error('Run scripts/seed-songs-guest-e2e.ts first: no Songs Guest Club.')
  const night = serviceDate(new Date(), venue.timezone, venue.service_day_ends_at)

  if (state === 'read') {
    const requests = await owner.query(
      `select r.id, s.title, r.status, r.reason, r.kind, r.greeting_text, r.attached_to_id, r.is_free,
              r.amount_minor::int as amount_minor, r.supporters, r.guest_name,
              (select s2.title from restro.song_requests a
                 join restro.songs s2 on s2.id = a.song_id
                where a.id = r.attached_to_id) as attached_title
         from restro.song_requests r left join restro.songs s on s.id = r.song_id
        where r.venue_id = $1 and r.service_date = $2 and r.job_id <> $3 order by r.asked_at`,
      [venue.id, night, SEED[2]],
    )
    const payments = await owner.query(
      `select p.state, p.reason, p.amount_minor::int as amount_minor, p.table_id, p.sitting_id
         from restro.payments p where p.venue_id = $1 and p.kind = 'song_request' and p.job_id <> $2
        order by p.created_at`,
      [venue.id, SEED[2]],
    )
    const columns = await owner.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'restro' and table_name in ('song_requests', 'song_supports')`,
    )
    console.log(
      JSON.stringify({
        requests: requests.rows,
        payments: payments.rows,
        columns: columns.rows.map((row) => row.column_name),
      }),
    )
  } else if (state === 'pay-live') {
    await plantLivePaidRequest(venue.tenant_id, venue.id, night, songTitle)
  } else if (state === 'price') {
    // The club's new price for a song, while a page already open still shows the old one (#1480).
    await owner.query(`update restro.song_prices set request_minor = $2 where venue_id = $1`, [
      venue.id,
      Number(songTitle),
    ])
  } else if (state === 'refuse-greetings' || state === 'play-songs') {
    await answer(venue.id, night, state === 'refuse-greetings' ? 'greeting' : 'song')
  } else {
    await clear(venue.id)
    await write(
      venue.tenant_id,
      venue.id,
      night,
      state !== 'closed',
      state === 'free' || state === 'free-greetings',
      state === 'free-greetings',
      state === 'night' || state === 'free-door',
      state === 'free-door',
    )
  }
} finally {
  await owner.end()
}

/**
 * What the DJ's mark leaves on a request (`markSongNotPlayed`, `markSongPlayed`): the status, the
 * mark and who made it, and the settling. Only the rows the story's own guests wrote, never the
 * fixture's planted one, and the provenance columns are left as the app wrote them.
 */
async function answer(venueId: string, night: string, kind: 'song' | 'greeting') {
  const status = kind === 'greeting' ? 'not_played' : 'played'
  const reason = kind === 'greeting' ? 'not_for_tonight' : null
  await owner.query(
    `update restro.song_requests
        set status = $4, reason = $5, marked_at = now(), marked_by = 'system',
            settled_at = now(), release_by = null, updated_at = now()
      where venue_id = $1 and service_date = $2 and kind = $6 and job_id <> $3
        and status in ('waiting', 'with_dj')`,
    [venueId, night, SEED[2], status, reason, kind],
  )
  await owner.query(
    `delete from restro.song_awaiting
      where venue_id = $1 and service_date = $2
        and song_request_id in
          (select id from restro.song_requests where venue_id = $1 and job_id <> $3)`,
    [venueId, night, SEED[2]],
  )
}

/** Every run starts the night again, so no story inherits another's. */
async function clear(venueId: string) {
  // The room's list is read from the published file, never the tables (rule 4). No file is
  // "nothing is waiting", as on a venue's first night.
  const store = await createPublishStore(publishStoreConfig(process.env))
  await store.delete(songQueuePath(venueId as VenueId))
  // A `song_supports` row names its payment, and a payment's own rows name it: they go first.
  await owner.query(`delete from restro.song_supports where venue_id = $1`, [venueId])
  for (const child of ['payment_refunds', 'payment_lines', 'payment_holds', 'payment_steps']) {
    await owner.query(
      `delete from restro.${child}
        where payment_id in
          (select id from restro.payments where venue_id = $1 and kind = 'song_request')`,
      [venueId],
    )
  }
  await owner.query(`delete from restro.payments where venue_id = $1 and kind = 'song_request'`, [
    venueId,
  ])
  for (const table of [
    'song_awaiting',
    'song_cooldowns',
    'song_supports',
    'song_requests',
    'song_nights',
    'song_prices',
    'song_settings',
  ]) {
    await owner.query(`delete from restro.${table} where venue_id = $1`, [venueId])
  }
  await owner.query(`delete from restro.payment_accounts where venue_id = $1`, [venueId])
  await owner.query(
    `delete from restro.songs where provider_kind = $1 and provider_ref like 'e2e-%'`,
    [PROVIDER],
  )
}

async function write(
  tenantId: string,
  venueId: string,
  night: string,
  open: boolean,
  /** D196's venue: no price row and no payment account, so every request it takes is free. */
  noPrice = false,
  /** #994: the venue takes greetings and gives them away (the switches default to off). */
  freeGreetings = false,
  /** A song of another guest's already with the DJ, in a set of one: see this file's head. */
  fullSet = false,
  /** D162's second door: the free-requests switch on, beside the price. */
  freeDoor = false,
) {
  await owner.query(
    `insert into restro.song_settings
       (tenant_id, venue_id, requests_on, free_requests_on, greetings_on, show_guest_names,
        release_minutes, free_greetings_on, awaiting_set_size, source, actor, job_id)
     values ($1, $2, true, $8, true, true, 90, $6, $7, $3, $4, $5)`,
    [tenantId, venueId, ...SEED, freeGreetings, fullSet ? 1 : 3, freeDoor],
  )
  if (!noPrice) {
    await owner.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency,
          source, actor, job_id)
       values ($1, $2, $3, 500, 300, 'EUR', $4, $5, $6)`,
      [newId('pl'), tenantId, venueId, ...SEED],
    )
  }
  await owner.query(
    `insert into restro.song_nights
       (tenant_id, venue_id, service_date, requests_open, opened_at, closed_at, source, actor, job_id)
     values ($1, $2, $3, $4, now(), case when $4 then null else now() end, $5, $6, $7)`,
    [tenantId, venueId, night, open, ...SEED],
  )
  if (!noPrice) {
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, account_name, checks, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', 'Songs Guest Club Ltd',
               jsonb_build_object('cardPayments', true, 'missing', '[]'::jsonb), now(), $4, $5, $6)`,
      [tenantId, venueId, SIM_ACCOUNT, ...SEED],
    )
  }
  const songs = [
    ['Midnight Drive', 'The Nightjars'],
    ['Midnight Rain', 'Ana Petrova'],
    ['Summer Fire', 'The Nightjars'],
  ] as const
  const songIds: string[] = []
  for (const [index, [title, artist]] of songs.entries()) {
    const id = newId('sg')
    songIds.push(id)
    await owner.query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, PROVIDER, `e2e-guest-${index + 1}`, title, artist, ...SEED],
    )
  }
  if (fullSet) await fillTheSet(tenantId, venueId, night, songIds[2] ?? null)
}

/**
 * One song of another guest's, with the DJ and holding the whole set (the night's set is one here).
 * Free and at no amount, so it writes no payment of its own and the story's own payment stands
 * alone. Its session hash is plainly nobody's phone: a guest's own is the sha-256 of their cookie.
 */
async function fillTheSet(tenantId: string, venueId: string, night: string, songId: string | null) {
  const id = newId('sq')
  await owner.query(
    `insert into restro.song_requests
       (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, guest_name,
        status, is_free, amount_minor, currency, supporters, asked_at, release_by,
        source, actor, job_id)
     values ($1, $2, $3, $4, 'song', $5, $6, 'Boyan', 'with_dj', true, 0, 'EUR', 1,
        now() - interval '10 minutes', now() + interval '80 minutes', $7, $8, $9)`,
    [id, tenantId, venueId, night, songId, 'f'.repeat(64), ...SEED],
  )
  await owner.query(
    `insert into restro.song_supports
       (id, tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
        amount_minor, source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'Boyan', true, 0, $6, $7, $8)`,
    [newId('sb'), tenantId, venueId, id, 'f'.repeat(64), ...SEED],
  )
  await owner.query(
    `insert into restro.song_awaiting
       (tenant_id, venue_id, service_date, song_request_id, entered_no, source, actor, job_id)
     values ($1, $2, $3, $4, 1, $5, $6, $7)`,
    [tenantId, venueId, night, id, ...SEED],
  )
  await owner.query(
    `update restro.song_nights set awaiting_entered = 1
      where venue_id = $1 and service_date = $2 and tenant_id = $3`,
    [venueId, night, tenantId],
  )
}

/**
 * One live paid request for a named song, as another guest's tap leaves it: `waiting`, at tonight's
 * price, with the `song_supports` row its asker has. `lockLiveRequestForSong` finds a request by its
 * venue, night and song with no `settled_at`, and the guest's reading (`livePaid`) by the same,
 * paid and not settled: both hold for this row. Adds only; nothing else is cleared or rewritten.
 */
async function plantLivePaidRequest(
  tenantId: string,
  venueId: string,
  night: string,
  title: string | undefined,
) {
  if (title === undefined || title === '') {
    throw new Error('songs-guest pay-live needs the title of a seeded song.')
  }
  const found = await owner.query<{ id: string }>(
    `select id from restro.songs
      where provider_kind = $1 and provider_ref like 'e2e-%' and title = $2`,
    [PROVIDER, title],
  )
  const songId = found.rows[0]?.id
  if (songId === undefined) {
    throw new Error(`songs-guest pay-live: no seeded song is titled "${title}".`)
  }
  const price = await owner.query<{ id: string; request_minor: number }>(
    `select id, request_minor::int as request_minor from restro.song_prices
      where venue_id = $1 and ended_at is null`,
    [venueId],
  )
  const tonight = price.rows[0]
  if (tonight === undefined) {
    throw new Error('songs-guest pay-live: the night has no price; write a priced night first.')
  }
  const asker = 'e'.repeat(64)
  const id = newId('sq')
  await owner.query(
    `insert into restro.song_requests
       (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, guest_name,
        status, is_free, amount_minor, currency, price_id, supporters, asked_at, release_by,
        source, actor, job_id)
     values ($1, $2, $3, $4, 'song', $5, $6, 'Iva', 'waiting', false, $7, 'EUR', $8, 1,
        now() - interval '5 minutes', now() + interval '85 minutes', $9, $10, $11)`,
    [id, tenantId, venueId, night, songId, asker, tonight.request_minor, tonight.id, ...SEED],
  )
  // The payment the request's asker holds, as the service leaves it once the hold stands: `held`,
  // one handle of its own, at the request's amount.
  const paymentId = newId('py')
  await owner.query(
    `insert into restro.payments
       (id, tenant_id, venue_id, song_request_id, service_date, kind, state, handle_hash,
        amount_minor, currency, provider_kind, source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'song_request', 'held', $6, $7, 'EUR', 'sim-pay', $8, $9, $10)`,
    [paymentId, tenantId, venueId, id, night, 'd'.repeat(64), tonight.request_minor, ...SEED],
  )
  await owner.query(
    `insert into restro.song_supports
       (id, tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
        amount_minor, payment_id, source, actor, job_id)
     values ($1, $2, $3, $4, $5, 'Iva', false, $6, $7, $8, $9, $10)`,
    [newId('sb'), tenantId, venueId, id, asker, tonight.request_minor, paymentId, ...SEED],
  )
}
