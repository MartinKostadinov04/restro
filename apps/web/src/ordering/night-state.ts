// What the End of night page says about the night's own state, as message keys (#564, #559).
// One rule, so a test can hold it: the line under the date never promises a closing hour once staff
// ended the night, and the reservation counts are called "so far" while the night is still going,
// because closing it will also settle the parties still waiting (the dialogue's forecast).

export type NightStateLine =
  | { readonly key: 'nt_live'; readonly time: string }
  | { readonly key: 'nt_ended'; readonly time: string }
  | { readonly key: 'nt_ended_plain' }
  | { readonly key: 'nt_closed'; readonly time: string }

/** The line under the date: going on, ended by staff (and when), or closed at the day's end. */
export function nightStateLine(night: {
  readonly today: boolean
  readonly ended: boolean
  readonly endedAt: string | null
  readonly dayEndsAt: string
}): NightStateLine {
  if (night.ended) {
    return night.endedAt === null
      ? { key: 'nt_ended_plain' }
      : { key: 'nt_ended', time: night.endedAt }
  }
  return night.today
    ? { key: 'nt_live', time: night.dayEndsAt }
    : { key: 'nt_closed', time: night.dayEndsAt }
}

/** True while the reservation counts are the record so far, not the night's final numbers. */
export function reservationsAreSoFar(night: {
  readonly today: boolean
  readonly ended: boolean
}): boolean {
  return night.today && !night.ended
}
