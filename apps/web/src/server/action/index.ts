// The one way to make a server action or a route handler (the permissions plan, §9): it names the
// permission it needs, or says in writing why anybody may call it. The wrapper reads the input,
// finds who asks, reads what they may do, and hands the work a proof that the check passed.
//
//   export const renameAction = action(
//     { permission: 'owner.rename', input: Rename, refused, event: 'rename_failed' },
//     async ({ input, can, person, actor }) => { … },
//   )
//
// An action that isn't made this way fails `made.test.ts`, unless it is on the list of those not
// moved yet (`not-moved.json`), which only shrinks. The wrapper changes no answer: `refused` turns
// the reasons into what the screen already knows, and today's checks stay behind it until each
// area moves (§7).
import type { Access, ActionName, Can, OrgKey, PermissionKey, Where } from '@restro/core'
import {
  type PinFallAction,
  type PinIdentity,
  readStanding,
  type ServiceActor,
  type WhyNot,
} from '@restro/core/service'
import type { z } from 'zod'

import { getPool } from '../db'
import { logError } from '../log'
import { getAccess, type Organization, requireTenant, type SignedIn } from '../session'
import { signedInActor } from '../staff/acting'
import { identifyAtSharedDevice, personAtSharedDevice } from '../staff/service'

/** One reason the work did not run, or did not end. */
export type Refusal =
  | WhyNot
  /** The input doesn't fit its schema. */
  | 'invalid'
  /** A route only: nobody is signed in, or they work in no organisation. An action redirects. */
  | 'not_signed_in'
  /** The screen was drawn in another organisation than the one they are in now. */
  | 'other_organization'
  /** The PIN typed with this action names nobody here (`pin`). */
  | Extract<PinIdentity, { readonly ok: false }>['code']
  /** Something broke, and is logged under `event`. */
  | 'failed'

/** What a refusal says beside its reasons. */
export interface RefusalDetail {
  /** For `device_waiting`: how long the device waits before the next PIN. */
  readonly retryAfterSeconds?: number
}

/** The signed-in person and the organisation they are in. */
export type Person = SignedIn & { readonly organization: Organization }

/** What the work gets once the check has passed. */
export interface Allowed<K extends PermissionKey, Input> {
  readonly input: Input
  /** The proof, for the core's writers. */
  readonly can: Can<K>
  /**
   * What else they may do, from the same read: a proof of what the named permission needs, for a
   * read that asks for it.
   */
  readonly access: Access
  readonly person: Person
  readonly actor: ServiceActor
  /** Whom the PIN named on a shared tablet; null where a person acts from their own session. */
  readonly named: string | null
}

/** Where the permission is asked: a venue the input names, or the organisation they are in. */
type Place<K extends PermissionKey, Input> = K extends OrgKey
  ? {
      /** The organisation the screen was drawn in, where it sends one. */
      readonly organization?: (input: Input) => string
    }
  : { readonly venue: (input: Input) => string }

interface Named<K extends PermissionKey, Schema extends z.ZodType, Refused> {
  readonly permission: K
  /**
   * An action of this permission with a sign-in level of its own (core's `ACTION_SIGN_IN`):
   * bringing a venue back asks less than deleting it. The door asks it by name, which makes no
   * proof: the work has no `can`.
   */
  readonly act?: ActionName | undefined
  /**
   * Another permission that lets them in too, where which of the two is needed depends on the row:
   * the work asks for the right one with it in hand. Then `can` proves the one they hold.
   */
  readonly alternative?: PermissionKey | undefined
  /**
   * A reservation action the venue may move between a tap and a PIN (D141): where it is on one
   * tap, a shared tablet may do it with nobody named.
   */
  readonly movable?: ((input: z.output<Schema>) => PinFallAction) | undefined
  readonly input: Schema
  /** What the caller gets instead, from every reason that stands in the way. */
  readonly refused: (
    why: readonly Refusal[],
    detail?: RefusalDetail,
    /** With `venue_missing`: the venue asked at, so a deleted one can have words of its own. */
    venueId?: string,
  ) => Refused
  /** The event a failure is logged under. */
  readonly event: string
  /**
   * On a shared tablet, whoever last typed their PIN acts. Without it the tablet's own account
   * does, which holds only the tablet's fixed list.
   */
  readonly pinPerson?: true | undefined
  /**
   * The PIN typed with this very action on a shared tablet: the person it names acts, and the
   * permission is asked of them. Beside `pinPerson`, a remembered person who may not is asked for
   * a PIN (`pin_required`), so whoever may can type theirs.
   */
  readonly pin?: ((input: z.output<Schema>) => string | undefined) | undefined
}

