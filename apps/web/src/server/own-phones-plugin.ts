// A person's own phone at the door (D212, #1280): Better Auth endpoints, because only Better Auth
// makes a session and its signed cookie.
//
//   POST /phone/code       the code somebody was given; answers whose it is and what the phone needs
//                          to make a passkey
//   POST /phone/save       the passkey the phone made: saves the phone and signs the person in
//   POST /passkey/options  what the phone needs to use a passkey it has: to sign in, or for somebody
//                          signed in already to show it is still them
//   POST /passkey/verify   what the phone answered: a new sign-in
//   POST /passkey/mine     somebody's own passkeys, for the list in their menu
//   POST /passkey/new      what the device needs to make one more, for somebody signed in with an email
//   POST /passkey/add      what the device made: the passkey is theirs from then on
//   POST /passkey/remove   ends one of them, with every sign-in made with it
//   POST /alerts/mine      whether the alerts this browser gets are those of whoever is signed in
//
// Whoever's sign-in ends here, by signing out or by somebody else's taking its place, gets no more
// alerts on this browser (`alerts-here.ts`).
//
// **The code is the proof, not the sign-in.** Whoever types a live code sets up a phone for the person
// it was made for, whoever was signed in on that browser. Core decides everything about the code, and
// again at the moment the phone is saved (`phone-codes.ts`).
//
// **What the phone says is checked here**, by SimpleWebAuthn: the answer is to our own question, asked
// for our address and no frame, signed by that key, and the phone asked for its own lock. Each
// question is a row used once and for five minutes, found by a signed cookie that only this browser
// has, and it says what it was asked for: an answer is never good for anything else, or for anybody
// else's account.
//
// Somebody's own passkeys change only after a fresh sign-in. An account made for a phone gets no
// passkey this way: its phones come with codes, so that somebody answers for each.
//
// Every passkey added to an account with an email, or removed from it, leaves a line in the Log of each
// organisation its person works in, written in the same step. Restro's team works in none: its own
// leaves a line in the server's log.
//
// Only the page's own script may ask (`crossSitePairing`), and never on a shared tablet: a passkey
// there would be everybody's. So none is made on a browser that is a paired tablet either, whoever has
// signed in on it. Nothing here logs a code, an address or a key.
import { randomBytes } from 'node:crypto'

import { newId } from '@restro/core'
import {
  applyOrganization,
  applyService,
  deviceCodeSelector,
  isFreshSignIn,
  isPhoneAccountEmail,
  normalizeDeviceCode,
  PASSKEY_CHALLENGE_PREFIX,
  type ServiceResult,
} from '@restro/core/service'
import { authPasskey, authSession, authVerification } from '@restro/db'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type VerifiedRegistrationResponse,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import type { BetterAuthPlugin } from 'better-auth'
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  formCsrfMiddleware,
} from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import { getAuthDb, getPool } from './db'
import { crossSitePairing } from './device-pairing-plugin'
import { clientAddressFrom, type PasskeySite, passkeySite } from './env'
import { clientNetwork } from './guard/bad-codes'
import { authModelId } from './ids'
import { logError, logInfo, logWarn } from './log'
import { actorOfSignIn } from './staff/acting'
import { Alerts, alertsAreTheirs, endAlertsElsewhere, endAlertsHere } from './staff/alerts-here'
import type { CodePlace } from './staff/code-pointers'
import { accountOf } from './staff/leaving'
import {
  COPYABLE_PASSKEYS_ALLOWED,
  deviceNamed,
  dropEndedSignIns,
  hashOfPhoneCode,
  keyHolds,
  liveKeysOf,
  phoneBadCodes,
  phoneCodes,
} from './staff/own-phones'
import { type Ctx, onPairedTablet, type SignedInHere, signedInHere } from './staff/signed-in-here'
import { organizationById } from './staff/team'

/** Why a phone was not set up or signed in. */
export type PhoneError =
  | 'code_wrong'
  | 'code_expired'
  | 'code_locked'
  | 'too_many'
  | 'already_here'
  /** What the phone sent is not a passkey made behind its own lock, for us. */
  | 'no_lock_or_unsupported'
  /** Not here: a shared tablet, or a site where passkeys are off. */
  | 'unsupported'
  /** The passkey signs nobody in: ended, or never one of ours. The two are not told apart. */
  | 'phone_gone'
  /** Only after signing in again: the last time is too long ago. */
  | 'sign_in_again'
  | 'failed'

