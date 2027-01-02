// The questions the record asks: every server action (with the attack tests' own calls, each made
// inside the person's own venue instead of somebody else's), every route handler, every page and
// Telegram's Done, the one way in of a person that is not a browser's.
import { newId } from '@restro/core'
import { applyService, SERVICE_COMMANDS } from '@restro/core/service'

import { getAuth } from '../auth'
import { getPool } from '../db'
import { ATTACKS } from '../security/attack-table'
import type { SeededVenue } from '../security/tests/attack-world'
import { actorOfSignIn } from '../staff/acting'
import { paymentEvidenceAction } from '../tonight/payment-actions'
import { type Door, pages, routes, serverActions } from './doors'
import { shownIn } from './screen'
import type { Person } from './world'

/** The files of the record, one for each area. */
export const AREAS = [
  'menu',
  'design',
  'integrations',
  'tables',
  'tonight',
  'reservations',
  'songs',
  'people',
  'settings',
  'venues',
  'routes',
  'sign-in',
  'pages',
  'other-ways-in',
] as const
export type Area = (typeof AREAS)[number]

export interface Question {
  /** The door it asks at: an action's name, `GET /api/…`, or a page's address. */
  readonly name: string
  /** What is asked there, when the door is asked more than once. */
  readonly how?: string
  readonly area: Area
  /** Asked as the environment that takes prepayments (`fakes.ts`). */
  readonly takesPrepayments?: true
  /** Asked where no card payment is open: with one, everybody who may is refused alike. */
  readonly needsNoOpenPayment?: true
  call(person: Person): Promise<unknown>
}

