// The one way a spec signs a person in (#617, #591).
//
// Every spec used to carry its own copy of a retry loop: fill the form, give the page eight
// seconds to leave /login, and on any failure sleep a flat ten seconds and go around again. It
// could not tell a refused sign-in from a slow one, so a slow one that did succeed sent the second
// turn to a page with no form and the `fill` waited out the whole hook budget. This helper asks the
// one question that matters, "what did the sign-in answer?", and bounds every wait, so a sign-in
// that cannot succeed fails in seconds and names what it was waiting for.
//
// Better Auth's limiter (`rateLimit: { enabled: true }` in src/server/auth.ts) lets 3 sign-ins
// through per path, then refuses until 10 seconds have passed since the last one it let through; a
// refused one does not move that clock. It counts per client network (#867), and every test
// request is one network: the browser sends no X-Forwarded-For, so Next.js fills in the
// connection's own address (127.0.0.1), and the sign-ins of one run share one count. Measured on a
// healthy build: three sign-ins take about 3 seconds in all, a fourth inside the window is refused
// (429) in under 10 milliseconds, and the limiter lets a sign-in through again 10 seconds after
// the third.
//
// A person goes through the form once, not once per spec (#591), and again only when the kept
// session may no longer be handed out. After a sign-in the helper keeps that session's cookies, by
// email, and the next spec that asks for the same person gets them added to its context instead
// of another trip through the limiter. It hands a kept session out again only while the database
// shows it exactly as a sign-in made now would leave it, younger than a few minutes (`stillAsNew`
// lists what that means: one spec's sign-out, re-seed, organisation switch or shared-device mark
// never reaches the next), and never to a second context of the same spec while the first is
// open: a spec that signs one person in twice wants two sessions. A spec about the sign-in itself
// asks for the form with `fresh: true`.
import { type BrowserContext, type Cookie, expect, type Page, test } from '@playwright/test'
import pg from 'pg'

import { AUTH_COOKIE_PREFIX } from '../src/server/cookie-prefix'
import { ADMIN_PASSWORD } from './support'

const SIGN_IN_LIMIT = 3
const SIGN_IN_WINDOW_MS = 10_000
/** A little over the window, so a sign-in that waited for room is not refused on the edge. */
const ROOM_MARGIN_MS = 500

/** How long one step may take before the sign-in fails naming it. A healthy step takes well under a second. */
const STEP_MS = 20_000
/** The whole sign-in, waits for the limiter included. A healthy one takes 3 seconds or less. */
const DEADLINE_MS = 90_000

// One worker runs every spec in order (playwright.config.ts), so this module's memory is the
// run's account of the limiter. A worker that restarts loses it, and the 429 handling below covers that.
const signIns = { count: 0, last: 0 }

/**
 * Notes a sign-in that is about to be sent, from this helper or from a spec's own (the password
 * dialog of a sensitive change signs in too).
 */
export function noteSignIn() {
  const now = Date.now()
  signIns.count = now - signIns.last >= SIGN_IN_WINDOW_MS ? 1 : signIns.count + 1
  signIns.last = now
}

/** Waits until the limiter has room for one more sign-in. */
export async function leaveRoomForSignIn(page: Page) {
  const waitMs = signIns.last + SIGN_IN_WINDOW_MS + ROOM_MARGIN_MS - Date.now()
  if (signIns.count >= SIGN_IN_LIMIT && waitMs > 0) await page.waitForTimeout(waitMs)
}

/**
 * Where a sign-in may land: the venue list, or a screen of a venue (a staff-only account goes
 * straight in, to its Studio, Tonight or the night's reservations).
 */
export const LANDS_ANYWHERE = /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations)(\?.*)?)?$/

/**
 * Where a plain member whose only role is a reader's at exactly one venue lands (D141, #1121): that
 * venue's Studio, since a role that only reads opens neither Reservations nor Tonight. The login
 * form goes to `/venues` and the server sends them on from there, so `/venues` is only an address
 * the page passes through: a spec that expected it passed only when it read the address in time.
 */
export const LANDS_IN_ONE_VENUE = /\/venues\/vn_[^/?]+\/studio$/

export type SignInOptions = {
  /** The address the person lands on once signed in; what the spec used to expect. */
  lands?: RegExp
  /** Defaults to the demo password every seeded account shares. */
  password?: string
  /**
   * Signs in through the form even when a session of this person is kept: for a spec about the
   * sign-in itself. The new session is kept for the specs after it.
   */
  fresh?: boolean
}