/** The kinds of signature a phone may use: ES256 (nearly all) and RS256 (Windows). */
const ALGORITHMS = [-7, -257]

/** How long a question to the phone stands. */
export const CHALLENGE_SECONDS = 5 * 60

const CHALLENGE_COOKIE = 'passkey_question'

/** The endpoints, under Better Auth's base path. */
const PATHS = {
  code: '/phone/code',
  save: '/phone/save',
  options: '/passkey/options',
  verify: '/passkey/verify',
  mine: '/passkey/mine',
  make: '/passkey/new',
  add: '/passkey/add',
  remove: '/passkey/remove',
  alerts: '/alerts/mine',
} as const

/** What a question was asked for. Kept on its row, never sent to the browser. */
const Question = z.discriminatedUnion('for', [
  z.object({
    for: z.literal('set_up'),
    challenge: z.string(),
    tenantId: z.string(),
    venueId: z.string(),
    codeId: z.string(),
    codeHash: z.string(),
    /** The account the passkey is made for: the person's, or the one the first phone makes. */
    userId: z.string(),
  }),
  z.object({ for: z.literal('sign_in'), challenge: z.string() }),
  z.object({
    for: z.literal('confirm'),
    challenge: z.string(),
    userId: z.string(),
    sessionId: z.string(),
  }),
  z.object({
    for: z.literal('add'),
    challenge: z.string(),
    userId: z.string(),
    sessionId: z.string(),
  }),
])
type Question = z.output<typeof Question>

const base64url = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/)

const Made = z.object({
  id: base64url(1400),
  rawId: base64url(1400),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: base64url(8192),
    attestationObject: base64url(16_384),
    transports: z.array(z.string().max(40)).max(20).default([]),
  }),
})
const Used = z.object({
  id: base64url(1400),
  rawId: base64url(1400),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: base64url(8192),
    authenticatorData: base64url(8192),
    signature: base64url(2048),
    userHandle: base64url(200).nullish(),
  }),
})

/** The name a passkey carries for its account, which the phone gives back with every sign-in. */
const handleOf = (userId: string) => Buffer.from(userId, 'utf8').toString('base64url')

/** Every endpoint's settings: JSON from the page's own script, and nothing else. */
const jsonOnly = {
  method: 'POST' as const,
  requireHeaders: true as const,
  metadata: { allowedMediaTypes: ['application/json'] },
  use: [formCsrfMiddleware],
}

/** Refuses a request that isn't the page's own script's. */
function ownScriptOnly(ctx: Ctx): void {
  const headers = ctx.headers ?? new Headers()
  if (crossSitePairing(headers, (origin) => ctx.context.isTrustedOrigin(origin))) {
    throw new APIError('FORBIDDEN', { message: 'cross_site' })
  }
}

/** Keeps a question and gives this browser the one cookie that finds it again. */
async function ask(ctx: Ctx, question: Question): Promise<void> {
  const id = randomBytes(24).toString('base64url')
  await getAuthDb()
    .insert(authVerification)
    .values({
      id: `pq_${randomBytes(16).toString('hex')}`,
      identifier: `${PASSKEY_CHALLENGE_PREFIX}${id}`,
      value: JSON.stringify(question),
      expiresAt: new Date(Date.now() + CHALLENGE_SECONDS * 1000),
    })
  const cookie = ctx.context.createAuthCookie(CHALLENGE_COOKIE, { maxAge: CHALLENGE_SECONDS })
  await ctx.setSignedCookie(cookie.name, id, ctx.context.secret, {
    ...cookie.attributes,
    sameSite: 'strict',
  })
}

