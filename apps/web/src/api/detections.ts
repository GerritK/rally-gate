import type { TransponderKind } from '@rally-gate/shared';
import { apiFetch, postJson, postRequest } from './client';

export interface DetectionEventRecord {
  eventId: string;
  gateId: string;
  /** Null for a passing the gate couldn't identify (a light barrier). */
  transponderId: string | null;
  /** What read `transponderId`; null along with it. */
  transponderKind: TransponderKind | null;
  entryId: string | null;
  /** Unidentified passing at a live gate, waiting for a marshal. */
  awaitingEntry?: boolean;
  timestampGate: string;
  timestampServer: string;
  /** Clock correction applied to `timestampGate`, in ms (0 if none). */
  clockCorrectionMs?: number;
  /** False when the rule engine failed on this detection — stored, but not
   * turned into timing. See `fetchPendingDetections`. */
  processed?: boolean;
}

/** The 100 most recent, newest first; one gate's with `gateId`. */
export function fetchRecentDetections(
  gateId?: string,
): Promise<DetectionEventRecord[]> {
  return apiFetch(
    gateId ? `/detections?gateId=${encodeURIComponent(gateId)}` : '/detections',
  );
}

/**
 * Detections that exist in the database but produced no timing, because rule
 * application failed. Non-empty means passings are missing from the results.
 * The server retries these periodically on its own.
 */
export function fetchPendingDetections(): Promise<DetectionEventRecord[]> {
  return apiFetch('/detections/pending');
}

/** Retry now instead of waiting for the server's periodic sweep. */
export function retryPendingDetections(): Promise<{ recovered: number }> {
  return postRequest('/detections/pending/retry');
}

/** Entry ids waiting at the stage's start, from its pre-start gates. */
export function fetchAtStart(stageId: string): Promise<string[]> {
  return apiFetch(
    `/detections/at-start?stageId=${encodeURIComponent(stageId)}`,
  );
}

/** Passings a gate saw but couldn't identify, oldest first. */
export function fetchAwaitingDetections(): Promise<DetectionEventRecord[]> {
  return apiFetch('/detections/awaiting-entry');
}

/** 409s when the rules would time nothing, e.g. a finish before its start. */
export function assignEntryToDetection(
  eventId: string,
  entryId: string,
): Promise<DetectionEventRecord> {
  return postJson(`/detections/${encodeURIComponent(eventId)}/assign`, {
    entryId,
  });
}

export function dismissDetection(
  eventId: string,
): Promise<DetectionEventRecord> {
  return postRequest(`/detections/${encodeURIComponent(eventId)}/dismiss`);
}
