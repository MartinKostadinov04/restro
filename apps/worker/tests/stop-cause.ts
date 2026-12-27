// The stored link from each payment's ending to the Log entry of what stopped it (#1290), for the
// worker's suites.

/** What an ending entry says it ended by, as `entry > what stopped it`. */
export function stopCauses(
  query: <Row extends object>(sql: string, params?: unknown[]) => Promise<Row[]>,
) {
  /** Every ending entry of the payment and of its cards, each once: `none` has no link. */
  return async (paymentId: string): Promise<string[]> => {
    const rows = await query<{ link: string }>(
      `select distinct ending.kind || ' > ' || coalesce(cause.kind || ':' || cause.reason, 'none')
              as link
         from restro.log_entries ending
         left join restro.log_entries cause
           on cause.seq = ending.cause_seq and cause.venue_id = ending.venue_id
        where ending.payment_id = $1
          and ending.to_state in ('cancelling', 'releasing', 'released', 'not_charged', 'not_held')
          and ending.from_state is distinct from ending.to_state
        order by link`,
      [paymentId],
    )
    return rows.map((row) => row.link)
  }
}

/** What the entry of each stop reads as, on the right of a link. */
export const STOPPED_BY = {
  removal: 'payment_account.removed:access_removed',
  outage: 'alert.raised:paying_paused',
  restriction: 'settings.changed:payments_lost',
} as const