/** Takes the question this browser was asked, once: the same answer sent again finds none. */
async function takeQuestion(ctx: Ctx): Promise<Question | null> {
  const cookie = ctx.context.createAuthCookie(CHALLENGE_COOKIE)
  const id = await ctx.getSignedCookie(cookie.name, ctx.context.secret)
  if (!id) return null
  ctx.setCookie(cookie.name, '', { ...cookie.attributes, sameSite: 'strict', maxAge: 0 })
  const [row] = await getAuthDb()
    .delete(authVerification)
    .where(
      and(
        eq(authVerification.identifier, `${PASSKEY_CHALLENGE_PREFIX}${id}`),
        gt(authVerification.expiresAt, sql`now()`),
      ),
    )
    .returning({ value: authVerification.value })
  return row === undefined ? null : Question.parse(JSON.parse(row.value))
}

/** One of the phone's own commands: a guest's, because the phone is nobody until it is saved. */
async function asThePhone(
  { tenantId, venueId }: CodePlace,
  command: Readonly<Record<string, unknown>>,
): Promise<ServiceResult> {
  const { result } = await applyService(getPool(), command, {
    tenantId,
    venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: newId('jb'),
  })
  return result
}

/**
 * True when the phone was asked from inside another site's page. Our own check: SimpleWebAuthn lets
 * such an answer through when the browser doesn't name that page, as Safari doesn't.
 */
function insideAnotherPage(clientDataJSON: string): boolean {
  const said = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'))
  return said?.crossOrigin === true
}

/** What a device needs to make a passkey for an account, and the question our answer hangs on. */
const optionsToMake = async (
  site: PasskeySite,
  account: { readonly id: string; readonly userName: string; readonly displayName: string },
  has: Awaited<ReturnType<typeof liveKeysOf>>,
) =>
  generateRegistrationOptions({
    rpName: 'Restro',
    rpID: site.rpId,
    userID: new Uint8Array(Buffer.from(account.id, 'utf8')),
    userName: account.userName,
    userDisplayName: account.displayName,
    timeout: CHALLENGE_SECONDS * 1000,
    attestationType: 'none',
    excludeCredentials: [...has],
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      residentKey: 'required',
      userVerification: 'required',
    },
    supportedAlgorithmIDs: ALGORITHMS,
  })

/** What we keep of a proven passkey. */
const keptOf = (
  ctx: Ctx,
  {
    credential,
    credentialDeviceType,
    credentialBackedUp,
  }: NonNullable<VerifiedRegistrationResponse['registrationInfo']>,
  made: z.output<typeof Made>,
  site: PasskeySite,
) => ({
  credentialId: credential.id,
  publicKey: Buffer.from(credential.publicKey).toString('base64url'),
  counter: credential.counter,
  transports: made.response.transports.filter((way) => /^[a-z-]{1,20}$/.test(way)).slice(0, 10),
  rpId: site.rpId,
  device: deviceNamed(ctx.headers?.get('user-agent') ?? null),
  copyable: credentialDeviceType === 'multiDevice',
  copied: credentialBackedUp,
})

/** The passkey a phone made, once it is proven to be what we asked for; null for anything else. */
async function provenPasskey(
  made: z.output<typeof Made>,
  challenge: string,
  site: PasskeySite,
): Promise<NonNullable<VerifiedRegistrationResponse['registrationInfo']> | null> {
  try {
    if (insideAnotherPage(made.response.clientDataJSON)) return null
    const { registrationInfo } = await verifyRegistrationResponse({
      response: { ...made, clientExtensionResults: {} },
      expectedChallenge: challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    })
    // We ask for no statement of the maker's, so one that comes anyway is not an answer to us.
    if (registrationInfo === undefined || registrationInfo.fmt !== 'none') return null
    const copyable = registrationInfo.credentialDeviceType === 'multiDevice'
    return copyable && !COPYABLE_PASSKEYS_ALLOWED ? null : registrationInfo
  } catch {
    // The library throws for every answer that isn't right, and what it says may quote the answer.
    logWarn('passkey_not_proven', { at: 'made' })
    return null
  }
}

/**
 * Checks what a phone answered with a passkey it has, and counts the use. Null for a passkey that is
 * ended, unknown or another account's, and for an answer that isn't right.
 */
