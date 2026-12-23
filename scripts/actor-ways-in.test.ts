import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { WAYS_IN, type WayInName } from '../packages/core/src/access'

// Every place that names who is acting has a way in from the closed list (the permissions plan §6;
// `packages/core/src/access/ways-in.ts`). A command can only name an actor in a few ways, and this
// reads the source for them: `{ kind: 'user', … }`, `actor.kind = 'user'`, the text `user:<id>`, and
// a plain `actor: 'system'`. It can't follow a kind that comes out of a variable of another name. A new place fails until it is listed below with how that somebody got in; one
// that is gone fails until its line is removed. Adding a line is a decision: if none of the ways in
// fits, the way in is new, and what it may do is Martin's.

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const ROOTS = ['apps/web/src', 'apps/web/app', 'apps/worker/src', 'packages/core/src']

/** Tests, the harnesses that drive Playwright, and what only tests import. */
const NOT_THE_APP =
  /\.test\.tsx?$|^apps\/worker\/src\/e2e\/|\/tests?\/|\/testing\/|^apps\/web\/src\/server\/access-record\//

const KINDS = ['guest', 'user', 'staff', 'operator', 'system', 'integration'] as const
type Kind = (typeof KINDS)[number]

/** The ways in an actor of each kind can have come by. */
const WAYS_OF: Record<Kind, readonly WayInName[]> = {
  user: ['session', 'tablet', 'telegram', 'set_for_later'],
  staff: ['tablet_pin'],
  operator: ['restro'],
  guest: ['guest'],
  system: ['system'],
  integration: ['integration'],
}

/**
 * A signed-in account's session: their own, or a shared tablet's. Which of the two, the session's
 * row says when the command runs.
 */
const SESSION = 'session/tablet'

