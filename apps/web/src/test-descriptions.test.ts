// @vitest-environment jsdom
// The guardrail's own rule, tested on DOM it is given rather than on the app: what counts as a
// description a control must name, what is exempt by construction, and what the person who hits it
// is told. These assertions are the reason #1003's check can be trusted per control — a guardrail
// that looks like coverage without being it is worse than none.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  baselineKey,
  checkDescriptions,
  collectDescriptions,
  describedControls,
  descriptionMessage,
  descriptionProblems,
} from './test-descriptions'

afterEach(() => {
  document.body.innerHTML = ''
})

/** Puts the markup in the document and hands back nothing: every function here reads `document`. */
function draw(html: string) {
  document.body.innerHTML = html
}

describe('what counts as a description a control must name', () => {
  it('asks nothing of a description whose control does not exist', () => {
    // A row showing a saved value to a role that may not change it, and a card's own line: both
    // draw a description with no control of that id, so neither is anybody's to name.
    draw(`
      <p id="rs-hold-description">It is also the shortest gap.</p>
      <span>120 min</span>
      <p id="card-description">What this card is for.</p>
    `)
    expect(describedControls()).toEqual([])
    expect(descriptionProblems()).toEqual({ unnamed: [], fixed: [] })
  })

  it('reports a control that draws a description and does not name it', () => {
    draw(`
      <p id="rs-past-description">Whoever holds the right can then add.</p>
      <button id="rs-past" role="switch"></button>
    `)
    expect(descriptionProblems(document, []).unnamed).toEqual(['rs-past'])
  })

  it('is satisfied where the control names it', () => {
    draw(`
      <p id="rs-past-description">Whoever holds the right can then add.</p>
      <button id="rs-past" aria-describedby="rs-past-description"></button>
    `)
    expect(descriptionProblems(document, []).unnamed).toEqual([])
  })

  // The problem-first order #991 established: the attribute carries both ids, and the description
  // is named among them rather than instead of them.
  it('is satisfied where a problem is named first and the description with it', () => {
    draw(`
      <p id="rs-hold-description">It is also the shortest gap.</p>
      <p id="rs-hold-problem">Between 1 and 1440.</p>
      <input id="rs-hold" aria-describedby="rs-hold-problem rs-hold-description" />
    `)
    expect(descriptionProblems(document, []).unnamed).toEqual([])
  })

  // Naming some other line is not naming this one: the point is read, not the attribute's presence.
  it('reports a control that names a different line and not its description', () => {
    draw(`
      <p id="rs-auto-description">Confirm by itself every booking.</p>
      <p id="rs-auto-why">Only where the guest picked their own spot.</p>
      <button id="rs-auto" aria-describedby="rs-auto-why"></button>
    `)
    expect(descriptionProblems(document, []).unnamed).toEqual(['rs-auto'])
  })

  it('finds every one of them, not the first', () => {
    draw(`
      <p id="a-description">A.</p><input id="a" />
      <p id="b-description">B.</p><input id="b" />
      <p id="c-description">C.</p><input id="c" aria-describedby="c-description" />
    `)
    expect(descriptionProblems(document, []).unnamed).toEqual(['a', 'b'])
  })
})

describe('a muted line in a field box, with no id (#1005)', () => {
  const box = (line: string, control = '<input id="f" />', more = '') =>
    `<div><label for="f">Name</label>${control}${more}${line}</div>`

  it('is reported where the control does not name it', () => {
    draw(box('<p class="text-xs text-muted-foreground">Only you see it.</p>'))
    expect(descriptionProblems(document, []).unnamed).toEqual(['f'])
  })

  it('is satisfied where the control names it, whatever the id', () => {
    draw(
      box(
        '<p id="f-help" class="text-muted-foreground">Only you see it.</p>',
        '<input id="f" aria-describedby="f-help" />',
      ),
    )
    expect(descriptionProblems(document, []).unnamed).toEqual([])
  })

  it('asks nothing of a box with a second field, or of a line that is not muted', () => {
    draw(box('<p class="text-muted-foreground">Both.</p>', '<input id="f" />', '<input id="g" />'))
    expect(descriptionProblems(document, []).unnamed).toEqual([])
    draw(box('<p class="text-destructive">Wrong.</p>'))
    expect(descriptionProblems(document, []).unnamed).toEqual([])
  })
})

