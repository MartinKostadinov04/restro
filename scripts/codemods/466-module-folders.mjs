// @ts-nocheck: a one-off codemod over file paths; it is checked by running it, not by types.
// Ticket #466: one folder per module in apps/web/src (ordering, reservations, songs,
// venue-settings), what two modules share in src/service/ first (K13), and a dependency-cruiser
// rule that no module folder imports another (.dependency-cruiser.cjs, `modules-do-not-import-modules`).
//
// Moves only: no text, no behaviour. A fixed list of moves (below), `git mv` for each, then every
// import that points at a moved file is rewritten (aliases `@/...` and relative paths, in code,
// tests, e2e, scripts, and the literal `src/<old path>` strings a guard test names).
//
// Re-runnable on a newer staging (the move runs again in a short freeze):
//
//   pnpm exec node scripts/codemods/466-module-folders.mjs          (apply)
//   pnpm exec node scripts/codemods/466-module-folders.mjs --check  (report, change nothing)
//
// Idempotent: a move whose target already exists and whose source is gone is skipped, and an import
// already pointing at a new path stays as it is, so a second run changes nothing. `--check` lists
// (1) files that a newer staging put in a folder this list empties (src/tonight, src/settings)
// without being in the list, so the list can be extended;
// (2) imports that still point into an emptied folder and resolve to nothing; (3) moves still to do.
// It exits 1 when it has anything to report under (1) or (2).
//
// Dropping the trial commit: `git revert` is not needed; on a fresh staging tip run this script,
// then `pnpm lint && pnpm typecheck && pnpm deps:check`.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const SRC = 'apps/web/src/'

/**
 * [from, to], both relative to apps/web/src. A test file moves with the file it tests.
 *
 * `service/` is what two or more modules use (K13): the day picker, the live feed, "who" (the
 * signed-in person), the PIN sheet, the money text, the Log's sentences, the settings save hook.
 * `ordering/` is Tonight and the ordering settings (hours, ordering, paying, alerts), `reservations/`
 * keeps its screens and takes the reservations settings into `reservations/settings/`,
 * `venue-settings/` is staff and roles, and `songs/` is already one folder.
 */
