// The order of a POS venue's tables in the Table manager (D194 §9): 5, 5а and 5б sit together, and
// 10 comes after 9, not after 1. A natural sort on the POS's own name for the table (its number).
// Pure: no I/O.

const collator = new Intl.Collator('bg', { numeric: true, sensitivity: 'base' })

/** Compares two table names naturally; a table with no name goes last. */
export function compareTableNames(a: string | null, b: string | null): number {
  if (a === null || a.trim() === '') return b === null || b.trim() === '' ? 0 : 1
  if (b === null || b.trim() === '') return -1
  return collator.compare(a, b)
}

/** The name the POS gives a table, for sorting: its number, else the name shown for it. */
export function posNameOf(row: {
  readonly number: string | null
  readonly shownAs: string | null
}): string | null {
  return row.number ?? row.shownAs
}
