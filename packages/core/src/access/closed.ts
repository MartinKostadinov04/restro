// What somebody holds and may do, as closed types (the permissions plan, §3): they answer
// questions and never show a set of names, so part of a menu, a limit or a region can come later
// without touching every caller.
//
// - `Held` is what a person's roles contain, uncut. Power over other people always compares it.
// - `Access` is what they may do right now: `Held`, cut by the venue's modules and by how they
//   signed in (a shared tablet adds its own short list). Everything else asks it.
// - `Can<'key'>` is the proof a passed check returns, and nothing else does.
// - `Authority` is what a writer asks when only it can work out what a change needs, and `Signed`
//   is the answer: who the rows of the change carry. The writer writes nothing without it.
//
// The makers are for `core/service/access` only, which reads the roles they are made from
// (dependency-cruiser: `access-makers-only-from-access`); `index.ts` exports none of them, and the
// classes as types alone. Nothing here reads anything: no I/O.

import type { VenueModules } from '../modules'
import { ACTION_SIGN_IN, type ActionName, type KeyOfAction } from './action-sign-in'
import { type SignInLevel, signInReaches } from './entry'
import {
  isPermissionKey,
  type OrgKey,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
} from './list'
import { type PersonWayIn, TELEGRAM_PERMISSIONS, WAYS_IN, type WayInRow } from './ways-in'

/**
 * Where a question is asked: a venue, or null for the whole organisation. A permission of the
 * whole organisation asked at a venue, or the other way round, does not compile.
 */
export type Where<K extends PermissionKey> = K extends OrgKey
  ? { readonly venueId: null }
  : { readonly venueId: string }

/** One thing an action needs. An action that needs several has a list of these. */
export type Need = {
  [K in PermissionKey]: { readonly key: K } & Where<K>
}[PermissionKey]

/** Who acts: what every row a checked write leaves behind carries. */
export type Who =
  /** `staffMemberId` is null on a tablet with nobody named, and for an account with no entry in the team. */
  | {
      readonly kind: 'person'
      readonly staffMemberId: string | null
      readonly userId: string | null
    }
  /** A person of Restro's own team. */
  | { readonly kind: 'restro'; readonly userId: string }
  /** One of Restro's own jobs, with the reason it may write: there is no person to ask. */
  | { readonly kind: 'system'; readonly reason: SystemReason }

/**
 * Why the system writes. Closed: a new reason is a line here.
 *
 * - `sync`: what the jobs of a POS connection write: the catalogue read from the POS, its pictures
 *   and what follows from them, what a check of the connection found, and their own job runs.
 * - `catalogue_upload`: a catalogue file Restro's team uploaded, read by the worker. Whoever uploaded
 *   it was asked when it was queued.
 * - `stock`: the POS's stock marks, set and lapsed.
 * - `floor`: the floor read from the POS: its places, bars and what was read of each table.
 * - `upkeep`: Restro's own housekeeping of what is stored, such as sealing old table codes and
 *   ending job runs that stopped half way.
 * - `purge`: the job runs of erasing deleted venues, opened and ended, and nothing else. The erasing
 *   itself goes through its own database role (D83), never through a proof.
 * - `publish`: the queued publish of one menu. Whoever tapped it was asked when it was queued; an
 *   automatic one is Restro's own.
 * - `telegram`: a Telegram group linked with a signed link, or the bot removed from it. Whoever made
 *   the link was asked then. It opens the group's one field of the venue's settings and nothing else.
 * - `seed`: seed and demo scripts and tests, never the app or the worker
 *   (`seed-authority-only-from-tests-and-seeds`).
 */
export type SystemReason =
  | 'sync'
  | 'catalogue_upload'
  | 'stock'
  | 'floor'
  | 'upkeep'
  | 'purge'
  | 'publish'
  | 'telegram'
  | 'seed'