const MOVES = [
  // service (22)
  ['tonight/call-kinds.ts', 'service/call-kinds.ts'],
  ['tonight/day-picker-nights.test.ts', 'service/day-picker-nights.test.ts'],
  ['tonight/day-picker.tsx', 'service/day-picker.tsx'],
  ['tonight/failure.ts', 'service/failure.ts'],
  ['tonight/live-feed.test.tsx', 'service/live-feed.test.tsx'],
  ['tonight/live-feed.ts', 'service/live-feed.ts'],
  ['tonight/log-sentence.test.ts', 'service/log-sentence.test.ts'],
  ['tonight/log-sentence.ts', 'service/log-sentence.ts'],
  ['tonight/money.ts', 'service/money.ts'],
  ['tonight/payment-state-words.test.ts', 'service/payment-state-words.test.ts'],
  ['tonight/payment-state-words.ts', 'service/payment-state-words.ts'],
  ['tonight/pin-sheet.test.tsx', 'service/pin-sheet.test.tsx'],
  ['tonight/pin-sheet.tsx', 'service/pin-sheet.tsx'],
  ['tonight/push-device.ts', 'service/push-device.ts'],
  ['tonight/read-attempt.ts', 'service/read-attempt.ts'],
  ['tonight/tab-parts.tsx', 'service/tab-parts.tsx'],
  ['tonight/who.ts', 'service/who.ts'],
  ['settings/hours.ts', 'service/hours.ts'],
  ['settings/section-notices.tsx', 'service/section-notices.tsx'],
  ['settings/use-duration.ts', 'service/use-duration.ts'],
  ['settings/use-settings-run.tsx', 'service/use-settings-run.tsx'],
  ['reservations/confirm-dialog.tsx', 'service/confirm-dialog.tsx'],
  // ordering (56)
  ['tonight/action-rows.tsx', 'ordering/action-rows.tsx'],
  ['tonight/dispute-evidence.tsx', 'ordering/dispute-evidence.tsx'],
  ['tonight/log-export.test.tsx', 'ordering/log-export.test.tsx'],
  ['tonight/log-export.tsx', 'ordering/log-export.tsx'],
  ['tonight/log-groups.test.ts', 'ordering/log-groups.test.ts'],
  ['tonight/log-groups.ts', 'ordering/log-groups.ts'],
  ['tonight/log-tab.tsx', 'ordering/log-tab.tsx'],
  ['tonight/make-tablet.test.tsx', 'ordering/make-tablet.test.tsx'],
  ['tonight/make-tablet.tsx', 'ordering/make-tablet.tsx'],
  ['tonight/money-rows.tsx', 'ordering/money-rows.tsx'],
  ['tonight/night-end.tsx', 'ordering/night-end.tsx'],
  ['tonight/night-page.tsx', 'ordering/night-page.tsx'],
  ['tonight/night-payments-earlier.test.tsx', 'ordering/night-payments-earlier.test.tsx'],
  ['tonight/night-payments.test.ts', 'ordering/night-payments.test.ts'],
  ['tonight/night-payments.tsx', 'ordering/night-payments.tsx'],
  ['tonight/night-slots-part2.tsx', 'ordering/night-slots-part2.tsx'],
  ['tonight/night-slots.ts', 'ordering/night-slots.ts'],
  ['tonight/night-state.test.ts', 'ordering/night-state.test.ts'],
  ['tonight/night-state.ts', 'ordering/night-state.ts'],
  ['tonight/offline-line.tsx', 'ordering/offline-line.tsx'],
  ['tonight/pages.ts', 'ordering/pages.ts'],
  ['tonight/pause-banners.test.tsx', 'ordering/pause-banners.test.tsx'],
  ['tonight/pause-banners.tsx', 'ordering/pause-banners.tsx'],
  ['tonight/payment-sheet-evidence.test.tsx', 'ordering/payment-sheet-evidence.test.tsx'],
  ['tonight/payment-sheet-not-served.test.tsx', 'ordering/payment-sheet-not-served.test.tsx'],
  ['tonight/payment-sheet.tsx', 'ordering/payment-sheet.tsx'],
  ['tonight/prepay-receipt-row.test.tsx', 'ordering/prepay-receipt-row.test.tsx'],
  ['tonight/prepay-receipt-row.tsx', 'ordering/prepay-receipt-row.tsx'],
  ['tonight/push-control.test.tsx', 'ordering/push-control.test.tsx'],
  ['tonight/push-control.tsx', 'ordering/push-control.tsx'],
  ['tonight/push-sign-out.test.tsx', 'ordering/push-sign-out.test.tsx'],
  ['tonight/refund-rows.test.tsx', 'ordering/refund-rows.test.tsx'],
  ['tonight/run-pin.test.tsx', 'ordering/run-pin.test.tsx'],
  ['tonight/run-session.test.tsx', 'ordering/run-session.test.tsx'],
  ['tonight/run.test.tsx', 'ordering/run.test.tsx'],
  ['tonight/run.tsx', 'ordering/run.tsx'],
  ['tonight/search-field.tsx', 'ordering/search-field.tsx'],
  ['tonight/sent-order-answers.tsx', 'ordering/sent-order-answers.tsx'],
  ['tonight/sent-orders-tab.tsx', 'ordering/sent-orders-tab.tsx'],
  ['tonight/sent-row.tsx', 'ordering/sent-row.tsx'],
  ['tonight/sent-sheet.test.tsx', 'ordering/sent-sheet.test.tsx'],
  ['tonight/sent-sheet.tsx', 'ordering/sent-sheet.tsx'],
  ['tonight/service-worker.test.ts', 'ordering/service-worker.test.ts'],
  ['tonight/sold-out-line.tsx', 'ordering/sold-out-line.tsx'],
  ['tonight/table-name.ts', 'ordering/table-name.ts'],
  ['tonight/table-sheet-group.test.tsx', 'ordering/table-sheet-group.test.tsx'],
  ['tonight/table-sheet-share.test.tsx', 'ordering/table-sheet-share.test.tsx'],
  ['tonight/table-sheet.tsx', 'ordering/table-sheet.tsx'],
  ['tonight/tables-grid.tsx', 'ordering/tables-grid.tsx'],
  ['tonight/tonight-panel.test.tsx', 'ordering/tonight-panel.test.tsx'],
  ['tonight/tonight-panel.tsx', 'ordering/tonight-panel.tsx'],
  ['tonight/tonight-skeleton.tsx', 'ordering/tonight-skeleton.tsx'],
  ['tonight/tonight-tab.tsx', 'ordering/tonight-tab.tsx'],
  ['tonight/tonight-tabs.test.tsx', 'ordering/tonight-tabs.test.tsx'],
  ['tonight/tonight-tabs.tsx', 'ordering/tonight-tabs.tsx'],
  ['tonight/tonight-views.ts', 'ordering/tonight-views.ts'],
  // ordering/settings (16)
  ['settings/alerts-panel.test.tsx', 'ordering/settings/alerts-panel.test.tsx'],
  ['settings/alerts-panel.tsx', 'ordering/settings/alerts-panel.tsx'],
  ['settings/alerts-section.tsx', 'ordering/settings/alerts-section.tsx'],
  ['settings/guest-features-card.test.tsx', 'ordering/settings/guest-features-card.test.tsx'],
  ['settings/guest-features-card.tsx', 'ordering/settings/guest-features-card.tsx'],
  ['settings/hours-panel.tsx', 'ordering/settings/hours-panel.tsx'],
  ['settings/legal-details-card.tsx', 'ordering/settings/legal-details-card.tsx'],
  ['settings/ordering-panel.tsx', 'ordering/settings/ordering-panel.tsx'],
  ['settings/ordering-panels.test.tsx', 'ordering/settings/ordering-panels.test.tsx'],
  ['settings/ordering-section.tsx', 'ordering/settings/ordering-section.tsx'],
  ['settings/paying-panel.test.tsx', 'ordering/settings/paying-panel.test.tsx'],
  ['settings/paying-panel.tsx', 'ordering/settings/paying-panel.tsx'],
  ['settings/paying-pay-first.tsx', 'ordering/settings/paying-pay-first.tsx'],
  ['settings/paying-section.tsx', 'ordering/settings/paying-section.tsx'],
  ['settings/privacy-href.ts', 'ordering/settings/privacy-href.ts'],
  ['settings/privacy-line.tsx', 'ordering/settings/privacy-line.tsx'],
  // reservations/settings (10)
  ['settings/reservations-closed-dates.tsx', 'reservations/settings/reservations-closed-dates.tsx'],
  ['settings/reservations-embed.test.ts', 'reservations/settings/reservations-embed.test.ts'],
  ['settings/reservations-embed.tsx', 'reservations/settings/reservations-embed.tsx'],
  [
    'settings/reservations-online-booking.tsx',
    'reservations/settings/reservations-online-booking.tsx',
  ],
  [
    'settings/reservations-online-guests.tsx',
    'reservations/settings/reservations-online-guests.tsx',
  ],
  [
    'settings/reservations-online-prepayment.tsx',
    'reservations/settings/reservations-online-prepayment.tsx',
  ],
  ['settings/reservations-panel.test.tsx', 'reservations/settings/reservations-panel.test.tsx'],
  ['settings/reservations-panel.tsx', 'reservations/settings/reservations-panel.tsx'],
  ['settings/reservations-section.tsx', 'reservations/settings/reservations-section.tsx'],
  ['settings/settings-row.tsx', 'reservations/settings/settings-row.tsx'],
  // venue-settings (6)
  ['settings/pin-fall.tsx', 'venue-settings/pin-fall.tsx'],
  ['settings/staff-panel.test.tsx', 'venue-settings/staff-panel.test.tsx'],
  ['settings/staff-panel.tsx', 'venue-settings/staff-panel.tsx'],
  ['settings/staff-people.tsx', 'venue-settings/staff-people.tsx'],
  ['settings/staff-roles.tsx', 'venue-settings/staff-roles.tsx'],
  ['settings/staff-section.tsx', 'venue-settings/staff-section.tsx'],
]

