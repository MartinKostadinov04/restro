// How the decisions guard (scripts/decisions.test.ts, D67) reads decision citations in text.
//
// A lone citation is "D76". A range is "D<a>", optional spaces, a dash (-, en dash or em dash),
// optional spaces, then "D<b>" or a bare "<b>", as in "D1-D153", "D1 – D153" or "D40-42".
// "#D76", "ID76", "a.D76", "D-76" and "D0" are no citation. Decisions start at D1.
// A number that has no file on this branch (it lives on another) is written without the D.

// "D76" but not a hex colour (#D76), an identifier (ID76, _D76, a.D76, D-76) or a longer word.
const NUM = '[1-9]\\d{0,2}'
export const LONE_CITATION = new RegExp(`(?<![#\\w.-])D(${NUM})(?![\\w-])`, 'g')
const RANGE = new RegExp(
  `(?<![#\\w.-])D(${NUM})[ \\t]*[-\\u2013\\u2014][ \\t]*(?:D(${NUM})|(${NUM}))(?![\\w-])`,
  'g',
)

/**
 * The problems with the decision citations in one text, given the numbers of the decision files.
 * A lone D<n> needs a file. A range needs a < b and a file for both D<a> and D<b>; the numbers
 * between the ends are not checked.
 */
export function citationProblems(text: string, files: ReadonlySet<number>): string[] {
  const problems: string[] = []
  const rest = text.replace(
    RANGE,
    (whole: string, from: string, dEnd?: string, bareEnd?: string) => {
      const a = Number(from)
      const b = Number(dEnd ?? bareEnd)
      const label = whole.replace(/\s+/g, ' ')
      if (a >= b) problems.push(`"${label}": a range must go up`)
      else if (!files.has(a)) problems.push(`"${label}": D${a} has no file`)
      else if (!files.has(b)) problems.push(`"${label}": D${b} has no file`)
      return ' '.repeat(whole.length)
    },
  )
  for (const m of rest.matchAll(LONE_CITATION)) {
    if (!files.has(Number(m[1]))) problems.push(`D${m[1]} has no file`)
  }
  return problems
}
