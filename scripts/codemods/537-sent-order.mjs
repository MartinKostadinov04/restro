// @ts-nocheck: a one-off codemod over the TypeScript parser; it is checked by running it, not by types.
// Ticket #537: the glossary's term is "sent order" (`sentOrder` in code), never "round".
//
// Deterministic and re-runnable: it reads git's file list, tokenises each file with the TypeScript
// parser (so identifiers, comments, strings and templates are told apart), and rewrites only the
// words below. A second run changes nothing. Run it from the repo root:
//
//   pnpm exec node scripts/codemods/537-sent-order.mjs          (apply)
//   pnpm exec node scripts/codemods/537-sent-order.mjs --check  (list the files it would change)
//
// On another branch, after rebasing onto a staging that holds #537, run it with `--names`: then
// it renames only code (identifiers, the `.ro-round` selector and the few seed values below) and
// leaves comments, strings and screen text as they are, so it cannot reword a sentence it was
// never checked against. Like the full run, a second `--names` run changes nothing.
//
// What it never touches: `Math.round`, SQL `round(`, "round" as a shape (a round table, the
// `round` corners value, an icon's round stroke ends), "round trip", "the other way round", a
// review "round" (screen round, round 2), and every stored or published value (Log kinds, event
// names, `why` codes such as `not_the_round`, the connector action `add_round`, URLs).
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import ts from 'typescript'

const ROOTS = [
  'packages/core/src/',
  'packages/shell/',
  'packages/faces/editorial-market/src/',
  'apps/web/',
  'apps/worker/',
]
const check = process.argv.includes('--check')
/** Code only: identifiers and values, no prose (see the header). */
const namesOnly = process.argv.includes('--names')

/** Files whose every "round" is a shape or a counter of something else: left alone. */
const SKIP_FILES = new Set([
  'packages/faces/editorial-market/src/icons.tsx', // `<Svg round>`: round stroke ends
  'apps/web/src/composer/item-sheet-media-tab.tsx', // `round` there rounds a fraction
  'packages/core/src/design/contract.ts', // the `round` corners value
  'packages/core/src/design/record.ts',
  'packages/shell/src/design/styles/soft.ts',
])

/** Identifier renames for one file, tried before the general rule (a counter, the unsent order). */
const FILE_IDENTS = {
  // `sentOrders` is the table of `@restro/db` there.
  'apps/worker/src/jobs/payments.ts': { rounds: 'sittingSentOrders' },
  'packages/core/src/apply/design-races.test.ts': { round: 'pass' },
  'packages/core/src/service/payment-table-race.test.ts': { round: 'pass' },
  'packages/core/src/service/send-guards.test.ts': { round: 'pass' },
  'apps/web/scripts/lib/demo-club.ts': {
    DEMO_ROUNDS: 'DEMO_ORDER_ADDITIONS',
    DemoRound: 'DemoOrderAddition',
    round: 'addition',
    rounds: 'additions',
  },
  'apps/web/scripts/lib/seed-demo-night.ts': {
    DEMO_ROUNDS: 'DEMO_ORDER_ADDITIONS',
    addRounds: 'addOrderAdditions',
    round: 'addition',
    rounds: 'additions',
  },
  'apps/web/scripts/lib/demo-club.test.ts': {
    DEMO_ROUNDS: 'DEMO_ORDER_ADDITIONS',
    round: 'addition',
    rounds: 'additions',
  },
}

