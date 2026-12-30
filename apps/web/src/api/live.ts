import type {
  DidNotStart,
  GatePairingState,
  GateUpdates,
  LiveEventType,
  RallyStatus,
} from '@rally-gate/shared';
import { notifyError } from '@rally-gate/ui';
import { onMounted, onUnmounted, ref } from 'vue';
import { keepConnected } from '../live-connection';
import { API_BASE } from './client';
import type { DetectionEventRecord } from './detections';
import type { Gate } from './gates';
import { applyRallyInfo, fetchRallyInfo, type RallyInfo } from './rally-info';
import type { StageRun, StageSplit } from './stage-runs';

interface LivePayloads {
  detection: DetectionEventRecord;
  'stage-run': StageRun;
  'stage-run-deleted': { id: string; stageId: string };
  'stage-run-split': StageSplit;
  dns: DidNotStart & { dns: boolean };
  gate: Gate;
  'gate-pairing': GatePairingState;
  'gate-updates': GateUpdates;
  'pending-detections': { pending: DetectionEventRecord[] };
  'awaiting-detections': { awaiting: DetectionEventRecord[] };
  rally: RallyInfo & { status: RallyStatus };
  stage: { stageId: string };
  entry: { entryId: string | null };
  penalty: { entryId: string | null };
}

export type LiveHandlers = {
  [K in LiveEventType]?: (data: LivePayloads[K]) => unknown;
};

/**
 * A stream handler is no Vue event handler: a reload it starts that fails
 * would vanish and leave stale times on screen without a word. So a handler
 * returns its promise (never `void reload()`), and a rejection is reported.
 */
function reported<T>(handler: (data: T) => unknown): (data: T) => void {
  return (data) => {
    new Promise((resolve) => resolve(handler(data))).catch(notifyError);
  };
}

/**
 * The open page's stream, for the app bar: `null` when the page has none.
 * Without it a dropped connection is silent and the page shows stale times.
 * Read off the page's own stream, never a second one: a browser allows six
 * connections per host, and every dashboard tab already holds one.
 */
export const liveStatus = ref<'connecting' | 'live' | 'offline' | null>(null);

/**
 * One EventSource per page, whatever it listens to — see the server's
 * LiveController for why a stream per kind freezes the dashboard.
 *
 * `onOpen` fires on the first connect and on every reconnect, i.e. exactly
 * when events may have been missed, so it is where a page refetches. Every
 * stream also keeps the rally's status current for the app bar.
 *
 * Returns the function that closes it.
 */
export function openLiveStream(
  handlers: LiveHandlers,
  onOpen: () => unknown,
): () => void {
  liveStatus.value = 'connecting';
  const close = keepConnected(
    () => {
      const source = new EventSource(`${API_BASE}/live`);
      for (const [type, handler] of Object.entries({
        rally: applyRallyInfo,
        ...handlers,
      })) {
        const report = reported(handler as (data: unknown) => unknown);
        source.addEventListener(type, (e) =>
          report(JSON.parse((e as MessageEvent).data)),
        );
      }
      return source;
    },
    () => {
      liveStatus.value = 'live';
      reported(fetchRallyInfo)(undefined);
      reported(onOpen)(undefined);
    },
    () => (liveStatus.value = 'offline'),
  );
  return () => {
    close();
    liveStatus.value = null;
  };
}

/** Applies a pushed item to a loaded list: replaced where `key` matches,
 *  else added — at the front for a newest-first list. */
export function upsert<T>(
  list: T[],
  item: T,
  key: keyof T,
  { first = false } = {},
): void {
  const index = list.findIndex((existing) => existing[key] === item[key]);
  if (index !== -1) list[index] = item;
  else if (first) list.unshift(item);
  else list.push(item);
}

/** `openLiveStream` for as long as the page is up. */
export function useLiveStream(
  handlers: LiveHandlers,
  onOpen: () => unknown,
): void {
  let close: () => void;
  onMounted(() => (close = openLiveStream(handlers, onOpen)));
  onUnmounted(() => close());
}

/** For a page of results, small enough to refetch on anything that moves them. */
export function onResultChange(refresh: () => unknown): LiveHandlers {
  return {
    'stage-run': refresh,
    'stage-run-deleted': refresh,
    'stage-run-split': refresh,
    dns: refresh,
    stage: refresh,
    entry: refresh,
    penalty: refresh,
  };
}
