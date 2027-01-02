// The guardrail behind #1003, and #997's lesson made mechanical: a settings row draws the line
// under its label with the id `${htmlFor}-description`, and only the control can name that id in
// its own `aria-describedby`. Three people missed instances of that by eye in one day, each with a
// different grep, because the defect takes three shapes in the source — an inline paragraph, a
// `description` prop a row never names, and a file that names some of its rows and not others.
//
// So this reads the rendered DOM instead of the source. **For every element whose id is
// `<id>-description`, if an element with id `<id>` exists, that element must name the description
// in its `aria-describedby`.** The three shapes collapse into one fact, and no conditional, array
// join or child component can hide from it: whatever the source looks like, either the control
// names the line or it does not.
//
// Two things it gets right by construction rather than by care. A row that shows a saved value
// instead of a control draws no element with that id, so nothing is required of it. And a
// description nobody is meant to name — one belonging to a card rather than to a control — is
// never reported, because this asks only about ids that pair up.
//
// **What it is airtight about, and what it is blind to.** Airtight: every description that carries
// the `${htmlFor}-description` id. Whichever test renders it, the control must name it, for ever.
// Blind: a description with **no** id — a muted paragraph beside a label, which this cannot tell
// from any other paragraph. There were 137 of those across 44 files when this was written, tracked
// as #1005, and taking the id is most of the fix for each one.
//
// **The one shape it sees without an id** (#1005): a muted paragraph in the same box as a label and
// that label's control, where the box holds no other field. Such a line is the field's own, so the
// control must name it, whatever id it has or none. A line further off, in a wrapper of its own or
// beside a control that has no visible label, is still unseen.
//
// So this is the ratchet, not the scanner. **An empty baseline does not mean the app is clean**; it
// means nothing the rule can see is unnamed.
//
// `renderWithIntl` runs it after every render (`test-utils.tsx`), so all 100-odd component test
// files are the detector and no fixture exists for it to rot against. Today's unwired ids are in
// `test-descriptions.baseline.json`; `pnpm descriptions:baseline` lowers it and refuses to raise
// it (D67). Not part of the app.
import { appendFileSync } from 'node:fs'

import baseline from './test-descriptions.baseline.json'

const SUFFIX = '-description'

/** Where a baseline id is written down, and where the lowering script collects what it finds. */
export const BASELINE_FILE = 'apps/web/src/test-descriptions.baseline.json'

/** The ids allowed to go unnamed today, as the baseline file holds them. */
export const BASELINED: readonly string[] = baseline

/**
 * React's `useId` makes ids like `_r_28_-bill`, which change with the tree around them, so the
 * baseline holds the stable part: everything after the generated prefix. A hand-written id has no
 * prefix and is its own key. The three spellings are React's own over its versions (`_r_<n>_`
 * today, `«r0»` and `:r0:` before it), kept together so an upgrade does not quietly turn every
 * generated id into a key of its own.
 */
export function baselineKey(id: string): string {
  return id.replace(/^(?:_r_[0-9a-z]+_|«[^»]*»|:[^:]*:)-?/, '')
}

/** One control that draws a description, and whether it names it. */
export interface DescribedControl {
  /** The description element's id, as rendered. */
  readonly descriptionId: string
  /** The control's id, as rendered. */
  readonly controlId: string
  /** The baseline's key for it, with any `useId` prefix taken off. */
  readonly key: string
  /** Whether the control's `aria-describedby` names the description. */
  readonly named: boolean
}

/** What counts as a field of its own when asking whether a box holds only one. */
const FIELDS = 'input, select, textarea, [role="switch"], [role="checkbox"], [role="combobox"]'

const isNamed = (control: Element, id: string): boolean =>
  id !== '' && (control.getAttribute('aria-describedby') ?? '').split(/\s+/).includes(id)

/**
 * The muted lines of a plain field box: a label, its control and a `<p>` side by side. A box with a
 * second field is left alone, as the line may be about the two together.
 */
function fieldBoxLines(root: Document | Element): DescribedControl[] {
  const owner = root.ownerDocument ?? (root as Document)
  const found: DescribedControl[] = []
  for (const label of root.querySelectorAll('label[for]')) {
    const box = label.parentElement
    const controlId = label.getAttribute('for') ?? ''
    const control = owner.getElementById(controlId)
    if (box === null || control === null || !box.contains(control)) continue
    // A hidden native twin (Radix draws one beside its switch in a form) is not a second field.
    const others = [...box.querySelectorAll(FIELDS)].filter(
      (field) => field !== control && field.getAttribute('aria-hidden') !== 'true',
    )
    if (others.length > 0) continue
    for (const line of box.querySelectorAll(':scope > p.text-muted-foreground')) {
      found.push({
        descriptionId: line.id,
        controlId,
        key: baselineKey(controlId),
        named: isNamed(control, line.id),
      })
    }
  }
  return found
}

