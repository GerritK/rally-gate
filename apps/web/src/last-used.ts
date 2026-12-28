const MINUTE_MS = 60_000;
const day = (at: Date) => new Date(at).setHours(0, 0, 0, 0);

/** "5 min. ago", "yesterday", "10/24": how one remembers when, not the time. */
export function lastUsed(at: Date, now: Date, locale: string): string {
  const relative = new Intl.RelativeTimeFormat(locale, {
    style: 'short',
    numeric: 'auto',
  });
  // Never in the future, whatever the file's date says.
  const minutes = Math.floor(
    Math.max(0, now.getTime() - at.getTime()) / MINUTE_MS,
  );
  if (minutes < 1) return relative.format(0, 'second');
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (day(at) === day(now)) {
    return relative.format(-Math.floor(minutes / 60), 'hour');
  }
  // Rounded: a day is 23 or 25 hours long when the clocks change.
  if (Math.round((day(now) - day(at)) / (24 * 60 * MINUTE_MS)) === 1) {
    return relative.format(-1, 'day');
  }
  return at.toLocaleDateString(locale, {
    day: '2-digit',
    month: '2-digit',
    ...(at.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  });
}