/** A permission, and how its refusals are said. */
export type PermissionAction<K extends PermissionKey, Schema extends z.ZodType, Refused> = Named<
  K,
  Schema,
  Refused
> &
  Place<K, z.output<Schema>>

/** A route's, which also says how the input is read from the request. */
export type PermissionRoute<
  K extends PermissionKey,
  Schema extends z.ZodType,
  Params,
> = PermissionAction<K, Schema, Response> & {
  /** Reads the input for the schema. A `Response` is the answer, before any permission is read. */
  readonly read: (request: Request, params: Params) => unknown
}

/** Why anybody may call it, signed in or not. */
export interface Public {
  readonly public: string
}

/** What an action or a route said of itself when it was made. */
export type Declaration = Public | PermissionAction<PermissionKey, z.ZodType, unknown>

const declarations = new WeakMap<object, Declaration>()

/** What `made` said of itself, or undefined where it wasn't made by `action` or `route`. */
export function declarationOf(made: object): Declaration | undefined {
  return declarations.get(made)
}

function declared<Made extends object>(made: Made, declaration: unknown): Made {
  declarations.set(made, declaration as Declaration)
  return made
}

function open<Made extends object>(made: Made, { public: reason }: Public): Made {
  if (reason.trim() === '') throw new Error('Write the reason why anybody may call this')
  return declared(made, { public: reason })
}

/** redirect() and notFound() are control flow, not failures. */
const isControlFlow = (error: unknown) => error instanceof Error && 'digest' in error

/** Checks the permission for this person, and runs the work or says everything in its way. */
async function check<K extends PermissionKey, Schema extends z.ZodType, Refused, Answer>(
  spec: PermissionAction<K, Schema, Refused>,
  person: Person,
  input: z.output<Schema>,
  work: (allowed: Allowed<K, z.output<Schema>>) => Promise<Answer>,
): Promise<Answer | Refused> {
  const place = spec as {
    readonly venue?: (input: unknown) => string
    readonly organization?: (input: unknown) => string
  }
  const tenantId = person.organization.id
  const drawnIn = place.organization?.(input)
  if (drawnIn !== undefined && drawnIn !== tenantId) return spec.refused(['other_organization'])
  const venueId = place.venue?.(input) ?? null
  const { sessionId, signedInAt } = person
  const pin = spec.pin?.(input)
  const typed =
    pin === undefined || venueId === null
      ? null
      : await identifyAtSharedDevice({ tenantId, venueId, userId: person.user.id, sessionId, pin })
  if (typed !== null && !typed.ok) {
    return typed.code === 'device_waiting'
      ? spec.refused([typed.code], { retryAfterSeconds: typed.retryAfterSeconds })
      : spec.refused([typed.code])
  }
  const remembered =
    typed === null && spec.pinPerson === true && venueId !== null
      ? await personAtSharedDevice({ tenantId, venueId, sessionId })
      : null
  const named = typed ?? remembered
  const actor: ServiceActor =
    named === null
      ? await signedInActor({ tenantId, userId: person.user.id, sessionId })
      : { kind: 'staff', staffMemberId: named.staffMemberId, sessionId }
  const movable =
    spec.movable === undefined || venueId === null
      ? undefined
      : {
          venueId,
          action: spec.movable(input),
          keys: [spec.permission, ...(spec.alternative === undefined ? [] : [spec.alternative])],
        }
  const { access, whyNot } = await readStanding(getPool(), {
    tenantId,
    actor,
    signedInAt,
    ...(movable === undefined ? {} : { movable }),
  })
  const where = { venueId } as Where<K>
  const act = spec.act
  const can =
    act !== undefined
      ? null
      : (access.check(spec.permission, where) ??
        (spec.alternative === undefined
          ? null
          : (access.check(spec.alternative as K, where) as Can<K> | null)))
  if (act === undefined ? can === null : !access.mayDo(act, where)) {
    const asked = whyNot(spec.permission, where)
    // A named action asks its own sign-in, never the permission's password again.
    const why: readonly Refusal[] =
      act === undefined ? asked : asked.filter((one) => one !== 'sign_in_again')
    const another = remembered !== null && spec.pin !== undefined && why.includes('not_allowed')
    const reasons: readonly Refusal[] = another ? [...why, 'pin_required'] : why
    const unknown = venueId !== null && reasons.includes('venue_missing')
    return unknown ? spec.refused(reasons, undefined, venueId) : spec.refused(reasons)
  }
  return work({
    input,
    get can(): Can<K> {
      if (can === null) throw new Error('an action asked by name has no proof')
      return can
    },
    access,
    person,
    actor,
    named: named?.name ?? null,
  })
}