/** Every description in `root` whose control exists, named or not. */
export function describedControls(root: Document | Element = document): DescribedControl[] {
  const owner = root.ownerDocument ?? (root as Document)
  const found: DescribedControl[] = []
  for (const line of root.querySelectorAll(`[id$="${SUFFIX}"]`)) {
    const descriptionId = line.id
    const controlId = descriptionId.slice(0, -SUFFIX.length)
    if (controlId === '') continue
    const control = owner.getElementById(controlId)
    // No control with that id: a row showing a saved value, or a description of something other
    // than one control. Nothing to require.
    if (control === null) continue
    const named = isNamed(control, descriptionId)
    found.push({ descriptionId, controlId, key: baselineKey(controlId), named })
  }
  return [...found, ...fieldBoxLines(root)]
}

/** What is wrong in `root`: ids that go unnamed off the baseline, and baselined ids now named. */
export function descriptionProblems(
  root: Document | Element = document,
  allowed: readonly string[] = BASELINED,
): { readonly unnamed: string[]; readonly fixed: string[] } {
  const unnamed: string[] = []
  const fixed: string[] = []
  for (const control of describedControls(root)) {
    if (control.named) {
      if (allowed.includes(control.key)) fixed.push(control.key)
    } else if (!allowed.includes(control.key)) unnamed.push(control.key)
  }
  // A key with one line named and another not is not fixed yet.
  return {
    unnamed: [...new Set(unnamed)].sort(),
    fixed: [...new Set(fixed)].filter((key) => !unnamed.includes(key)).sort(),
  }
}

/** The words a person who has just hit this gets, so they do not have to find the ticket. */
export function descriptionMessage(problems: {
  readonly unnamed: readonly string[]
  readonly fixed: readonly string[]
}): string | null {
  const lines: string[] = []
  if (problems.unnamed.length > 0) {
    lines.push(
      `A settings row draws a description no control names (#1003): ${problems.unnamed.join(', ')}.`,
      `Put \`aria-describedby="<id>${SUFFIX}"\` on the control with that id, so a screen reader`,
      'reads the line under the label with the field rather than the label alone. Where there is a',
      'problem id too, that one goes first. If the line truly is not about that control, lower the',
      `baseline instead: \`pnpm descriptions:baseline\` rewrites ${BASELINE_FILE}.`,
    )
  }
  if (problems.fixed.length > 0) {
    lines.push(
      `These are wired now and the baseline still allows them (#1003): ${problems.fixed.join(', ')}.`,
      `Run \`pnpm descriptions:baseline\` to take them out: it only ever shrinks (D67).`,
    )
  }
  return lines.length === 0 ? null : lines.join('\n')
}

/** Throws with that message where there is one. This is the rule; nothing turns it off. */
export function checkDescriptions(root: Document | Element = document): void {
  const message = descriptionMessage(descriptionProblems(root))
  if (message !== null) throw new Error(message)
}

/** Writes every unnamed id in `root` to `path`, for the lowering script. Throws nothing. */
export function collectDescriptions(path: string, root: Document | Element = document): void {
  const unnamed = [
    ...new Set(
      describedControls(root)
        .filter((control) => !control.named)
        .map((control) => control.key),
    ),
  ]
  if (unnamed.length > 0) appendFileSync(path, unnamed.map((key) => `${key}\n`).join(''))
}

/**
 * Where a collecting run is writing, or null for an ordinary one. Read once, at load: the mode
 * belongs to the whole run and not to a test that happens to set the variable.
 */
const COLLECTING: string | null = process.env.RESTRO_DESCRIPTIONS_COLLECT || null

/**
 * What `renderWithIntl` calls after every render: the rule, or the collection where
 * `RESTRO_DESCRIPTIONS_COLLECT` names a file, so the lowering script sees every id in one pass
 * rather than only the first. Collecting is deliberately **not** what `checkDescriptions` does: a
 * test that asserts the rule throws must go on asserting it in either mode, and DOM a test draws
 * to exercise the rule is not the app's and has no business in the baseline.
 */
export function auditDescriptions(root: Document | Element = document): void {
  if (COLLECTING === null) checkDescriptions(root)
  else collectDescriptions(COLLECTING, root)
}
