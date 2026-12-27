import { LIVE_PING_MS } from '@rally-gate/shared';

/** Two pings missed, plus slack for a slow Wi-Fi. */
export const LIVE_SILENCE_MS = 2.5 * LIVE_PING_MS;

type Source = Pick<
  EventSource,
  'onopen' | 'onerror' | 'addEventListener' | 'close'
>;

/**
 * Keeps a live stream open until the returned function is called. EventSource
 * reconnects by itself after an error, but not when the connection goes silent
 * or the server answers with an error status, so then it is opened anew.
 *
 * The first connect may take as long as it likes: with enough tabs open it
 * waits for a free connection, and starting over would lose its place.
 */
export function keepConnected(
  connect: () => Source,
  onLive: () => void,
  onOffline: () => void,
): () => void {
  let source: Source;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const heard = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      source.close();
      onOffline();
      open();
      heard();
    }, LIVE_SILENCE_MS);
  };
  function open() {
    source = connect();
    source.onopen = () => {
      heard();
      onLive();
    };
    source.onerror = () => {
      heard();
      onOffline();
    };
    source.addEventListener('ping', heard);
  }

  open();
  return () => {
    clearTimeout(timer);
    source.close();
  };
}
