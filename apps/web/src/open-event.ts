import { ApiErrorCode } from '@rally-gate/shared';
import { t, useConfirm } from '@rally-gate/ui';
import { ApiError } from './api/client';
import { openEvent, openEventCopy, switchEvent } from './api/event';

/** Opens an event, or its copy where this version refuses the event. */
export function useOpenEvent() {
  const confirm = useConfirm();
  return async (file: string): Promise<void> => {
    try {
      await switchEvent(() => openEvent(file), '/live');
    } catch (err) {
      if (
        !(err instanceof ApiError) ||
        err.code !== ApiErrorCode.EVENT_NEEDS_NEWER_VERSION_OR_COPY
      ) {
        throw err;
      }
      const confirmed = await confirm({
        title: t('events.openCopyTitle'),
        text: err.message,
        confirmText: t('events.openCopy'),
      });
      if (confirmed) await switchEvent(() => openEventCopy(file), '/live');
    }
  };
}
