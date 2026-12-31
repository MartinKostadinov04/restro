// What the write checks share (`checks-write.ts`, `checks-close.ts`): reading a table back, and
// putting an outcome into words. Not part of the kit's public face.

import { type PosRef, samePosRef } from '../pos-ref'
import type { PosBill, TableBills, WriteOutcome } from '../schemas'
import { kitContext } from './checks-read'
import type { WriteHarness } from './harness'

export const HOUR = 3_600_000

export async function readComplete(
  harness: WriteHarness,
  table: PosRef,
): Promise<TableBills | string> {
  const reading = await harness.connector.readTable(kitContext(harness), table)
  return reading.complete ? reading.value : `the table read incomplete: ${reading.reason}`
}

export function outcomeProblems(
  schema: { safeParse(v: unknown): { success: boolean; error?: unknown } },
  label: string,
  outcome: unknown,
): string[] {
  const parsed = schema.safeParse(outcome)
  return parsed.success ? [] : [`${label} does not match its schema: ${String(parsed.error)}`]
}

export function describe(outcome: WriteOutcome<unknown>): string {
  return outcome.kind === 'refused' ? `refused ${outcome.refusal.code}` : outcome.kind
}

export const findBill = (bills: TableBills, ref: PosRef): PosBill | undefined =>
  bills.bills.find((bill) => samePosRef(bill.ref, ref))