describe('the baseline', () => {
  it('allows an id written down, and reports one that is wired now', () => {
    draw(`
      <p id="old-description">Not named yet.</p><input id="old" />
      <p id="done-description">Named.</p><input id="done" aria-describedby="done-description" />
    `)
    expect(descriptionProblems(document, ['old', 'done'])).toEqual({
      unnamed: [],
      fixed: ['done'],
    })
  })

  // React's `useId` changes with the tree around it, so the stable part is what is written down.
  it('writes a generated id down without its generated part', () => {
    // `_r_28_` is what React makes here today; the other two are what it made before, kept so an
    // upgrade cannot turn every generated id into a key of its own without a test saying so.
    expect(baselineKey('_r_28_-bill')).toBe('bill')
    expect(baselineKey('«r0»-bill')).toBe('bill')
    expect(baselineKey(':r2:-pay')).toBe('pay')
    expect(baselineKey('rs-hold')).toBe('rs-hold')
  })

  it('reads a generated id against the baseline by that stable part', () => {
    draw(`
      <p id="_r_7_-bill-description">Guests see this once the till is connected.</p>
      <button id="_r_7_-bill"></button>
    `)
    expect(descriptionProblems(document, []).unnamed).toEqual(['bill'])
    expect(descriptionProblems(document, ['bill']).unnamed).toEqual([])
  })
})

describe('what the person who hits it is told', () => {
  it('names the id and both of the legitimate moves', () => {
    const message = descriptionMessage({ unnamed: ['rs-past'], fixed: [] }) ?? ''
    expect(message).toContain('rs-past')
    expect(message).toContain('aria-describedby="<id>-description"')
    expect(message).toContain('pnpm descriptions:baseline')
    expect(message).toContain('#1003')
  })

  it('says to lower the baseline where an id is wired and still written down', () => {
    const message = descriptionMessage({ unnamed: [], fixed: ['rs-past'] }) ?? ''
    expect(message).toContain('wired now')
    expect(message).toContain('pnpm descriptions:baseline')
  })

  it('says nothing where there is nothing to say', () => {
    expect(descriptionMessage({ unnamed: [], fixed: [] })).toBeNull()
  })

  // An id of this file's own invention, so the assertion says nothing about the baseline's contents
  // and does not change meaning the day a real id leaves it.
  it('throws that message, so a render carrying one cannot pass', () => {
    draw(`
      <p id="no-such-control-description">The line nobody names.</p>
      <button id="no-such-control"></button>
    `)
    expect(() => checkDescriptions()).toThrow(/no-such-control/)
  })

  // The rule throws in a collecting run too, which is why collecting is a function of its own and
  // not a mode of this one. The first version read the environment variable here, and a collecting
  // run then both failed this test and wrote this file's invented id into the baseline it was
  // generating — DOM drawn to exercise the rule is not the app's.
  it('throws in a collecting run as well, and collecting is somewhere else', () => {
    draw(`
      <p id="no-such-control-description">The line nobody names.</p>
      <button id="no-such-control"></button>
    `)
    const file = join(mkdtempSync(join(tmpdir(), 'restro-collect-test-')), 'ids.txt')
    writeFileSync(file, '')
    collectDescriptions(file)
    expect(readFileSync(file, 'utf8')).toBe('no-such-control\n')
    expect(() => checkDescriptions()).toThrow(/no-such-control/)
    rmSync(dirname(file), { recursive: true, force: true })
  })
})
