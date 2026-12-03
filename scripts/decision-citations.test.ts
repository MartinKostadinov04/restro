import { describe, expect, it } from 'vitest'

import { citationProblems } from './decision-citations.ts'

// The guard scans this file too, so a citation that must fail is built here, never written out.
const d = (n: number) => `D${n}`
const range = (a: number, b: number | string, dash = '-', gap = '') =>
  `${d(a)}${gap}${dash}${gap}${b}`

// Files 1 to 10, so 153 is a decision on another branch.
const files = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
// A gap: 1 to 3 and 7 to 10 exist, 4 to 6 do not.
const gapped = new Set([1, 2, 3, 7, 8, 9, 10])

describe('citationProblems', () => {
  it('passes a lone citation with a file and fails one without', () => {
    expect(citationProblems(`see ${d(5)} and ${d(10)}`, files)).toEqual([])
    expect(citationProblems(`see ${d(153)}`, files)).toEqual([`${d(153)} has no file`])
  })

  it('reads #D76, ID76, a.D76, D-76 and D0 as no citation', () => {
    expect(citationProblems('#D76 ID76 a.D76 D-76 D0 D1234', files)).toEqual([])
  })

  it('passes a range with a file at both ends, with any dash and spacing', () => {
    for (const dash of ['-', '–', '—']) {
      for (const gap of ['', ' ']) {
        expect(citationProblems(range(1, d(10), dash, gap), files)).toEqual([])
        expect(citationProblems(range(1, 10, dash, gap), files)).toEqual([])
      }
    }
    expect(citationProblems(range(1, d(10)), gapped)).toEqual([])
  })

  it('fails a range whose upper end has no file, hyphen or not, even above the newest', () => {
    for (const dash of ['-', '–', '—']) {
      const r = range(1, d(153), dash)
      expect(citationProblems(r, files)).toEqual([`"${r}": ${d(153)} has no file`])
      const bare = range(1, 153, dash, ' ')
      expect(citationProblems(bare, files)).toEqual([`"${bare}": ${d(153)} has no file`])
    }
  })

  it('fails a range whose upper end sits inside a gap', () => {
    const r = range(1, d(5))
    expect(citationProblems(r, gapped)).toEqual([`"${r}": ${d(5)} has no file`])
  })

  it('fails a range whose lower end has no file', () => {
    const r = range(12, d(15))
    expect(citationProblems(r, files)).toEqual([`"${r}": ${d(12)} has no file`])
    const g = range(4, d(8), '–')
    expect(citationProblems(g, gapped)).toEqual([`"${g}": ${d(4)} has no file`])
  })

  it('fails a range that does not go up', () => {
    const down = range(5, d(3))
    expect(citationProblems(down, files)).toEqual([`"${down}": a range must go up`])
    const same = range(5, d(5))
    expect(citationProblems(same, files)).toEqual([`"${same}": a range must go up`])
  })
})