/** The places, file by file, in the order they stand in the file. */
const PLACES: Record<string, readonly string[]> = {
  'apps/web/app/api/venues/[venueId]/export/route.ts': [SESSION],
  'apps/web/app/api/venues/[venueId]/night/route.ts': [SESSION],
  'apps/web/src/music/budget.ts': ['guest'],
  'apps/web/src/ordering/tonight-tab.tsx': [SESSION],
  'apps/web/src/reservations/reservations-tab.tsx': [SESSION],
  'apps/web/src/server/device-pairing-plugin.ts': ['guest', 'guest'],
  'apps/web/src/server/payments-connection.ts': ['restro', SESSION],
  'apps/web/src/server/reservations/actions.ts': [SESSION],
  'apps/web/src/server/reservations/load.ts': [SESSION, SESSION],
  'apps/web/src/server/reservations/write.ts': ['tablet_pin', 'tablet_pin'],
  'apps/web/src/server/restro-record.ts': [SESSION, 'restro'],
  'apps/web/src/server/reveal.ts': ['restro', SESSION],
  'apps/web/src/server/seed/service.ts': ['guest', 'integration'],
  'apps/web/src/server/settings/access.ts': ['restro', SESSION],
  'apps/web/src/server/settings/command.ts': ['restro', SESSION],
  'apps/web/src/server/settings/staff-view.ts': ['restro', SESSION],
  'apps/web/src/server/sold-out/studio.ts': [SESSION],
  'apps/web/src/server/songs/actions.ts': [SESSION],
  'apps/web/src/server/songs/catalogue.ts': ['guest'],
  'apps/web/src/server/songs/write.ts': ['tablet_pin'],
  'apps/web/src/server/staff/service.ts': ['restro', SESSION],
  'apps/web/src/server/tables/service.ts': [SESSION],
  'apps/web/src/server/telegram-link.ts': ['restro', SESSION],
  'apps/web/src/server/tonight/actions.ts': ['tablet_pin', 'tablet_pin', SESSION, SESSION],
  'apps/web/src/server/tonight/landing.ts': [SESSION],
  'apps/web/src/server/tonight/load.ts': [SESSION, 'restro'],
  'apps/web/src/server/tonight/payment-actions.ts': ['tablet_pin'],
  'apps/web/src/server/tonight/read-scope.ts': [SESSION],
  'apps/web/src/server/venue-viewer.ts': [SESSION, SESSION],
  'apps/web/src/songs/songs-tab.tsx': [SESSION],
  'apps/worker/src/alerts/deliver.ts': ['system'],
  'apps/worker/src/alerts/telegram-linking.ts': ['system', 'system'],
  'apps/worker/src/alerts/telegram-poller.ts': ['telegram', 'system'],
  'apps/worker/src/jobs/breaker.ts': ['integration'],
  'apps/worker/src/jobs/catalogue-upload.ts': ['restro', 'system', 'integration', 'system'],
  'apps/worker/src/jobs/floor.ts': ['integration'],
  'apps/worker/src/jobs/order-send.ts': ['system', 'integration'],
  'apps/worker/src/jobs/order-tidy.ts': ['system', 'system'],
  'apps/worker/src/jobs/paused-together.ts': ['system'],
  'apps/worker/src/jobs/payment-breaker.ts': ['system'],
  'apps/worker/src/jobs/payment-recovery.ts': ['system'],
  'apps/worker/src/jobs/payment-refund-nightly.ts': ['system'],
  'apps/worker/src/jobs/payment-refunds.ts': ['system'],
  'apps/worker/src/jobs/payments.ts': ['system'],
  'apps/worker/src/jobs/provider-notices.ts': ['system'],
  'apps/worker/src/jobs/publish.ts': ['system'],
  'apps/worker/src/jobs/purge-makers.ts': ['system'],
  'apps/worker/src/jobs/readings.ts': ['integration'],
  'apps/worker/src/jobs/service-day.ts': ['system', 'system', 'system'],
  'apps/worker/src/jobs/service-hours.ts': ['system', 'system'],
  'apps/worker/src/jobs/song-door.ts': ['system'],
  'apps/worker/src/jobs/song-nights.ts': ['system'],
  'apps/worker/src/jobs/song-refresh.ts': ['system'],
  'apps/worker/src/jobs/stock.ts': ['integration'],
  'apps/worker/src/jobs/waiter-call-lapse.ts': ['system'],
  'apps/worker/src/payments/connection.ts': ['system'],
  'apps/worker/src/publish/after-sync.ts': ['integration'],
  'apps/worker/src/sync/catalogue.ts': ['integration', 'system', 'integration'],
  'apps/worker/src/sync/photos.ts': ['integration'],
  'packages/core/src/apply/held-items.ts': ['system'],
  'packages/core/src/apply/stock.ts': ['integration'],
  'packages/core/src/apply/till-menus.ts': ['system', 'integration'],
  'packages/core/src/connectors/sim-catalogue.ts': ['integration'],
  'packages/core/src/service/booking.ts': ['guest', 'guest', 'guest'],
  'packages/core/src/service/guest.ts': ['system', 'guest', 'guest'],
  'packages/core/src/service/identify.ts': ['tablet_pin', SESSION],
  'packages/core/src/service/music-share.ts': ['guest'],
  'packages/core/src/service/notices.ts': ['system'],
  'packages/core/src/service/restro-trace.ts': ['restro'],
  'packages/core/src/service/songs/guest.ts': ['guest'],
  'packages/core/src/service/songs/test-cards.ts': ['system'],
}

/** Files that turn an actor into words, or words into a name. They act as nobody. */
const ONLY_NAMES: Record<string, { readonly places: number; readonly why: string }> = {
  'apps/web/src/server/item-sheet/service.ts': { places: 3, why: 'an item’s history' },
  'apps/web/src/server/publish/load.ts': { places: 1, why: 'who published a version' },
  'apps/web/src/server/tonight/view.ts': { places: 1, why: 'a pause made by staff, not Restro' },
  'packages/core/src/service/context.ts': { places: 4, why: 'the actor as a row stores it' },
  'packages/core/src/service/night-read.ts': { places: 3, why: 'names in the night’s export' },
  'packages/core/src/service/read.ts': { places: 2, why: 'names on Tonight' },
  'packages/core/src/service/reservations/read.ts': { places: 5, why: 'names on a reservation' },
  'packages/core/src/service/staff-names.ts': { places: 2, why: 'names of staff' },
}