/**
 * Text a guard test reads as a pattern, not as a path (a regular expression naming a folder). Each is
 * [file, from, to] and replaced as plain text, so a second run finds nothing to do.
 */
const TEXT_FIXES = [
  [
    'apps/web/src/guest/no-staff-worker.test.ts',
    String.raw`|tonight\/push-device/`,
    String.raw`|service\/push-device/`,
  ],
  [
    'apps/web/src/guest/no-staff-worker.test.ts',
    String.raw`|tonight\/push-control/`,
    String.raw`|ordering\/push-control/`,
  ],
  // The guest page imports nothing of Tonight: its files now sit in ordering/ and service/.
  [
    'apps/web/src/guest/no-staff-worker.test.ts',
    String.raw`/from '@\/tonight|push-control`,
    String.raw`/from '@\/(?:tonight|ordering|service)|push-control`,
  ],
]

const BIOME = 'node_modules/@biomejs/biome/bin/biome'
const CODE = /\.(tsx?|mts|cts|mjs|cjs|js)$/
const SPEC_EXTS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx']
/** Folders this list empties: a file still found there is one the list does not know. */
const EMPTIED = ['tonight', 'settings']

const check = process.argv.includes('--check')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 })

const byOld = new Map(MOVES.map(([from, to]) => [SRC + from, SRC + to]))
const byNew = new Map(MOVES.map(([from, to]) => [SRC + to, SRC + from]))

const tracked = () => git('ls-files', '-z').split('\0').filter(Boolean)
const norm = (p) => path.posix.normalize(p)

// 1. What is to do, and what the list does not know.
let files = tracked()
const have = new Set(files)
const problems = []
const toMove = []
for (const [from, to] of byOld) {
  const fromThere = have.has(from)
  const toThere = have.has(to)
  if (fromThere && toThere) problems.push(`both exist: ${from} and ${to}`)
  else if (fromThere) toMove.push([from, to])
  else if (!toThere) problems.push(`neither exists (renamed or deleted on this branch?): ${from}`)
}
const reportedUnknown = files.filter(
  (f) =>
    f.startsWith(SRC) &&
    !byOld.has(f) &&
    !byNew.has(f) &&
    EMPTIED.some((d) => f.slice(SRC.length).startsWith(d + '/')),
)