async function answering<Answer, Refused>(
  spec: { readonly refused: (why: readonly Refusal[]) => Refused; readonly event: string },
  answer: () => Promise<Answer>,
): Promise<Answer | Refused> {
  try {
    return await answer()
  } catch (error) {
    if (isControlFlow(error)) throw error
    logError(spec.event, error)
    return spec.refused(['failed'])
  }
}

/** Makes a server action. */
export function action<Args extends unknown[], Answer>(
  spec: Public,
  work: (...args: Args) => Promise<Answer>,
): (...args: Args) => Promise<Answer>
export function action<K extends PermissionKey, Schema extends z.ZodType, Refused, Answer>(
  spec: PermissionAction<K, Schema, Refused>,
  work: (allowed: Allowed<K, z.output<Schema>>) => Promise<Answer>,
): (input: unknown) => Promise<Answer | Refused>
export function action(
  spec: Public | PermissionAction<PermissionKey, z.ZodType, unknown>,
  work: (...args: never[]) => Promise<unknown>,
) {
  if ('public' in spec) return open(work, spec)
  const permitted = work as (allowed: Allowed<PermissionKey, unknown>) => Promise<unknown>
  return declared(async (input: unknown) => {
    const parsed = spec.input.safeParse(input)
    if (!parsed.success) return spec.refused(['invalid'])
    return answering(spec, async () => check(spec, await requireTenant(), parsed.data, permitted))
  }, spec)
}

/** What Next.js hands a route handler beside the request. */
interface RouteContext<Params> {
  readonly params: Promise<Params>
}

/** Makes a route handler. Who asks is found first, so a stranger learns nothing of the address. */
export function route<Args extends unknown[], Answer extends Response | Promise<Response>>(
  spec: Public,
  work: (...args: Args) => Answer,
): (...args: Args) => Answer
export function route<
  K extends PermissionKey,
  Schema extends z.ZodType,
  Params = Record<never, never>,
>(
  spec: PermissionRoute<K, Schema, Params>,
  work: (
    allowed: Allowed<K, z.output<Schema>> & { readonly request: Request },
  ) => Promise<Response>,
): (request: Request, context: RouteContext<Params>) => Promise<Response>
export function route(
  spec: Public | PermissionRoute<PermissionKey, z.ZodType, unknown>,
  work: (...args: never[]) => Response | Promise<Response>,
) {
  if ('public' in spec) return open(work, spec)
  const permitted = work as (
    allowed: Allowed<PermissionKey, unknown> & { readonly request: Request },
  ) => Promise<Response>
  return declared(
    (request: Request, context: RouteContext<unknown>) =>
      answering(spec, async () => {
        const person = await getAccess()
        if (person === null || person.organization === null) return spec.refused(['not_signed_in'])
        const { organization } = person
        const read = await spec.read(request, await context.params)
        if (read instanceof Response) return read
        const parsed = spec.input.safeParse(read)
        if (!parsed.success) return spec.refused(['invalid'])
        return check(spec, { ...person, organization }, parsed.data, (allowed) =>
          permitted({ ...allowed, request }),
        )
      }),
    spec,
  )
}
