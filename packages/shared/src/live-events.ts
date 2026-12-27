/** The SSE `event:` names on `GET /api/live`, one per kind of live update. */
export type LiveEventType =
  | 'detection'
  | 'stage-run'
  | 'stage-run-deleted'
  | 'stage-run-split'
  /** `{ entryId, stageId, dns }`: a DNS row written (`dns: true`) or deleted. */
  | 'dns'
  | 'gate'
  | 'gate-pairing'
  | 'gate-updates'
  | 'pending-detections'
  | 'awaiting-detections'
  | 'rally'
  /** `{ stageId }`: its stage or start order changed, slot times included. */
  | 'stage'
  /**
   * `{ entryId }`: an entry added or edited, a penalty given or deleted. Null
   * for a class or penalty type, which touches any entry. Only the id, since
   * the public stream carries them and an entry has transponders.
   */
  | 'entry'
  | 'penalty';

/**
 * How often `/api/live` sends a `ping` when nothing else happens. A Wi-Fi that
 * drops without closing the connection raises no error in the browser, so
 * missing pings are the only sign.
 */
export const LIVE_PING_MS = 10_000;