const isKind = (text: string): text is Kind => (KINDS as readonly string[]).includes(text)

function unwrapped(node: ts.Expression): ts.Expression {
  return ts.isAsExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node)
    ? unwrapped(node.expression)
    : node
}

/** The kinds a value spells out: a string, or either side of a condition. */
function spelled(value: ts.Expression): Kind[] {
  const node = unwrapped(value)
  if (ts.isConditionalExpression(node))
    return [...spelled(node.whenTrue), ...spelled(node.whenFalse)]
  return ts.isStringLiteralLike(node) && isKind(node.text) ? [node.text] : []
}

/** Every actor a source names, in order. Types are not values, so they never count. */
function actorsIn(path: string, source: string): Kind[] {
  const found: Kind[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      node.initializer !== undefined
    ) {
      const name = node.name.getText().replace(/['"]/g, '')
      const names = ts.isPropertyAssignment(node)
        ? name === 'kind' || /actor/i.test(name)
        : /actor/i.test(name)
      if (names) found.push(...spelled(node.initializer))
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /(^|\.)kind$|actor$/i.test(node.left.getText())
    ) {
      found.push(...spelled(node.right))
    }
    const start = ts.isTemplateExpression(node)
      ? node.head.text
      : ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
          ts.isStringLiteralLike(node.left)
        ? node.left.text
        : ''
    const [kind = '', rest] = start.split(':')
    if (rest === '' && isKind(kind)) found.push(kind)
    ts.forEachChild(node, visit)
  }
  const script = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, script))
  return found
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

const found = new Map<string, Kind[]>()
for (const root of ROOTS) {
  for (const file of sourceFiles(join(repoRoot, root))) {
    const path = relative(repoRoot, file).split(sep).join('/')
    if (NOT_THE_APP.test(path)) continue
    const actors = actorsIn(path, readFileSync(file, 'utf8'))
    if (actors.length > 0) found.set(path, actors)
  }
}

describe('who is acting, and how they got in', () => {
  it('lists every place that names an actor, and no place that is gone', () => {
    const inCode = [...found].map(([path, actors]) => `${path}: ${actors.length}`)
    const listed = [
      ...Object.entries(PLACES).map(([path, ways]) => `${path}: ${ways.length}`),
      ...Object.entries(ONLY_NAMES).map(([path, { places }]) => `${path}: ${places}`),
    ]
    expect(inCode.sort()).toEqual(listed.sort())
  })

  it('gives each a way in from the closed list that an actor of its kind can have', () => {
    const wrong = Object.entries(PLACES).flatMap(([path, ways]) =>
      ways.flatMap((way, index) => {
        const kind = found.get(path)?.[index]
        if (kind === undefined) return []
        const fits = way.split('/').every((name) => WAYS_OF[kind].some((of) => of === name))
        return fits ? [] : [`${path}, place ${index + 1}: ${kind} by ${way}`]
      }),
    )
    expect(wrong).toEqual([])
  })

  it('knows every way in there is', () => {
    expect(Object.values(WAYS_OF).flat().sort()).toEqual(Object.keys(WAYS_IN).sort())
  })

  it('finds an actor however it is written, and leaves a type alone', () => {
    const actors = (source: string) => actorsIn('x.ts', source)
    expect(actors("run({ actor: { kind: 'user', userId } })")).toEqual(['user'])
    expect(actors("run({ actor: { kind: 'guest' as const } })")).toEqual(['guest'])
    expect(actors("const a = { kind: team ? 'operator' : 'user', userId }")).toEqual([
      'operator',
      'user',
    ])
    expect(actors("apply({ actor: 'system' })")).toEqual(['system'])
    expect(actors("const ACTOR: Actor = 'system'")).toEqual(['system'])
    expect(actors(`apply({ actor: \`integration:\${id}\` })`)).toEqual(['integration'])
    expect(actors("actor.kind = 'staff'")).toEqual(['staff'])
    expect(actors("apply({ by: 'user:' + id })")).toEqual(['user'])
    expect(actors("type A = { readonly kind: 'user'; readonly userId: string }")).toEqual([])
    expect(actors("const row = { kind: 'price' }")).toEqual([])
  })
})