if (check) {
  console.log(`${toMove.length} move(s) still to do, ${byOld.size - toMove.length} already done.`)
}

// 2. Move.
if (!check) {
  for (const [from, to] of toMove) {
    mkdirSync(path.dirname(to), { recursive: true })
    git('mv', from, to)
  }
  files = tracked()
}

// 3. Rewrite imports. A file's imports are read against the folder it was in when they were
// written: its old folder when it moved in this run, the folder it is in otherwise.
const exists = new Set([...files, ...toMove.map(([from]) => from)])
const movedNow = new Map(toMove.map(([from, to]) => [to, from]))
const newOf = (file) => byOld.get(file) ?? file

function resolveSpec(spec, importerDir) {
  const base = spec.startsWith('@/')
    ? SRC + spec.slice(2)
    : norm(path.posix.join(importerDir, spec))
  for (const ext of SPEC_EXTS) if (exists.has(base + ext)) return { file: base + ext, ext }
  return null
}

function specFor(spec, importerNew, targetNew, ext) {
  const stripped = ext ? targetNew.slice(0, -ext.length) : targetNew
  const importerDirNew = path.posix.dirname(importerNew)
  const sameFolder = path.posix.dirname(stripped) === importerDirNew
  const sameModule = (a, b) =>
    a.slice(SRC.length).split('/')[0] === b.slice(SRC.length).split('/')[0]
  const relative = spec.startsWith('.')
  if (
    relative &&
    (sameFolder ||
      (importerNew.startsWith(SRC) &&
        targetNew.startsWith(SRC) &&
        sameModule(importerNew, targetNew)) ||
      !targetNew.startsWith(SRC))
  ) {
    let rel = path.posix.relative(importerDirNew, stripped)
    if (!rel.startsWith('.')) rel = './' + rel
    return rel
  }
  if (targetNew.startsWith(SRC)) return '@/' + stripped.slice(SRC.length)
  return spec
}

const STRING = /(['"])(@\/[^'"\n]*|\.{1,2}\/[^'"\n]*)\1/g
const changed = []
const stale = []
for (const file of files) {
  if (
    !CODE.test(file) ||
    file.startsWith('scripts/codemods/') ||
    !/^(apps|packages|scripts)\//.test(file)
  )
    continue
  const before = readFileSync(file, 'utf8')
  const oldLocation = movedNow.get(file) ?? file
  const importerNew = newOf(file)
  const importerDir = path.posix.dirname(oldLocation)
  let text = before.replace(STRING, (whole, quote, spec) => {
    const hit = resolveSpec(spec, importerDir)
    if (!hit) {
      if (spec.startsWith('@/') && EMPTIED.some((d) => spec.startsWith(`@/${d}/`)))
        stale.push(`${file}: ${spec}`)
      return whole
    }
    if (newOf(hit.file) === hit.file && importerNew === oldLocation) return whole
    const next = specFor(spec, importerNew, newOf(hit.file), hit.ext)
    return next === spec ? whole : quote + next + quote
  })
  // A path written out in full, as a guard test names it (`src/tonight/push-device.ts`).
  for (const [from, to] of byOld) {
    const rel = from.slice(SRC.length)
    const re = new RegExp(
      `(?<![\\w/@.-])((?:apps/web/)?src/)${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`,
      'g',
    )
    text = text.replace(re, `$1${to.slice(SRC.length)}`)
  }
  for (const [target, from, to] of TEXT_FIXES) if (file === target) text = text.split(from).join(to)
  if (text !== before) {
    changed.push(file)
    if (!check) writeFileSync(file, text)
  }
}

if (check) {
  console.log(`${changed.length} file(s) hold an import or path the move would rewrite.`)
  for (const p of problems) console.log(`problem: ${p}`)
  for (const f of reportedUnknown) console.log(`not in the move list: ${f}`)
  for (const s of stale) console.log(`stale import: ${s}`)
  process.exit(problems.length || reportedUnknown.length || stale.length ? 1 : 0)
}
// A new path sorts differently among its neighbours: let Biome put the imports in order again
// (its exit code is not ours to judge: `pnpm lint` does that).
for (let i = 0; i < changed.length; i += 40) {
  try {
    execFileSync(process.execPath, [BIOME, 'check', '--write', ...changed.slice(i, i + 40)], {
      stdio: 'ignore',
    })
  } catch {
    // remaining diagnostics are not ours
  }
}
for (const p of problems) console.log(`problem: ${p}`)
for (const f of reportedUnknown) console.log(`not in the move list: ${f}`)
for (const s of stale) console.log(`stale import: ${s}`)
console.log(`${toMove.length} file(s) moved, ${changed.length} file(s) rewritten.`)
