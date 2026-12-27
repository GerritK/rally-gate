import {
  ApiErrorCode,
  type AvailableUpdate,
  type UpdateState,
} from '@rally-gate/shared';
import { t } from '@rally-gate/ui';
import { session } from './auth';
import { ApiError, apiFetch, postRequest } from './client';

export function fetchUpdateState(): Promise<UpdateState> {
  return apiFetch('/update');
}

/** Takes up to a few seconds: the server asks GitHub. */
export async function fetchAvailableUpdate(): Promise<AvailableUpdate | null> {
  return (
    await apiFetch<{ update: AvailableUpdate | null }>('/update/available')
  ).update;
}

export function startUpdate(): Promise<void> {
  return postRequest('/update');
}

export function goBack(): Promise<void> {
  return postRequest('/update/back');
}

/**
 * Follows a switch to another version through the server's restart, then
 * reloads the page: it comes from that version too. Returns only when the
 * update failed before anything was switched.
 */
export async function followUpdate(
  onState: (state: UpdateState) => void,
): Promise<void> {
  let unanswered = 0;
  let inLobby = 0;
  for (;;) {
    try {
      const state = await fetchUpdateState();
      unanswered = 0;
      if (state.error) return onState(state);
      if (!state.progress) break;
      onState(state);
    } catch (err) {
      if (err instanceof ApiError) {
        // From an event, the lobby is where the version is tried, a matter of
        // seconds. Longer means that the event could not be opened.
        const trial =
          !session.value?.lobby && err.code === ApiErrorCode.NO_EVENT_OPEN;
        // Back, but a password login ended with the old server.
        if (!trial || ++inLobby > 15) break;
      } else if (++unanswered > 180) {
        // A version that doesn't start takes a minute until the old one is back.
        throw new Error(t('update.serverNotBack'));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  location.reload();
  await new Promise(() => {});
}
