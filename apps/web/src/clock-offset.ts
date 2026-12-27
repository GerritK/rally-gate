/** Drift between two devices is slow; this catches what a step check can't. */
export const RESYNC_MS = 60_000;
/** Anything above a timer's jitter: a set clock, or a device back from sleep. */
const STEP_MS = 500;

/** `clock` is this device's, `steady` runs on evenly whatever is done to it. */
interface Reading {
  clock: number;
  steady: number;
}

/** Whether the server's clock should be asked again. */
export function resyncDue(last: Reading, now: Reading): boolean {
  const passed = now.steady - last.steady;
  return (
    passed >= RESYNC_MS || Math.abs(now.clock - last.clock - passed) > STEP_MS
  );
}

/**
 * The offset to go on with. The true one is within half the round trip of what
 * was measured, so an answer over a slow Wi-Fi that doesn't contradict the
 * current offset is no reason to make the clock on screen jump.
 */
export function nextOffset(
  current: number,
  measured: number,
  roundTripMs: number,
): number {
  return Math.abs(measured - current) > roundTripMs / 2 ? measured : current;
}
