/**
 * The fixed-offset zone (`Etc/GMT±n`, whole hours) in which it is between 11:30 and 12:30 at `at`.
 * A test whose clock runs some hours past the start stays inside one service day and one opening
 * with it, at any time of day; a real zone such as Europe/Sofia would be at 06:00–07:00 for an hour
 * a day.
 */
export function middayZone(at: Date): string {
  const utcHours = at.getUTCHours() + at.getUTCMinutes() / 60
  const shift = Math.round(12 - utcHours) // hours east of UTC that make it noon: -12 to 12
  if (shift === 0) return 'Etc/UTC'
  return `Etc/GMT${shift > 0 ? '-' : '+'}${Math.abs(shift)}` // the sign of Etc/GMT is inverted
}
