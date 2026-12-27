import type { ApiErrorBody } from './api-error';

/** The latest release, when it is newer than the running server. */
export interface AvailableUpdate {
  version: string;
  /** One line per change, as in the release notes. */
  changes: string[];
  /** The release's page, for a download by hand. */
  url: string;
  /** Needs a newer launcher (`minLauncher`), so only a download by hand helps. */
  launcherTooOld: boolean;
}

export interface UpdateState {
  /**
   * An update or going back under way. A server that was restarted for it
   * answers null again.
   */
  progress: {
    version: string;
    step: 'download' | 'unpack' | 'restart';
    /** Of the download. */
    percent: number;
  } | null;
  /** Why the last update stopped; nothing was changed then. */
  error: ApiErrorBody | null;
  /** The version that should run but didn't start, so this one runs. */
  notStarted: string | null;
  /** What "Back to" offers, and the events that version can't open any more. */
  previous: { version: string; events: string[] } | null;
}