/** Which area an action belongs to, by its file; the first that fits. */
const AREA_OF_FILE: readonly (readonly [RegExp, Area])[] = [
  [/^src\/server\/settings\/staff/, 'people'],
  [/^src\/music\/|^src\/server\/songs\/|^src\/server\/settings\/songs/, 'songs'],
  [/^src\/server\/reservations\/|^src\/server\/settings\/reservations/, 'reservations'],
  [/^src\/server\/settings\//, 'settings'],
  [/^src\/server\/tonight\//, 'tonight'],
  [/^src\/server\/tables\//, 'tables'],
  [/^src\/server\/design\//, 'design'],
  [/^src\/server\/integration\/|^src\/connectors\//, 'integrations'],
  [
    /^src\/composer\/|^src\/server\/(composer|fill|item-sheet|publish)\/|^src\/server\/menus-actions/,
    'menu',
  ],
  [/^src\/(i18n|server)\/[\w-]+\.ts$/, 'venues'],
]

export function areaOf(file: string): Area {
  const found = AREA_OF_FILE.find(([pattern]) => pattern.test(file))?.[1]
  if (found === undefined) throw new Error(`the record has no area for the actions of ${file}`)
  return found
}

/** The attack tests speak of a victim; the record asks inside the person's own venue. */
const plainly = (how: string) =>
  how.replace(/the victim's venue|the victim's|the victim/g, 'the venue').replace(/\s+/g, ' ')

/** Refused to everybody alike where the platform takes no prepayments, so asked where it does. */
const BEHIND_PREPAYMENTS: ReadonlySet<string> = new Set([
  'saveOnlinePrepaymentAction',
  'savePrepaymentOffBillAction',
  'sendPaymentLinkAction',
])

function actionQuestions(): Question[] {
  const files = new Map(serverActions().map(({ name, file }) => [name, file]))
  return ATTACKS.map((entry): Question => {
    const file = files.get(entry.action)
    if (file === undefined) throw new Error(`no server action is called ${entry.action}`)
    return {
      name: entry.action,
      ...(entry.how === undefined ? {} : { how: plainly(entry.how) }),
      area: areaOf(file),
      ...(BEHIND_PREPAYMENTS.has(entry.action) ? { takesPrepayments: true as const } : {}),
      ...(entry.needsNoOpenPayment === true ? { needsNoOpenPayment: true as const } : {}),
      call: async (person) =>
        // A payment's evidence is read by PIN at a tablet: each person types their own.
        entry.action === 'paymentEvidenceAction'
          ? paymentEvidenceAction({
              venueId: person.world.venues[0].id,
              paymentId: person.world.venues[0].payment,
              ...(person.way.includes('tablet') ? { pin: person.pin } : {}),
            })
          : entry.call(person.world, person.world),
    }
  })
}

/** The module behind a door, loaded as the app loads it. */
export const load = (door: Door): Promise<unknown> =>
  import(/* @vite-ignore */ new URL(`../../../${door.file}`, import.meta.url).href)

/** An address nobody asked from before: how often one address asks is no part of the record. */
let addresses = 0
function newAddress(): string {
  addresses += 1
  return `10.${(addresses >> 8) & 255}.${addresses & 255}.1`
}

type Handler = (request: Request, context: { params: Promise<unknown> }) => Promise<Response>

const SAME_ORIGIN = { origin: 'http://localhost', host: 'localhost' }

/** What a door is asked that never reads who is signed in (a guest's, or a provider's). */
const NOTHING = {
  how: 'with nothing in it',
  params: { token: 'none', kind: 'none', path: ['none'] },
}

/**
 * What each route handler that reads who is signed in is asked: its query, its body and the
 * headers it reads.
 */
const ROUTE_CALLS: Readonly<
  Record<
    string,
    (
      venue: SeededVenue,
      person: Person,
    ) => { how?: string; query?: string; params?: object; init?: RequestInit }[]
  >
> = {
  'GET /api/venues/[venueId]/export': (venue) =>
    ['sent', 'log'].map((kind) => ({
      how: kind === 'sent' ? 'the sent orders' : 'the Log',
      query: `?kind=${kind}&from=${venue.night}&to=${venue.night}`,
      params: { venueId: venue.id },
    })),
  'GET /api/venues/[venueId]/night': (venue) => [
    { query: `?day=${venue.night}`, params: { venueId: venue.id } },
  ],
  // Each screen's "has anything changed" is a question of its own: who opens one may not open another.
  'GET /api/venues/[venueId]/changes': (venue) =>
    [
      ['Tonight', '?of=tonight'],
      ['Reservations', `?of=reservations&day=${venue.night}`],
      ['Alerts in Settings', '?of=alerts'],
    ].map(([how, query]) => ({ how, query, params: { venueId: venue.id } })),
  'GET /api/venues/[venueId]/publisher': (venue) => [{ params: { venueId: venue.id } }],
  'GET /api/tables/[tableId]/qr': (venue) => [
    { query: '?format=svg', params: { tableId: venue.table } },
  ],
  // A file that is no picture: 415 is the answer behind the door.
  'POST /api/assets': () => {
    const body = new FormData()
    body.set('file', new Blob([new Uint8Array(10)], { type: 'image/png' }), 'a.png')
    return [
      {
        how: 'a file that is no picture',
        init: { body, headers: SAME_ORIGIN },
      },
    ]
  },
  'GET /api/assets/file/[...key]': (_, person) => [
    {
      how: 'a file that is not there',
      params: { key: [person.world.tenantId, person.world.readyAsset, 'original'] },
    },
  ],
  'POST /api/integrations/test-catalogue': (venue, person) => [
    {
      how: 'an empty file',
      query: `?integrationId=${person.world.integration}&venueId=${venue.id}`,
      init: { body: '', headers: SAME_ORIGIN },
    },
  ],
}

async function askRoute(
  door: Door,
  person: Person,
  { query = '', params = {}, init = {} }: ReturnType<(typeof ROUTE_CALLS)[string]>[number],
): Promise<Response> {
  const [method = 'GET', address = ''] = door.name.split(' ')
  const module = (await load(door)) as Record<string, Handler>
  const headers = new Headers(init.headers)
  headers.set('cookie', person.cookie)
  headers.set('x-forwarded-for', newAddress())
  const request = new Request(`http://localhost${address}${query}`, {
    ...init,
    method,
    headers,
    ...(method === 'GET' ? {} : { body: init.body ?? '{}' }),
  })
  const handler = module[method]
  if (handler === undefined) throw new Error(`${door.file} has no ${method}`)
  return handler(request, { params: Promise.resolve(params) })
}

function routeQuestions(anybody: Person): Question[] {
  return routes()
    .filter((door) => !door.name.includes('/api/auth/'))
    .flatMap((door): Question[] => {
      const calls = ROUTE_CALLS[door.name] ?? (() => [NOTHING])
      return calls(anybody.world.venues[0], anybody).map((call, index) => ({
        name: door.name,
        ...(call.how === undefined ? {} : { how: call.how }),
        area: 'routes' as const,
        call: async (person) => {
          const own = calls(person.world.venues[0], person)[index] ?? call
          return askRoute(door, person, own)
        },
      }))
    })
}

/** What the phones' own endpoints are asked (#1280), in the right shape and with nothing true in it. */
const PASSKEY = { id: 'AA', rawId: 'AA', type: 'public-key' }
const PHONE_BODIES: Readonly<Record<string, object>> = {
  '/phone/code': { code: 'ABC-DEF-GHJ' },
  '/phone/save': {
    passkey: { ...PASSKEY, response: { clientDataJSON: 'AA', attestationObject: 'AA' } },
  },
  '/passkey/options': { for: 'confirm' },
  '/passkey/verify': {
    passkey: {
      ...PASSKEY,
      response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' },
    },
  },
  '/passkey/mine': {},
  '/passkey/new': {},
  '/passkey/add': {
    passkey: { ...PASSKEY, response: { clientDataJSON: 'AA', attestationObject: 'AA' } },
  },
  '/passkey/remove': { id: 'nobody-s' },
  '/alerts/mine': { alerts: 'https://push.example.test/nobody' },
}

/** Better Auth's own address: each of its endpoints, open or closed. */
function signInQuestions(): Question[] {
  const [door] = routes().filter(({ name }) => name.includes('/api/auth/'))
  if (door === undefined) throw new Error('no sign-in route')
  return Object.values(getAuth().api as Record<string, unknown>).flatMap((endpoint): Question[] => {
    const { path, options } = endpoint as { path?: string; options?: { method?: unknown } }
    if (typeof path !== 'string') return []
    const methods = [options?.method ?? 'GET'].flat() as string[]
    return methods.map((method) => ({
      name: `${method} /api/auth${path}`,
      area: 'sign-in' as const,
      call: async (person: Person) => {
        const module = (await load(door)) as Record<string, Handler>
        const request = new Request(`http://localhost:3000/api/auth${path}`, {
          method,
          headers: {
            cookie: person.cookie,
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            'x-forwarded-for': newAddress(),
          },
          ...(method === 'GET' ? {} : { body: JSON.stringify(PHONE_BODIES[path] ?? {}) }),
        })
        return module[method === 'GET' ? 'GET' : 'POST']?.(request, {
          params: Promise.resolve({}),
        })
      },
    }))
  })
}

type Page = (props: {
  params: Promise<object>
  searchParams: Promise<object>
  children: null
}) => unknown

function pageQuestions(): Question[] {
  return pages().map((door) => ({
    name: door.name,
    area: 'pages' as const,
    call: async (person) => {
      const { world } = person
      const [venue] = world.venues
      const module = (await load(door)) as { default: Page }
      const params = {
        venueId: venue.id,
        address: [world.tenantId, venue.id],
        ref: 'none',
      }
      return shownIn(
        await module.default({
          params: Promise.resolve(params),
          searchParams: Promise.resolve({}),
          children: null,
        }),
      )
    },
  }))
}

/** A person's way in that is not a browser: a press in Telegram, which the worker answers. */
function otherQuestions(): Question[] {
  return [
    {
      name: 'Done on an alert, pressed in Telegram',
      area: 'other-ways-in',
      call: async (person) => {
        if (person.userId === '') return { ok: false, error: 'no account' }
        const { result } = await applyService(
          getPool(),
          { type: 'alert.done', alertId: person.world.venues[0].alert } as never,
          {
            tenantId: person.world.tenantId,
            venueId: person.world.venues[0].id,
            origin: 'staff',
            // The worker names whoever pressed as an account, Restro's team too.
            actor: actorOfSignIn({ userId: person.userId, sessionId: 'telegram:1' }, false),
            via: 'telegram',
            jobId: newId('jb'),
          } as never,
        )
        return result.status === 'refused' ? { ok: false, code: result.code } : result
      },
    },
  ]
}

export function questions(anybody: Person): Question[] {
  return [
    ...actionQuestions(),
    ...routeQuestions(anybody),
    ...signInQuestions(),
    ...pageQuestions(),
    ...otherQuestions(),
  ]
}

/** What a command that names its permission of the new list asks, or null where it names none. */
function askedOf(d: Record<string, unknown>): string | null {
  if (typeof d.asksOf === 'function') return 'by what it changes'
  if (typeof d.asks === 'string') return d.asks
  if (typeof d.asks !== 'object' || d.asks === null) return null
  const { any, action } = d.asks as { any?: readonly string[]; action?: string }
  return action === undefined ? (any ?? []).join(' or ') : `the right to do ${action}`
}

/** One line for each command of the service engine: what it asks before it runs, as it is set. */
export function commandLines(): string[] {
  return Object.entries(SERVICE_COMMANDS)
    .map(([type, definition]) => {
      const d = definition as unknown as Record<string, unknown> & { origins: readonly string[] }
      const asked = askedOf(d)
      const asks =
        asked !== null
          ? asked
          : d.permission === null
            ? 'no permission'
            : typeof d.permissionOf === 'function'
              ? `${String(d.permission)}, or another by its content`
              : String(d.permission)
      const extra = [
        asked === null &&
        (Array.isArray(d.alsoPermittedBy) || typeof d.alsoPermittedBy === 'string')
          ? `or ${[d.alsoPermittedBy].flat().join(', ')}`
          : null,
        asked === null && Array.isArray(d.alsoNeeds) ? `and ${d.alsoNeeds.join(', ')}` : null,
        d.freshSignIn ? 'a fresh sign-in' : null,
        d.quickOnSharedDevice ? 'no PIN on a tablet' : null,
      ].filter((part) => part !== null)
      return `${type} | from ${d.origins.join(', ')} | ${[asks, ...extra].join('; ')}`
    })
    .sort()
}