/** Whole-phrase prose rewrites for one file, before the general prose rule. */
const FILE_PROSE = {
  'apps/worker/src/jobs/order-send.ts': [[/next round up/g, 'next sent order up']],
  'apps/web/scripts/seed-tonight-e2e.ts': [[/\bround <table>/g, 'sent-order <table>']],
  'apps/web/scripts/lib/demo-club.ts': [
    [/The unsent rounds/g, 'The unsent additions to the order'],
    [
      /A round a phone added and nobody has sent yet/g,
      'What a phone added to the order and nobody has sent yet',
    ],
  ],
  'apps/web/scripts/lib/seed-demo-night.ts': [
    [/a round in the bag/g, 'an addition to the order'],
    [/The rounds in the bag/g, 'The additions to the order'],
    [/its rounds, calls and bookings/g, 'its additions to the order, calls and bookings'],
    [/a second round in the bag/g, 'a second addition to the order'],
    [/A round and a/g, 'An addition to the order and a'],
    [/the round for table/g, 'the addition for table'],
    [/a round line on table/g, 'an order line on table'],
  ],
}

/** Words that mean something other than a sent order, in comments and strings. */
const PROTECTED = [
  /round[- ]trips?/gi,
  /round[- ]tables?/gi,
  /\bround(?=\()/g, // SQL round(
  /\brounds? half\b/gi,
  /\brounds? (?:up|down|off)\b/gi,
  /\brounds? to (?:a |the )?(?:whole|nearest|minor|cent|[0-9])/gi,
  /\bround(?:s|ed|ing)? (?:the )?(?:price|amount|total|minor|figure|value|number|result|sum|cent)/gi,
  /\ba round (?:Bar|one|spot|shape|plan|table)\b/gi,
  /\bdrawn round\b/g,
  /\bis round\b/g,
  /"round"/g, // the corners value, quoted in prose
  /'round'/g,
  /\x60round\x60/g,
  /\bround (?:corners?|buttons?)\b/gi,
  /\bExtra round\b/g,
  /\brounds? (?:a|the) (?:fraction|per-cent|price|percent|preset|5)/g,
  /\bcould round\b/g,
  /\bround constants\b/g,
  /\brounds? KiB/g,
  /\b(?:round spot round|spot round|round spot|round fill|round bell|not round)\b/g,
  /\b(?:rounds it by|rounds a shape)\b/g,
  /\bRound is picked/g,
]

/** Idioms and review passes that say "round" and mean something else: reworded, not renamed. */
const REWORD = [
  [/\b(screen|11-18|2026-11-18) round\b/gi, '$1 review'],
  [/\bround([ -])([0-9])/gi, 'review$1$2'],
  [/\bway round\b/g, 'way around'],
  [/\btime round\b/g, 'time around'],
  [/\b(goes|go|went) round to\b/g, '$1 back to'],
  [/\bgo round again/g, 'go around again'],
  [/\bgot round,/g, 'got around,'],
  [/\bback round the cycle/g, 'back around the cycle'],
  [/\btwo round\)/g, 'two around)'],
  [/\bphone round and/g, 'phone around and'],
  [/\boutline round (both|adjoining)/g, 'outline around $1'],
  [/\band round to the start/g, 'and around to the start'],
  [/\bpay-first round's sent order/g, 'pay-first sent order'],
  [/\brounds order\b/g, 'sent orders hold'],
]

/** Per file: whole strings (a seed step, a POS line name) that are values the script also uses. */
const FILE_STRINGS = {
  'apps/web/scripts/seed-tonight-e2e.ts': [[/^'round'$/, "'sent-order'"]],
  'apps/web/e2e/reservations-door.spec.ts': [[/^'round'$/, "'sent-order'"]],
  'apps/web/scripts/e2e/reservations-night.ts': [[/^'Round'$/, "'Sent order'"]],
}

/** Values of the simulated POS (outside this ticket) that the tests name. */
const SIM_VALUES = new Set(['waiterRoundSlipsIn'])

const PLACE = { sent: 'placed', send: 'place', sends: 'places', sending: 'placing' }

/** Placeholders keep protected spans out of the general rewrite. */
function prose(text, file) {
  let out = text
  for (const [from, to] of FILE_PROSE[file] ?? []) out = out.replace(from, to)
  out = out.replace(/ro-round/g, 'ro-sent-order')
  for (const [from, to] of REWORD) out = out.replace(from, to)
  // Identifiers quoted in a comment or a test title follow their code.
  out = out.replace(/[A-Za-z0-9_]*(?:Round|round[A-Z])[A-Za-z0-9_]*/g, (word) =>
    /^Rounds?$/.test(word) ? word : identifier(word, file),
  )
  // "its phones sent a round": the verb would double up with the term.
  out = out.replace(
    /\b(sent|send|sends|sending) (a|one|another|the|any) round/g,
    (_, verb, det) => PLACE[verb] + ' ' + det + ' round',
  )
  out = out.replace(/\bsent rounds?\b/g, (m) => m.replace('round', 'order'))
  const kept = []
  for (const pattern of PROTECTED) {
    out = out.replace(pattern, (m) => {
      kept.push(m)
      return `@@${kept.length - 1}@@`
    })
  }
  out = out
    .replace(/\bbill rounds\b/g, 'sent orders on the bill')
    .replace(/\bbill round\b/g, 'sent order on the bill')
    .replace(/\bRounds\b/g, 'Sent orders')
    .replace(/\bRound\b/g, 'Sent order')
    .replace(/\brounds\b/g, 'sent orders')
    .replace(/\bround\b/g, 'sent order')
  // "a sent order sent onto it": the verb would double up with the term.
  out = out.replace(
    /\b(sent orders?) ((?:that |its phones |their phones |Restro |they |it |we )?)sent\b/g,
    '$1 $2placed',
  )
  return out.replace(/@@(\d+)@@/g, (_, i) => kept[Number(i)])
}

/** Names that would collide with an existing `SentOrder…` name, in every file. */
const GLOBAL_IDENTS = {
  RoundLine: 'PayFirstLine', // `SentOrderLine` is the stored line of `sent-lines.ts`
  ClosedRoundLine: 'ClosedPayFirstLine',
}

/** One identifier. Returns the new name, or the same one. */
function identifier(name, file) {
  const own = FILE_IDENTS[file]
  if (own && Object.hasOwn(own, name)) return own[name]
  if (Object.hasOwn(GLOBAL_IDENTS, name)) return GLOBAL_IDENTS[name]
  if (/Key\s*Round|KeyRound/.test(name)) return name
  if (name === 'round') return 'sentOrder'
  if (name === 'rounds') return 'sentOrders'
  return name
    .replace(/(?<=_)ROUND(S?)(?![A-Za-z])/g, 'SENT_ORDER$1')
    .replace(/(?<![A-Za-z])round(s?)(?=[A-Z])/g, 'sentOrder$1')
    .replace(/(?<=[a-z0-9])Round(s?)(?![a-z])/g, 'SentOrder$1')
    .replace(/^Round(s?)(?![a-z])/g, 'SentOrder$1')
}

function rewrite(file, source) {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const edits = []
  const seenComments = new Set()
  const add = (start, end, to) => {
    if (source.slice(start, end) !== to) edits.push({ start, end, to })
  }
  const comments = (pos) => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(source, pos) ?? []),
      ...(ts.getTrailingCommentRanges(source, pos) ?? []),
    ]) {
      if (seenComments.has(range.pos)) continue
      seenComments.add(range.pos)
      if (!namesOnly) add(range.pos, range.end, prose(source.slice(range.pos, range.end), file))
    }
  }
  const visit = (node) => {
    comments(node.getFullStart())
    comments(node.end)
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier?.(node)) {
      const parent = node.parent
      const mathRound =
        parent &&
        ts.isPropertyAccessExpression(parent) &&
        parent.name === node &&
        parent.expression.getText(sf) === 'Math'
      // `.addRound` is the simulated POS's own method (sim-pos is outside this ticket).
      const simMember =
        parent &&
        ts.isPropertyAccessExpression(parent) &&
        parent.name === node &&
        node.text === 'addRound'
      if (!mathRound && !simMember) add(node.getStart(sf), node.end, identifier(node.text, file))
    } else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const start = node.getStart(sf)
      const raw = source.slice(start, node.end)
      add(start, node.end, string(raw, file))
    } else if (ts.isJsxText(node) && !namesOnly) {
      add(node.pos, node.end, prose(source.slice(node.pos, node.end), file))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  comments(sf.endOfFileToken.getFullStart())
  let out = source
  for (const edit of [...edits].sort((a, b) => b.start - a.start))
    out = out.slice(0, edit.start) + edit.to + out.slice(edit.end)
  return out
}

