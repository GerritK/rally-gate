import {
  type ApiErrorBody,
  ApiErrorCode,
  type RallyStatus,
} from '@rally-gate/shared';
import { t } from '@rally-gate/ui';
import { ref } from 'vue';
import { eventName } from '../format';
import { fetchSession, session } from './auth';
import {
  API_BASE,
  ApiError,
  apiFetch,
  deleteRequest,
  postJson,
  postRequest,
} from './client';

export interface EventFile {
  file: string;
  /** Null, as the next three, when the file doesn't tell. */
  name: string | null;
  date: string | null;
  location: string | null;
  status: RallyStatus | null;
  /** When it was last opened, closed or changed. */
  modifiedAt: string;
  /** Copies the server made of it when a stage or the rally closed, or
   *  before a new version opened it. */
  backups: number;
}

export interface EventInfo {
  /** The open event's file name. Null in the lobby. */
  file: string | null;
  /** What a start without the lobby would open. */
  last: string | null;
  /** False when the event is fixed by config (DB_PATH, dev loop). */
  switchable: boolean;
  events: EventFile[];
  /** Why the server is in the lobby instead of the event it should have
   *  opened. */
  notOpened: ApiErrorBody | null;
}

export function fetchEventInfo(): Promise<EventInfo> {
  return apiFetch('/event');
}

export function createEvent(input: {
  name: string;
  date: string;
}): Promise<{ file: string }> {
  return postJson('/event', input);
}

export function openEvent(file: string): Promise<{ file: string }> {
  return postJson('/event/open', { file });
}

/** The copy from before an update, of an event this version refuses. */
export function openEventCopy(file: string): Promise<{ file: string }> {
  return postJson('/event/open-copy', { file });
}

/** A consistent copy, also of the open event; organiser only. */
export const downloadUrl = (file: string) =>
  `${API_BASE}/event/${encodeURIComponent(file)}/download`;

/** Lands in the folder, not opened. `replace` overwrites one of that name. */
export function importEvent(
  file: File,
  replace: boolean,
): Promise<{ file: string }> {
  const query = new URLSearchParams({ file: file.name });
  if (replace) query.set('replace', 'true');
  return apiFetch(`/event/import?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
}

export function deleteEvent(file: string, backups: boolean): Promise<void> {
  return deleteRequest(
    `/event/${encodeURIComponent(file)}${backups ? '?backups=true' : ''}`,
  );
}

/** What `EventSwitchOverlay` says while the server is away for a switch. */
export const switching = ref<string | null>(null);

/** Loads `path` afresh once the server is back on the new event: every page
 *  holds the old event's data. */
export async function switchEvent(
  request: () => Promise<{ file: string }>,
  path: string,
): Promise<void> {
  const { file } = await request();
  await follow(file, t('setup.opening', { name: eventName(file) }));
  location.assign(path);
}

/** Back to the start screen. An invited organiser's login stays behind with
 *  the event, so there the next step is the password. */
export async function closeEvent(name: string): Promise<void> {
  await postRequest('/event/close');
  await follow(null, t('events.closing', { name }));
  await fetchSession();
  location.assign(session.value?.role ? '/lobby' : '/login');
}

/**
 * The request answers before the switch, and the server is gone for a moment.
 * Resolves once it is back on `file`, or in the lobby for null.
 */
async function follow(file: string | null, text: string): Promise<void> {
  switching.value = text;
  // Back, but an invitation's login was the other event's.
  const loggedOut = file
    ? ApiErrorCode.LOGIN_REQUIRED
    : ApiErrorCode.NO_EVENT_OPEN;
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      if ((await fetchEventInfo()).file === file) return;
    } catch (err) {
      if (err instanceof ApiError && err.code === loggedOut) return;
      // still switching
    }
  }
  switching.value = null;
  throw new Error(
    file ? t('setup.serverNotBack', { file }) : t('update.serverNotBack'),
  );
}

/** Gates this computer remembers across events (standalone only). */
export interface KnownGate {
  id: string;
  name: string;
}

export function fetchKnownGates(): Promise<KnownGate[]> {
  return apiFetch('/event/known-gates');
}

export function forgetKnownGate(id: string): Promise<void> {
  return deleteRequest(`/event/known-gates/${id}`);
}