async function provenUse(
  used: z.output<typeof Used>,
  question: Extract<Question, { for: 'sign_in' | 'confirm' }>,
  site: PasskeySite,
): Promise<{ readonly passkeyId: string; readonly userId: string } | null> {
  const db = getAuthDb()
  const [key] = await db
    .select()
    .from(authPasskey)
    .where(and(eq(authPasskey.credentialId, used.id), isNull(authPasskey.revokedAt)))
  if (key === undefined || key.rpId !== site.rpId) return null
  // The phone names the account when it chose the passkey itself, and may leave it out otherwise.
  const { userHandle, ...response } = used.response
  const named = userHandle ?? null
  if (named === null ? question.for === 'sign_in' : named !== handleOf(key.userId)) return null
  if (question.for === 'confirm' && key.userId !== question.userId) return null
  let info: Awaited<ReturnType<typeof verifyAuthenticationResponse>>
  try {
    if (insideAnotherPage(response.clientDataJSON)) return null
    info = await verifyAuthenticationResponse({
      response: { ...used, response, clientExtensionResults: {} },
      expectedChallenge: question.challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.rpId,
      credential: {
        id: key.credentialId,
        publicKey: new Uint8Array(Buffer.from(key.publicKey, 'base64url')),
        counter: key.counter,
      },
      requireUserVerification: true,
    })
  } catch {
    logWarn('passkey_not_proven', { at: question.for })
    return null
  }
  if (!info.verified) return null
  const { newCounter, credentialBackedUp } = info.authenticationInfo
  // Asked again as it is written: the passkey may have ended, or been used, since it was read.
  const counted = await db
    .update(authPasskey)
    .set({
      counter: newCounter,
      copied: credentialBackedUp,
      lastUsedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(authPasskey.id, key.id),
        isNull(authPasskey.revokedAt),
        or(
          lt(authPasskey.counter, newCounter),
          sql`${authPasskey.counter} = 0 and ${newCounter} = 0`,
        ),
      ),
    )
    .returning({ id: authPasskey.id })
  return counted.length === 1 ? { passkeyId: key.id, userId: key.userId } : null
}

/**
 * Signs the person in with their passkey, and ends whatever sign-in this browser had before, with its
 * alerts if it was somebody else's. Once the new cookie is set the person is in, so nothing about the
 * one before makes it fail.
 */
async function signIn(
  ctx: Ctx,
  key: { readonly passkeyId: string; readonly userId: string },
  before: SignedInHere | null,
  alerts: string | undefined,
): Promise<void> {
  const { internalAdapter } = ctx.context
  const user = await internalAdapter.findUserById(key.userId)
  if (user === null) throw new Error('the passkey has no account')
  const session = await internalAdapter.createSession(
    user.id,
    false,
    { madeBy: 'passkey', passkeyId: key.passkeyId },
    true,
  )
  await setSessionCookie(ctx, { session, user }, false)
  if (before === null) return
  if (alerts !== undefined && before.userId !== user.id) await endAlertsHere(before, alerts)
  try {
    await internalAdapter.deleteSession(before.token)
  } catch (error) {
    // This browser no longer has that sign-in's cookie; its row runs out by itself.
    logError('sign_in_before_not_ended', error)
  }
}

/**
 * Writes the line about one of somebody's own passkeys in the Log of each organisation they work in.
 * Asked inside the transaction that adds or ends it, and last there: when a line can't be written it
 * throws, and the passkey stays as it was.
 */
async function logPasskey(
  here: SignedInHere,
  step: 'passkey_added' | 'passkey_removed',
  device: ReturnType<typeof deviceNamed>,
): Promise<void> {
  for (const tenantId of here.organizations) {
    const logged = await applyOrganization(
      getPool(),
      { type: 'passkey.log_mine', step, device },
      {
        tenantId,
        origin: 'staff',
        // Their own, whatever else the account is: nothing of the team's place opens it.
        actor: actorOfSignIn(here, false),
        signedInAt: here.signedInAt,
        jobId: newId('jb'),
      },
    )
    if (logged.status === 'refused') throw new Error(`no line in the Log: ${logged.code}`)
  }
}