/** One role a person has, and where. */
export type HeldRole =
  /** Always for the whole organisation, and always everything a club can hold. */
  | { readonly kind: 'owner'; readonly venueId: null }
  | { readonly kind: 'admin'; readonly venueId: null; readonly keys: readonly string[] }
  | {
      /** Null for a role the club made. */
      readonly kind: 'venue_owner' | 'manager' | 'staff' | null
      /** Null when it is held for the whole organisation. */
      readonly venueId: string | null
      /** As stored: a key the list doesn't know, a retired one or one of Restro's grants nothing. */
      readonly keys: readonly string[]
    }

/** Only this file has it, so a class reached through one of its objects still can't make another. */
const MAKER = Symbol('access')

function onlyFromHere(token: symbol): void {
  if (token !== MAKER) throw new Error('access: only a passed check makes this')
}

type Keys = ReadonlySet<PermissionKey>

const NOTHING: Keys = new Set()

function clubKeys(): Keys {
  return new Set(PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro'))
}

function subset(part: Keys, ...wholes: Keys[]): boolean {
  for (const key of part) if (!wholes.some((whole) => whole.has(key))) return false
  return true
}

/** What a person's roles contain, before modules and sign-in. */
export class Held {
  readonly #tenantId: string
  readonly #everywhere: Keys
  /** Every venue of the organisation, with what is held only there. */
  readonly #at: ReadonlyMap<string, Keys>

  constructor(
    token: symbol,
    tenantId: string,
    everywhere: Keys,
    venues: ReadonlyMap<string, Keys>,
  ) {
    onlyFromHere(token)
    this.#tenantId = tenantId
    this.#everywhere = everywhere
    this.#at = venues
    Object.freeze(this)
  }

  /** True when a role of theirs has it at that place. A venue of another organisation: no. */
  holds<K extends PermissionKey>(key: K, where: Where<K>): boolean {
    if (!isPermissionKey(key)) return false
    if (PERMISSION_LIST[key].place === 'org') {
      return where.venueId === null && this.#everywhere.has(key)
    }
    if (where.venueId === null) return false
    const here = this.#at.get(where.venueId)
    return here !== undefined && (this.#everywhere.has(key) || here.has(key))
  }

  /** True when a role of theirs has it for the whole organisation, so at any venue it ever has. */
  holdsEverywhere(key: PermissionKey): boolean {
    return isPermissionKey(key) && this.#everywhere.has(key)
  }

  /**
   * True when they hold everything `other` does, at every place. What `other` holds for the whole
   * organisation has to be held for the whole organisation: at each venue there is today is not
   * enough, or the next venue opened would break it.
   */
  covers(other: Held): boolean {
    if (other.#tenantId !== this.#tenantId) return false
    if (!subset(other.#everywhere, this.#everywhere)) return false
    for (const [venueId, keys] of other.#at) {
      if (!subset(keys, this.#everywhere, this.#at.get(venueId) ?? NOTHING)) return false
    }
    return true
  }
}

export interface HeldInput {
  readonly tenantId: string
  /** Every venue of the organisation. A role at a venue that isn't here counts for nothing. */
  readonly venueIds: readonly string[]
  readonly roles: readonly HeldRole[]
}

export function makeHeld({ tenantId, venueIds, roles }: HeldInput): Held {
  const everywhere = new Set<PermissionKey>()
  const at = new Map(venueIds.map((venueId) => [venueId, new Set<PermissionKey>()]))
  for (const role of roles) {
    if (role.kind === 'owner') {
      // Read from the database, so the type alone is no proof of the place.
      if (role.venueId === null) for (const key of clubKeys()) everywhere.add(key)
      continue
    }
    for (const key of role.keys) {
      if (!isPermissionKey(key)) continue
      const { place } = PERMISSION_LIST[key]
      if (place === 'restro') continue
      if (role.venueId === null) everywhere.add(key)
      else if (place === 'venue') at.get(role.venueId)?.add(key)
    }
  }
  return new Held(MAKER, tenantId, everywhere, at)
}

/** Restro's team at one organisation: everything, its own permissions included. */
export function makeRestroHeld(input: Omit<HeldInput, 'roles'>): Held {
  const at = new Map(input.venueIds.map((venueId) => [venueId, NOTHING]))
  return new Held(MAKER, input.tenantId, new Set(PERMISSION_KEYS), at)
}

/** The proof that a check for this permission passed, at this place, for this person. */
export class Can<K extends PermissionKey> {
  readonly #passed = true
  readonly key: K
  readonly tenantId: string
  /** Null for a permission of the whole organisation. */
  readonly venueId: string | null
  readonly who: Who

  constructor(token: symbol, key: K, tenantId: string, venueId: string | null, who: Who) {
    onlyFromHere(token)
    this.key = key
    this.tenantId = tenantId
    this.venueId = venueId
    this.who = who
    Object.freeze(this)
  }

  static isProof(value: unknown): value is Can<PermissionKey> {
    return typeof value === 'object' && value !== null && #passed in value && value.#passed
  }
}

/**
 * True when `can` really came from a passed check for `key` in this organisation at this place.
 * The compiler already asks for the right proof; a writer asks this too, with the venue of the row
 * it loaded, because a proof for one venue says nothing about another.
 */
export function proves<K extends PermissionKey>(
  can: unknown,
  key: K,
  where: Where<K> & { readonly tenantId: string },
): can is Can<K> {
  return (
    Can.isProof(can) &&
    can.key === key &&
    can.tenantId === where.tenantId &&
    can.venueId === where.venueId
  )
}

/** Whether they hold it there, by a sign-in of at least that level. */
type Allows = (key: PermissionKey, venueId: string | null, signIn: SignInLevel) => boolean

/** What somebody may do right now. */
export class Access {
  readonly #tenantId: string
  readonly #venues: ReadonlyMap<string, VenueModules>
  readonly #allows: Allows
  readonly #who: Who | null

  constructor(
    token: symbol,
    tenantId: string,
    venues: ReadonlyMap<string, VenueModules>,
    who: Who | null,
    allows: Allows,
  ) {
    onlyFromHere(token)
    this.#tenantId = tenantId
    this.#venues = venues
    this.#who = who
    this.#allows = allows
    Object.freeze(this)
  }

  /** Who it is about; null for somebody who may do nothing. */
  get who(): Who | null {
    return this.#who
  }

  /** True when they may do it there, now. */
  holds<K extends PermissionKey>(key: K, where: Where<K>): boolean {
    return this.#may(key, where.venueId)
  }

  /** True when they may do every one of them. Nothing asked is not a yes. */
  holdsAll(needs: readonly Need[]): boolean {
    return needs.length > 0 && needs.every((need) => this.#may(need.key, need.venueId))
  }

  /** True when they may do everything `other` may, at every place. */
  covers(other: Access): boolean {
    if (other.#tenantId !== this.#tenantId) return false
    const places = [null, ...other.#venues.keys()]
    return places.every((venueId) =>
      PERMISSION_KEYS.every((key) => !other.#may(key, venueId) || this.#may(key, venueId)),
    )
  }

  /** The proof that they may, or null. */
  check<K extends PermissionKey>(key: K, where: Where<K>): Can<K> | null {
    if (this.#who === null || !this.#may(key, where.venueId)) return null
    return new Can(MAKER, key, this.#tenantId, where.venueId, this.#who)
  }

  /**
   * True when they may do an action whose sign-in level is its own (`action-sign-in.ts`). It gives no
   * proof: one would pass for every action of the permission.
   */
  mayDo<A extends ActionName>(action: A, where: Where<KeyOfAction<A>>): boolean {
    if (this.#who === null || !Object.hasOwn(ACTION_SIGN_IN, action)) return false
    const { key, signIn } = ACTION_SIGN_IN[action]
    return this.#may(key, where.venueId, signIn)
  }

  /**
   * True when what they hold there includes it, whether or not its module is on and however long ago
   * they entered their password. A tablet still reaches no more than a tap or a PIN does. For whom
   * something is meant (an alert and its Done), never to allow an action.
   */
  inRole<K extends PermissionKey>(key: K, where: Where<K>): boolean {
    if (!isPermissionKey(key)) return false
    const { venueId } = where
    const { place, signIn } = PERMISSION_LIST[key]
    if ((place === 'org') !== (venueId === null)) return false
    if (venueId !== null && !this.#venues.has(venueId)) return false
    return this.#allows(key, venueId, signIn === 'fresh' ? 'own' : signIn)
  }

  #may(key: PermissionKey, venueId: string | null, asked?: SignInLevel): boolean {
    if (!isPermissionKey(key)) return false
    const { place, module, signIn } = PERMISSION_LIST[key]
    if ((place === 'org') !== (venueId === null)) return false
    if (venueId !== null) {
      const modules = this.#venues.get(venueId)
      if (modules === undefined || (module !== null && !modules[module])) return false
    }
    return this.#allows(key, venueId, asked ?? signIn)
  }
}

export interface AccessVenue {
  readonly venueId: string
  /** Which modules it has on. */
  readonly modules: VenueModules
}

interface AccessPlace {
  readonly tenantId: string
  /** Every venue of the organisation. */
  readonly venues: readonly AccessVenue[]
}

export interface AccessInput extends AccessPlace {
  /**
   * A shared tablet only: what the venue has put on one tap for the action being asked (D141), which
   * the tablet may therefore do with nobody named.
   */
  readonly onOneTap?: ReadonlySet<PermissionKey> | undefined
  readonly roles: readonly HeldRole[]
  readonly wayIn: PersonWayIn
  readonly who: Extract<Who, { kind: 'person' }>
}

function modulesByVenue(venues: readonly AccessVenue[]): ReadonlyMap<string, VenueModules> {
  return new Map(venues.map(({ venueId, modules }) => [venueId, modules]))
}

/** What a person of the club may do, by their roles and how they reached us. */
export function makeAccess(input: AccessInput): Access {
  const { tenantId, venues, wayIn } = input
  const venueIds = venues.map(({ venueId }) => venueId)
  // A PIN never carries the Owner or Admin role, only the person's other roles.
  const roles =
    wayIn.way === 'tablet_pin'
      ? input.roles.filter(({ kind }) => kind !== 'owner' && kind !== 'admin')
      : input.roles
  const held = makeHeld({ tenantId, venueIds, roles })
  const holds = (key: PermissionKey, venueId: string | null) =>
    held.holds(key, { venueId } as Where<PermissionKey>)
  const onTablet: Keys = new Set('keys' in wayIn ? wayIn.keys.filter(isPermissionKey) : [])
  const byTelegram: Keys = new Set(TELEGRAM_PERMISSIONS)

  const { signIn, reach }: Partial<WayInRow> = WAYS_IN[wayIn.way] ?? {}
  const level = wayIn.way === 'session' && wayIn.fresh ? 'fresh' : signIn
  /** Their roles hold it, and how they signed in is strong enough for it. */
  const byRole: Allows = (key, venueId, asked) =>
    holds(key, venueId) &&
    (level === 'not_asked' ||
      (level !== undefined && level !== null && signInReaches(level, asked)))
  const byTablet = (key: PermissionKey, asked: SignInLevel) =>
    (onTablet.has(key) && signInReaches('tap', asked)) || (input.onOneTap?.has(key) ?? false)
  // A tablet belongs to one venue and answers only there.
  const atTablet = (venueId: string | null) => 'venueId' in wayIn && venueId === wayIn.venueId

  const allows: Allows = (key, venueId, asked) => {
    switch (reach) {
      case 'roles':
        return byRole(key, venueId, asked)
      case 'tablet_list':
        return atTablet(venueId) && byTablet(key, asked)
      case 'roles_and_tablet_list':
        return atTablet(venueId) && (byTablet(key, asked) || byRole(key, venueId, asked))
      case 'alert_answer':
        return byTelegram.has(key) && byRole(key, venueId, asked)
      default:
        // A way in that no person of the club has, or that is not on the list: refused.
        return false
    }
  }
  return new Access(MAKER, tenantId, modulesByVenue(venues), input.who, allows)
}

export interface RestroAccessInput extends AccessPlace {
  /** Confirmed in the last 15 minutes. */
  readonly fresh: boolean
  readonly userId: string
}

/** What Restro's team may do at one organisation: everything its modules allow. */
export function makeRestroAccess({ tenantId, venues, fresh, userId }: RestroAccessInput): Access {
  const given = fresh ? 'fresh' : 'own'
  return new Access(
    MAKER,
    tenantId,
    modulesByVenue(venues),
    { kind: 'restro', userId },
    (_key, _venueId, asked) => signInReaches(given, asked),
  )
}

/** A guest, the system or a POS integration: nothing. */
export function makeNoAccess(tenantId: string): Access {
  return new Access(MAKER, tenantId, new Map(), null, () => false)
}

/**
 * What an authority may be used for. `edit` asks the permission of each change; the next three are
 * the bulk writers, each with a permission of its own, and core limits what each may write.
 * `sign_up` makes a new organisation, where nobody holds anything yet (`sign-up.ts`). The others
 * are Restro's own jobs, named as their reasons are: no person has one, and only the writers of that
 * job take it.
 */
export type Purpose = 'edit' | 'fill' | 'fill_undo' | 'copy' | 'sign_up' | JobPurpose

/** The purposes only a job has. */
export type JobPurpose = Extract<
  SystemReason,
  'floor' | 'upkeep' | 'purge' | 'publish' | 'telegram'
>

/** What a change set says about itself. */
export interface Stated {
  readonly tenantId: string
  readonly source: string
  readonly actor: string
}

/** One thing a change needs: any one of these is enough. Nearly always there is only one. */
export type AnyOf = readonly Need[]

/** A passed check: the author every row of the change carries. Only a check makes one. */
export class Signed {
  readonly #who: Who
  readonly tenantId: string
  readonly source: string
  readonly actor: string

  constructor(token: symbol, stated: Stated, who: Who) {
    onlyFromHere(token)
    this.tenantId = stated.tenantId
    this.source = stated.source
    this.actor = stated.actor
    this.#who = who
    Object.freeze(this)
  }

  /** Who the check passed for. */
  get who(): Who {
    return this.#who
  }
}

export interface AuthorityInput<P extends Purpose> {
  readonly purpose: P
  readonly tenantId: string
  /** The venue the caller works at; null for the system and for the organisation's own Styles. */
  readonly venueId: string | null
  /** A copy: the venue the menu is copied from. */
  readonly fromVenueId?: string | null
  /** True for the source and author this authority may write under. */
  readonly signs: (source: string, actor: string) => boolean
  /** Who a write under it is recorded as; left out where nothing is recorded under it. */
  readonly author?: string | undefined
  /**
   * Reads what the person may do, inside the writer's own transaction (`unknown` here: this folder
   * knows no database). A system reason has nobody to ask.
   */
  readonly asks:
    | { readonly access: (tx: unknown) => Promise<Access> }
    | { readonly reason: SystemReason }
}

/**
 * Handed to a writer that alone can tell what a change needs, because that follows from the old
 * values and the new ones. It names who acts: a person, Restro's team, or the system with a reason.
 */
export class Authority<P extends Purpose = Purpose> {
  readonly #input: AuthorityInput<P>
  /** The one organisation it is for: a writer opens its transaction there and nowhere else. */
  readonly tenantId: string
  readonly purpose: P
  readonly venueId: string | null
  readonly fromVenueId: string | null
  /**
   * Who a write under it is recorded as, for a writer that stores who made a decision and has no
   * change set to sign: it takes the name from here, never from its caller. Null: it records nobody.
   */
  readonly author: string | null

  constructor(token: symbol, input: AuthorityInput<P>) {
    onlyFromHere(token)
    this.#input = input
    this.tenantId = input.tenantId
    this.purpose = input.purpose
    this.venueId = input.venueId
    this.fromVenueId = input.fromVenueId ?? null
    this.author = input.author ?? null
    Object.freeze(this)
  }

  /** True when there is nobody to ask: what a change needs isn't worked out for the system. */
  get isSystem(): boolean {
    return 'reason' in this.#input.asks
  }

  /** True when the change set is this organisation's and its stated source and author are ours. */
  signs(stated: Stated): boolean {
    const { tenantId, signs } = this.#input
    return stated.tenantId === tenantId && signs(stated.source, stated.actor)
  }

  /**
   * The one check: every entry of `needs` must be held (any one permission inside it), and the
   * change must state this author. Null when anything is missing; a person who asks nothing gets
   * null too. Restro's team holds everything, so its people pass the same way.
   */
  async check(tx: unknown, stated: Stated, needs: readonly AnyOf[]): Promise<Signed | null> {
    if (!this.signs(stated)) return null
    const { asks } = this.#input
    if ('reason' in asks) return new Signed(MAKER, stated, { kind: 'system', reason: asks.reason })
    if (needs.length === 0) return null
    const access = await asks.access(tx)
    const who = access.who
    const held = needs.every((anyOf) => anyOf.some((need) => access.holdsAll([need])))
    return held && who !== null ? new Signed(MAKER, stated, who) : null
  }

  /**
   * The check of a writer that always needs the same one permission: `where` is the venue of the row
   * it loaded and locked, never the one its caller named. Null when they may not, and when they work
   * at another venue. A job may not either, whatever its reason: only `seed` passes, which no app or
   * worker code has.
   */
  async can<K extends PermissionKey>(tx: unknown, key: K, where: Where<K>): Promise<Can<K> | null> {
    if (this.purpose !== 'edit') return null
    if (this.venueId !== null && this.venueId !== where.venueId) return null
    const { asks } = this.#input
    if ('access' in asks) return (await asks.access(tx)).check(key, where)
    if (asks.reason !== 'seed') return null
    return new Can(MAKER, key, this.tenantId, where.venueId, { kind: 'system', reason: 'seed' })
  }

  /**
   * The same check for an action whose sign-in level is its own (`action-sign-in.ts`). A yes is no
   * proof and opens nothing else.
   */
  async mayDo<A extends ActionName>(
    tx: unknown,
    action: A,
    where: Where<KeyOfAction<A>>,
  ): Promise<boolean> {
    if (this.purpose !== 'edit') return false
    if (this.venueId !== null && this.venueId !== where.venueId) return false
    const { asks } = this.#input
    return 'access' in asks ? (await asks.access(tx)).mayDo(action, where) : asks.reason === 'seed'
  }

  /** The check of a writer only one of Restro's jobs may use, at the venue of the row it loaded. */
  isJob(purpose: JobPurpose, venueId: string | null): boolean {
    const { asks } = this.#input
    return (
      this.purpose === purpose &&
      'reason' in asks &&
      (asks.reason === purpose || asks.reason === 'seed') &&
      (this.venueId === null || this.venueId === venueId)
    )
  }
}

/**
 * The proof of a command the service engine has just checked, inside its own transaction, for the
 * writers it calls. Not a check: `core/service/access` alone hands it on (`passed.ts`).
 */
export function passedCan<K extends PermissionKey>(
  key: K,
  where: Where<K> & { readonly tenantId: string },
  who: Who,
): Can<K> {
  return new Can(MAKER, key, where.tenantId, where.venueId, who)
}

export function makeAuthority<P extends Purpose>(input: AuthorityInput<P>): Authority<P> {
  return new Authority(MAKER, input)
}