/**
 * Signs `email` in on `page` and returns once the page is inside, at `lands`: with a session kept
 * from an earlier sign-in when one may be handed out again, otherwise through the login form.
 */
export async function signInAs(
  page: Page,
  email: string,
  { lands = LANDS_ANYWHERE, password = ADMIN_PASSWORD, fresh = false }: SignInOptions = {},
) {
  // A spec that gives a password of its own is about that password: it goes through the form.
  if (!fresh && password === ADMIN_PASSWORD && (await signInWithKept(page, email, lands))) return
  if (await signInWithForm(page, email, lands, password)) await keep(page, email)
}

// ------------------------------------------------------------------------------------------------
// Kept sessions

/**
 * How old a kept session may be when it is handed out again. A sign-in is "fresh" for 15 minutes
 * (FRESH_SIGN_IN_MINUTES): after that a settings change asks for the password again, which a spec
 * signed in through the form never meets. Five minutes leaves every spec at least ten fresh
 * minutes, more than twice the longest spec file's whole run (scripts/e2e-shard-timings.json).
 */
const REUSE_SECONDS = 5 * 60

/** Better Auth's cookies (`restro.session_token`; `__Secure-` in front over https). */
const AUTH_COOKIE = new RegExp(`^(__Secure-)?${AUTH_COOKIE_PREFIX}\\.`)
const SESSION_COOKIE = new RegExp(`^(__Secure-)?${AUTH_COOKIE_PREFIX}\\.session_token$`)

type Kept = {
  cookies: Cookie[]
  /** The session's token, as `auth_session.token` has it (the cookie holds `<token>.<signature>`). */
  token: string
  /** The contexts the session is in, with the spec file each belongs to. */
  holders: Map<BrowserContext, string | undefined>
}

// One worker runs every spec in order (playwright.config.ts), so this module's memory lasts the
// run; a worker that restarts (after a failure) starts with none and signs in through the form.
const kept = new Map<string, Kept>()

/** The spec file running now, when Playwright says. */
function currentFile(): string | undefined {
  try {
    return test.info().file
  } catch {
    return undefined
  }
}

function hold(entry: Kept, context: BrowserContext) {
  if (entry.holders.has(context)) return
  entry.holders.set(context, currentFile())
  context.once('close', () => entry.holders.delete(context))
}

/** Keeps the session `page` has just signed in with, for the next spec that signs `email` in. */
async function keep(page: Page, email: string) {
  const cookies = (await page.context().cookies()).filter((cookie) => AUTH_COOKIE.test(cookie.name))
  const session = cookies.find((cookie) => SESSION_COOKIE.test(cookie.name))
  if (session === undefined) {
    kept.delete(email)
    return
  }
  const token = decodeURIComponent(session.value).split('.')[0] ?? ''
  const entry: Kept = { cookies, token, holders: new Map() }
  hold(entry, page.context())
  kept.set(email, entry)
}

/**
 * Whether the session is still exactly what a sign-in made now would give, apart from its age:
 * it exists and has not run out; it is young enough (REUSE_SECONDS); it is in the organisation a
 * new session starts in (the person's first, src/server/auth.ts), so no switch carries over; it is
 * not a venue's shared device (a spec's `device` marks one); and it is the person's newest session,
 * which is the one a spec's `device` would mark (a password dialog makes a newer one).
 */
async function stillAsNew(token: string): Promise<boolean> {
  const url = process.env.DATABASE_URL_OWNER
  if (!url) return false
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const { rowCount } = await client.query(
      `select 1
         from restro.auth_session s
        where s.token = $1
          and s.expires_at > now()
          and s.created_at > now() - make_interval(secs => $2)
          and s.active_organization_id is not distinct from (
                select m.organization_id from restro.auth_member m
                 where m.user_id = s.user_id
                 order by m.created_at asc
                 limit 1)
          and not exists (select 1 from restro.shared_devices d where d.session_id = s.id)
          and s.id = (
                select n.id from restro.auth_session n
                 where n.user_id = s.user_id
                 order by n.created_at desc
                 limit 1)`,
      [token, REUSE_SECONDS],
    )
    return rowCount === 1
  } finally {
    await client.end()
  }
}