/** A string or template piece: prose when it holds a space, a lone value otherwise. */
function string(raw, file) {
  const named = {
    so_round: 'so_sent_order',
    'demo-round': 'demo-sent-order',
  }
  let out = raw
  for (const [from, to] of FILE_STRINGS[file] ?? []) out = out.replace(from, to)
  for (const [from, to] of Object.entries(named)) out = out.split(from).join(to)
  if (namesOnly) return out.replace(/ro-round/g, 'ro-sent-order')
  if (/\s/.test(out.slice(1, -1)) || out.includes('ro-round')) out = prose(out, file)
  else if (/^[`'"][A-Za-z0-9]+[`'"]$/.test(out) && !SIM_VALUES.has(out.slice(1, -1)))
    // A test title naming an identifier (`describe('roundKey')`).
    out = out.replace(/[A-Za-z0-9]*(?:Round|round[A-Z])[A-Za-z0-9]*/, (word) =>
      identifier(word, file),
    )
  return out
}

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 })
  .split('\0')
  .filter(
    (f) => ROOTS.some((root) => f.startsWith(root)) && /\.(ts|tsx)$/.test(f) && !SKIP_FILES.has(f),
  )

// The stored rendering of the stylesheet carries the selector too: its text is a snapshot the
// face's test rewrites (`pnpm vitest run ... design.test.tsx -u`), not something this script edits.
const touched = []
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  if (!/round/i.test(source)) continue
  const next = rewrite(file, source)
  if (next === source) continue
  touched.push(file)
  if (check) console.log(file)
  else writeFileSync(file, next)
}
console.log(`${check ? 'would change' : 'changed'} ${touched.length} file(s)`)

