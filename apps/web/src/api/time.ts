import { ref } from 'vue';
import { nextOffset, resyncDue } from '../clock-offset';
import { apiFetch } from './client';

/** Server clock minus this device's. */
export const serverOffsetMs = ref(0);

const reading = () => ({ clock: Date.now(), steady: performance.now() });
/** Of the last answer; due until there is one. */
let synced = { clock: 0, steady: -Infinity };
let syncing = false;

/**
 * Server time in ms, ticking once a second — the clock gates sync to and
 * heartbeats are stamped with, so "online" and running times read off it,
 * not off a tablet's own clock. One timer for the whole app.
 */
export const serverNow = ref(Date.now());
const tick = () => (serverNow.value = Date.now() + serverOffsetMs.value);
setInterval(() => {
  tick();
  if (resyncDue(synced, reading())) void syncServerClock();
}, 1000);

/**
 * Halving the round trip assumes symmetric latency, which is plenty for a
 * clock read to the second. Without an answer the old offset stays, and the
 * next tick asks again.
 */
export async function syncServerClock(): Promise<void> {
  if (syncing) return;
  syncing = true;
  try {
    const sentAt = performance.now();
    const { now } = await apiFetch<{ now: string }>('/time', {
      signal: AbortSignal.timeout(5000),
    });
    synced = reading();
    const roundTripMs = synced.steady - sentAt;
    serverOffsetMs.value = nextOffset(
      serverOffsetMs.value,
      new Date(now).getTime() + roundTripMs / 2 - synced.clock,
      roundTripMs,
    );
    tick();
  } catch {
    // Offline: the app bar says so on every page with a live stream.
  } finally {
    syncing = false;
  }
}
