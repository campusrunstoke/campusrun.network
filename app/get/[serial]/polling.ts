/**
 * How the loading page paces its "was the pass added yet?" checks. Quick at first, while
 * Apple's Add sheet is open; slower after; and after a few minutes it stops checking on a
 * timer altogether, so a tab left open doesn't keep asking for as long as it lives.
 * (Coming back to the page still checks once — see PassLoader.)
 */
export const FIRST_CHECK_MS = 1500;
const FAST_FOR_MS = 30_000;
const FAST_EVERY_MS = 1500;
const SLOW_EVERY_MS = 3000;
export const POLL_FOR_MS = 3 * 60_000;

/** Milliseconds until the next check, given how long the page has been open. Null = stop. */
export function nextCheckIn(ageMs: number): number | null {
  if (ageMs >= POLL_FOR_MS) return null;
  return ageMs < FAST_FOR_MS ? FAST_EVERY_MS : SLOW_EVERY_MS;
}