/**
 * Puts `email`'s kept session into `page`'s context and returns true once the page is inside at
 * `lands`. False, with the context as it was, when there is none that may be handed out.
 */
async function signInWithKept(page: Page, email: string, lands: RegExp): Promise<boolean> {
  const entry = kept.get(email)
  if (entry === undefined) return false
  const context = page.context()
  const file = currentFile()
  for (const [holder, holderFile] of entry.holders) {
    // A spec that signs one person in on two contexts at once wants two sessions. A context an
    // earlier spec left open is not in use any more: the files run one after the other.
    if (holder !== context && (file === undefined || holderFile === file)) return false
  }
  if (!(await stillAsNew(entry.token))) {
    kept.delete(email)
    return false
  }

  await context.addCookies(entry.cookies)
  try {
    await page.goto('/venues', { timeout: STEP_MS })
  } catch {
    throw new Error(
      `could not sign in as ${email} with the kept session: the venues page did not load within ${STEP_MS / 1000} s (page at ${page.url()})`,
    )
  }
  if (lands.test(page.url())) {
    hold(entry, context)
    return true
  }
  // Not inside where the spec expects: take the session back off, so the form starts signed out.
  for (const cookie of entry.cookies) {
    await context.clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path })
  }
  kept.delete(email)
  return false
}

// ------------------------------------------------------------------------------------------------
// The login form

/**
 * Signs `email` in through the login form. Returns true when this sign-in was answered and the
 * page is inside at `lands`; false when the page turned out to be inside already, with no sign-in
 * of its own to keep.
 */
async function signInWithForm(
  page: Page,
  email: string,
  lands: RegExp,
  password: string,
): Promise<boolean> {
  const started = Date.now()
  const seen: string[] = []
  const fail = (what: string): never => {
    throw new Error(
      `could not sign in as ${email}: ${what} (page at ${page.url()}; after ${Math.round(
        (Date.now() - started) / 1000,
      )} s; sign-in answers so far: ${seen.join(', ') || 'none'})`,
    )
  }

  while (Date.now() - started < DEADLINE_MS) {
    await leaveRoomForSignIn(page)
    try {
      await page.goto('/venues', { timeout: STEP_MS })
    } catch {
      fail(`the venues page did not load within ${STEP_MS / 1000} s`)
    }
    // A sign-in that answered late can have succeeded behind a turn that gave up on it: the page
    // is then already inside, with no form to fill. (On the first turn the context was already
    // signed in: no session of this call's own to keep.)
    if (lands.test(page.url())) return false

    try {
      await page.getByLabel('Имейл').fill(email, { timeout: STEP_MS })
      await page.getByLabel('Парола').fill(password, { timeout: STEP_MS })
    } catch {
      if (lands.test(page.url())) return false
      fail(`the login form did not take the email and password within ${STEP_MS / 1000} s`)
    }

    const answer = page.waitForResponse(
      (response) =>
        response.url().includes('/api/auth/sign-in/email') &&
        response.request().method() === 'POST',
      { timeout: STEP_MS },
    )
    noteSignIn()
    try {
      await page.getByRole('button', { name: 'Вход' }).click({ timeout: STEP_MS })
    } catch {
      answer.catch(() => undefined)
      fail(`the sign-in button could not be pressed within ${STEP_MS / 1000} s`)
    }

    let status: number
    let retryAfterSeconds: number
    try {
      const response = await answer
      status = response.status()
      retryAfterSeconds = Number(response.headers()['x-retry-after'] ?? SIGN_IN_WINDOW_MS / 1000)
    } catch {
      return fail(`the server did not answer the sign-in within ${STEP_MS / 1000} s`)
    }
    seen.push(String(status))

    if (status === 429) {
      // Refused for being the fourth in a window (a restarted worker lost its count): wait as long
      // as the limiter says, and no longer.
      await page.waitForTimeout(retryAfterSeconds * 1000 + ROOM_MARGIN_MS)
      continue
    }
    if (status !== 200) fail(`the server answered ${status}`)

    try {
      await expect(page).toHaveURL(lands, { timeout: STEP_MS })
    } catch {
      fail(`signed in, but the page did not reach ${lands} within ${STEP_MS / 1000} s`)
    }
    return true
  }
  return fail(`no success within ${DEADLINE_MS / 1000} s`)
}
