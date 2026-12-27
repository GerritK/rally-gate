import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { keepConnected, LIVE_SILENCE_MS } from './live-connection.ts';

class FakeSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ping = () => {};
  closed = false;
  addEventListener(_type: string, listener: () => void) {
    this.ping = listener;
  }
  close() {
    this.closed = true;
  }
}

function setup(ctx: TestContext) {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const sources: FakeSource[] = [];
  const log: string[] = [];
  const close = keepConnected(
    () => {
      const source = new FakeSource();
      sources.push(source);
      return source as unknown as EventSource;
    },
    () => log.push('live'),
    () => log.push('offline'),
  );
  return {
    sources,
    log,
    close,
    tick: (ms: number) => ctx.mock.timers.tick(ms),
  };
}

test('pings keep it, silence reads offline and opens a new one', (ctx) => {
  const { sources, log, tick } = setup(ctx);
  sources[0].onopen?.();
  for (let i = 0; i < 5; i++) {
    tick(LIVE_SILENCE_MS - 1);
    sources[0].ping();
  }
  assert.deepEqual(log, ['live']);

  tick(LIVE_SILENCE_MS);
  assert.deepEqual(log, ['live', 'offline']);
  assert.equal(sources[0].closed, true);
  sources[1].onopen?.();
  assert.deepEqual(log, ['live', 'offline', 'live']);
});

test('tries again when the browser gave up, and again after that', (ctx) => {
  const { sources, tick } = setup(ctx);
  sources[0].onerror?.();
  tick(LIVE_SILENCE_MS);
  tick(LIVE_SILENCE_MS);
  assert.equal(sources.length, 3);
});

test('a first connect still waiting is left alone, a closed page stays closed', (ctx) => {
  const { sources, close, tick } = setup(ctx);
  tick(10 * LIVE_SILENCE_MS);
  assert.equal(sources.length, 1);
  sources[0].onopen?.();
  close();
  tick(10 * LIVE_SILENCE_MS);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].closed, true);
});