// The selector rename is a departure from today's stylesheet that the face's design test lists
// (packages/faces/CLAUDE.md, "Stored renderings"): the `.ro-round` lines go, their twins come.
const DESIGN_TEST = 'packages/faces/editorial-market/src/design.test.tsx'
const ANCHOR = "  (line, added) => !added && line.startsWith('.rm .ro-line-side {'),\n"
const DEPARTURE = `  // A sent order on the bill is \`.ro-sent-order\` (#537, the glossary's word): the same rules under the
  // new selector, so each line of the old one goes and its twin comes.
  (line, added) => (added ? /\\.ro-sent-order\\b/ : /\\.ro-round\\b/).test(line),
`
if (!check) {
  const text = readFileSync(DESIGN_TEST, 'utf8')
  if (!text.includes('.ro-sent-order') && text.includes(ANCHOR)) {
    writeFileSync(DESIGN_TEST, text.replace(ANCHOR, ANCHOR + DEPARTURE))
    touched.push(DESIGN_TEST)
  }
  // Renaming makes lines longer and reorders imports: let the formatter settle both.
  const unique = [...new Set(touched)]
  for (let i = 0; i < unique.length; i += 40) {
    execFileSync(
      'pnpm',
      [
        'exec',
        'biome',
        'check',
        '--write',
        '--diagnostic-level=error',
        ...unique.slice(i, i + 40).map((f) => JSON.stringify(f)),
      ],
      {
        stdio: 'inherit',
        shell: true,
      },
    )
  }
  console.log(
    'now refresh the stored renderings: pnpm vitest run --project packages/faces/editorial-market src/design.test.tsx -u',
  )
}