/** The team's own line, once the passkey is added or ended: which account, and on what. */
function logTeamPasskey(
  here: SignedInHere,
  step: 'passkey_added' | 'passkey_removed',
  device: string | null,
): void {
  if (here.team) logInfo(`team_${step}`, { account: here.userId, device: device ?? 'unknown' })
}

/**
 * Ends one of somebody's own passkeys, or says why not. One of anybody else's is gone, as one that
 * ended already is. A phone set up with a code is its club's too, so core ends it there, with what
 * was added from it, its alerts and its entries in the Log.
 *
 * Of an account with an email, the passkey, the alerts it may have left on other browsers and the
 * lines in the Log go in one step: when one fails the passkey still stands in the list, and trying
 * again does all of it. The alerts go by whether it ever signed anybody in, not by the sign-ins that
 * are left: those run out, and are tidied away, by themselves.
 */
async function endMyPasskey(
  here: SignedInHere,
  id: string,
  alerts: string | undefined,
): Promise<PhoneError | null> {
  if (!isPhoneAccountEmail(here.email)) {
    const ended = await getAuthDb().transaction(async (tx) => {
      const [key] = await tx
        .update(authPasskey)
        .set({ revokedAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          and(
            eq(authPasskey.id, id),
            eq(authPasskey.userId, here.userId),
            isNull(authPasskey.revokedAt),
          ),
        )
        .returning({ device: authPasskey.device, lastUsedAt: authPasskey.lastUsedAt })
      if (key === undefined) return null
      if (key.lastUsedAt !== null) {
        const ofThisSignIn = await tx
          .select({ id: authSession.id })
          .from(authSession)
          .where(and(eq(authSession.id, here.sessionId), eq(authSession.passkeyId, id)))
        const keep = ofThisSignIn.length === 0 ? (alerts ?? null) : null
        if (!(await endAlertsElsewhere(here, keep))) throw new Error('its alerts may still come')
      }
      await logPasskey(here, 'passkey_removed', key.device as ReturnType<typeof deviceNamed>)
      return key
    })
    if (ended === null) return 'phone_gone'
    logTeamPasskey(here, 'passkey_removed', ended.device)
    return null
  }
  // Such an account belongs to one person at one organisation.
  const [tenantId] = here.organizations
  if (tenantId === undefined) return 'failed'
  const result = await applyOrganization(
    getPool(),
    { type: 'phone.end_mine', passkeyId: id },
    {
      tenantId,
      origin: 'staff',
      // An account made for a phone is never Restro's team.
      actor: actorOfSignIn(here, false),
      signedInAt: here.signedInAt,
      jobId: newId('jb'),
    },
  )
  if (result.status === 'accepted') return null
  if (result.code === 'phone_missing') return 'phone_gone'
  return result.code === 'sign_in_again' ? 'sign_in_again' : 'failed'
}

export function ownPhones() {
  return {
    id: 'restro-own-phones',
    endpoints: {
      tryPhoneCode: createAuthEndpoint(
        PATHS.code,
        { ...jsonOnly, body: z.object({ code: z.string().max(40) }) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          const network = clientNetwork(ctx.headers ?? new Headers(), clientAddressFrom())
          if (phoneBadCodes.check(network).kind !== 'ok') return no('too_many')
          const wrong = (error: 'code_wrong' | 'code_expired' | 'code_locked' = 'code_wrong') => {
            const counted = phoneBadCodes.recordWrong(network)
            if (counted.blockedNow) logWarn('phone_code_network_blocked')
            return no(counted.verdict.kind === 'ok' ? error : 'too_many')
          }
          try {
            const site = passkeySite()
            if (site === null || (await signedInHere(ctx))?.tablet === true) {
              return no('unsupported')
            }
            const code = normalizeDeviceCode(ctx.body.code)
            if (code === null) return wrong()
            const selector = deviceCodeSelector(code)
            const [place] = await phoneCodes.placesOf(selector)
            if (place === undefined) return wrong()
            const codeHash = hashOfPhoneCode(code)
            const tried = await asThePhone(place, { type: 'phone.code_try', selector, codeHash })
            if (tried.status !== 'accepted') {
              const { code: why } = tried
              return why === 'code_wrong' || why === 'code_locked' || why === 'code_expired'
                ? wrong(why)
                : no('failed')
            }
            // Asked only after the right code: it takes a question to every club with a tablet.
            if (await onPairedTablet(ctx)) return no('unsupported')
            const { codeId, name, accountUserId } = tried.details ?? {}
            const club = await organizationById(place.tenantId)
            if (typeof codeId !== 'string' || typeof name !== 'string' || club === null) {
              throw new Error('the code names nobody')
            }
            const known = typeof accountUserId === 'string' ? accountUserId : null
            const userId = known ?? authModelId('user')
            const shown = `${name} · ${club.name}`
            const options = await optionsToMake(
              site,
              // Both, because not every phone shows the second.
              { id: userId, userName: shown, displayName: shown },
              known === null ? [] : await liveKeysOf(known),
            )
            const { challenge } = options
            await ask(ctx, {
              for: 'set_up',
              challenge,
              ...place,
              codeId,
              codeHash,
              userId,
            })
            return ctx.json({ ok: true as const, name, club: club.name, options })
          } catch (error) {
            logError('phone_code_failed', error)
            return no('failed')
          }
        },
      ),
      savePhone: createAuthEndpoint(
        PATHS.save,
        { ...jsonOnly, body: z.object({ passkey: Made, alerts: Alerts.optional() }) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          let saved: { readonly passkeyId: string; readonly userId: string }
          let before: SignedInHere | null
          try {
            const site = passkeySite()
            before = await signedInHere(ctx)
            if (site === null || before?.tablet === true) return no('unsupported')
            const question = await takeQuestion(ctx)
            if (question?.for !== 'set_up') return no('failed')
            if (await onPairedTablet(ctx)) return no('unsupported')
            const proven = await provenPasskey(ctx.body.passkey, question.challenge, site)
            if (proven === null) return no('no_lock_or_unsupported')
            const { codeId, codeHash, userId, tenantId, venueId } = question
            const place = { tenantId, venueId }
            const result = await asThePhone(place, {
              type: 'phone.save',
              codeId,
              codeHash,
              accountUserId: userId,
              passkey: keptOf(ctx, proven, ctx.body.passkey, site),
            })
            if (result.status !== 'accepted') {
              const { code: why } = result
              return no(why === 'code_expired' || why === 'already_here' ? why : 'failed')
            }
            saved = { passkeyId: String(result.details?.passkeyId), userId }
          } catch (error) {
            logError('phone_save_failed', error)
            return no('failed')
          }
          // The phone is saved: from here on the person can sign in with it, whatever fails.
          try {
            await signIn(ctx, saved, before, ctx.body.alerts)
            return ctx.json({ ok: true as const, signedIn: true })
          } catch (error) {
            logError('phone_first_sign_in_failed', error)
            return ctx.json({ ok: true as const, signedIn: false })
          }
        },
      ),
      passkeyOptions: createAuthEndpoint(
        PATHS.options,
        { ...jsonOnly, body: z.object({ for: z.enum(['sign_in', 'confirm']) }) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          try {
            const site = passkeySite()
            const here = await signedInHere(ctx)
            if (site === null || here?.tablet === true) return no('unsupported')
            const confirming = ctx.body.for === 'confirm'
            const keys = confirming && here !== null ? await liveKeysOf(here.userId) : []
            if (confirming && keys.length === 0) return no('phone_gone')
            const options = await generateAuthenticationOptions({
              rpID: site.rpId,
              // Signing in names no passkey: the phone offers its own, and we say nothing of ours.
              ...(confirming ? { allowCredentials: [...keys] } : {}),
              timeout: CHALLENGE_SECONDS * 1000,
              userVerification: 'required',
            })
            const { challenge } = options
            await ask(
              ctx,
              confirming && here !== null
                ? { for: 'confirm', challenge, userId: here.userId, sessionId: here.sessionId }
                : { for: 'sign_in', challenge },
            )
            return ctx.json({ ok: true as const, options })
          } catch (error) {
            logError('passkey_options_failed', error)
            return no('failed')
          }
        },
      ),
      verifyPasskey: createAuthEndpoint(
        PATHS.verify,
        { ...jsonOnly, body: z.object({ passkey: Used, alerts: Alerts.optional() }) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          try {
            const site = passkeySite()
            const here = await signedInHere(ctx)
            if (site === null || here?.tablet === true) return no('unsupported')
            const question = await takeQuestion(ctx)
            if (question?.for !== 'sign_in' && question?.for !== 'confirm') return no('failed')
            // Showing it is still them is for the sign-in that was asked, and no other.
            if (question.for === 'confirm' && question.sessionId !== here?.sessionId) {
              return no('failed')
            }
            const key = await provenUse(ctx.body.passkey, question, site)
            if (key === null) return no('phone_gone')
            await signIn(ctx, key, here, ctx.body.alerts)
            return ctx.json({ ok: true as const })
          } catch (error) {
            logError('passkey_sign_in_failed', error)
            return no('failed')
          }
        },
      ),
      myPasskeys: createAuthEndpoint(
        PATHS.mine,
        { ...jsonOnly, body: z.strictObject({}) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          try {
            const here = await signedInHere(ctx)
            if (here === null) return no('failed')
            if (here.tablet) return no('unsupported')
            const rows = await getAuthDb()
              .select({
                id: authPasskey.id,
                device: authPasskey.device,
                addedAt: authPasskey.createdAt,
              })
              .from(authPasskey)
              .where(and(eq(authPasskey.userId, here.userId), isNull(authPasskey.revokedAt)))
              .orderBy(desc(authPasskey.createdAt), authPasskey.id)
            const byCode = isPhoneAccountEmail(here.email)
            const onTablet = !byCode && (await onPairedTablet(ctx))
            return ctx.json({
              ok: true as const,
              passkeys: rows.map((row) => ({ ...row, addedAt: row.addedAt.toISOString() })),
              mayAdd: passkeySite() !== null && !byCode && !onTablet,
              onTablet,
              byCode,
            })
          } catch (error) {
            logError('my_passkeys_failed', error)
            return no('failed')
          }
        },
      ),
      newPasskey: createAuthEndpoint(
        PATHS.make,
        { ...jsonOnly, body: z.strictObject({}) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          try {
            const site = passkeySite()
            const here = await signedInHere(ctx)
            if (site === null || here?.tablet === true) return no('unsupported')
            if (here === null) return no('failed')
            // Its phones come with codes, so that somebody answers for each.
            if (isPhoneAccountEmail(here.email)) return no('unsupported')
            if (await onPairedTablet(ctx)) return no('unsupported')
            if (!isFreshSignIn(here.signedInAt, new Date())) return no('sign_in_again')
            const { userId, sessionId, email, name } = here
            const options = await optionsToMake(
              site,
              { id: userId, userName: email, displayName: name },
              await liveKeysOf(userId),
            )
            await ask(ctx, { for: 'add', challenge: options.challenge, userId, sessionId })
            return ctx.json({ ok: true as const, options })
          } catch (error) {
            logError('passkey_new_failed', error)
            return no('failed')
          }
        },
      ),
      addPasskey: createAuthEndpoint(
        PATHS.add,
        { ...jsonOnly, body: z.strictObject({ passkey: Made }) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          try {
            const site = passkeySite()
            const here = await signedInHere(ctx)
            if (site === null || here?.tablet === true) return no('unsupported')
            const question = await takeQuestion(ctx)
            // For the sign-in that asked, and no other.
            if (question?.for !== 'add' || here === null || question.sessionId !== here.sessionId) {
              return no('failed')
            }
            if (await onPairedTablet(ctx)) return no('unsupported')
            // It was fresh when it asked, and may have grown too old while the device was asked.
            if (!isFreshSignIn(here.signedInAt, new Date())) return no('sign_in_again')
            const proven = await provenPasskey(ctx.body.passkey, question.challenge, site)
            if (proven === null) return no('no_lock_or_unsupported')
            const kept = keptOf(ctx, proven, ctx.body.passkey, site)
            const added = await getAuthDb().transaction(async (tx) => {
              const rows = await tx
                .insert(authPasskey)
                .values({ id: authModelId('passkey'), userId: here.userId, ...kept })
                .onConflictDoNothing({ target: authPasskey.credentialId })
                .returning({ id: authPasskey.id })
              if (rows.length === 1) await logPasskey(here, 'passkey_added', kept.device)
              return rows.length === 1
            })
            if (!added) return no('already_here')
            logTeamPasskey(here, 'passkey_added', kept.device)
            return ctx.json({ ok: true as const })
          } catch (error) {
            logError('passkey_add_failed', error)
            return no('failed')
          }
        },
      ),
      removePasskey: createAuthEndpoint(
        PATHS.remove,
        {
          ...jsonOnly,
          body: z.strictObject({ id: z.string().min(1).max(64), alerts: Alerts.optional() }),
        },
        async (ctx) => {
          ownScriptOnly(ctx)
          const no = (error: PhoneError) => ctx.json({ ok: false as const, error })
          try {
            const here = await signedInHere(ctx)
            if (here === null) return no('failed')
            if (here.tablet) return no('unsupported')
            if (!isFreshSignIn(here.signedInAt, new Date())) return no('sign_in_again')
            const trouble = await endMyPasskey(here, ctx.body.id, ctx.body.alerts)
            if (trouble !== null) return no(trouble)
            // Whether this browser's own sign-in went with it, before the rows are tidied away.
            const signedOut = !keyHolds(await accountOf(here.userId, here.sessionId))
            // The passkey's sign-ins are refused from now on, whether or not their rows go at once.
            await dropEndedSignIns().catch((error) => logError('ended_sign_ins_left', error))
            return ctx.json({ ok: true as const, signedOut })
          } catch (error) {
            logError('passkey_remove_failed', error)
            return no('failed')
          }
        },
      ),
      alertsMine: createAuthEndpoint(
        PATHS.alerts,
        { ...jsonOnly, body: z.object({ alerts: Alerts }) },
        async (ctx) => {
          ownScriptOnly(ctx)
          const here = await signedInHere(ctx)
          return ctx.json({ mine: here !== null && (await alertsAreTheirs(here, ctx.body.alerts)) })
        },
      ),
    },
    hooks: {
      before: [
        {
          // Signing out ends this browser's alerts on our side too: the browser may fail to. Before the
          // session goes, because afterwards nobody knows whose they were.
          matcher: (ctx) => ctx.path === '/sign-out',
          handler: createAuthMiddleware(async (ctx) => {
            const alerts = Alerts.safeParse(ctx.body?.alerts)
            const here = alerts.success ? await signedInHere(ctx) : null
            if (here !== null && alerts.success) await endAlertsHere(here, alerts.data)
          }),
        },
        {
          // Better Auth's own answer about a session asks nothing about its passkey, so a sign-in whose
          // passkey has ended is deleted first and the answer is nobody. Over HTTP only: server code
          // asks through `getAccess`.
          matcher: (ctx) => ctx.request !== undefined && ctx.path === '/get-session',
          handler: createAuthMiddleware(async (ctx) => {
            const { name } = ctx.context.authCookies.sessionToken
            const token = await ctx.getSignedCookie(name, ctx.context.secret)
            if (!token) return
            const [session] = await getAuthDb()
              .select({ id: authSession.id, userId: authSession.userId })
              .from(authSession)
              .where(eq(authSession.token, token))
            if (session === undefined) return
            if (keyHolds(await accountOf(session.userId, session.id))) return
            await ctx.context.internalAdapter.deleteSession(token)
          }),
        },
      ],
    },
    // By network, and a whole club shares one: a code is typed once per phone and its guesses are also
    // counted on their own. Signing in has nothing to guess, and guests are on the same Wi-Fi: its limit
    // is wide, so that nobody among them can keep a whole team from signing in.
    rateLimit: [
      {
        pathMatcher: (path: string) =>
          path === PATHS.code || path === PATHS.save || path === PATHS.make || path === PATHS.add,
        window: 60,
        max: 10,
      },
      {
        pathMatcher: (path: string) =>
          path === PATHS.options ||
          path === PATHS.verify ||
          path === PATHS.mine ||
          path === PATHS.remove ||
          path === PATHS.alerts,
        window: 60,
        max: 300,
      },
    ],
  } satisfies BetterAuthPlugin
}
