import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestOnly } from './latest-only.ts';

/** A loader whose answers arrive when the test says so. */
function setup() {
  const asked: Record<
    string,
    { resolve: (data: string) => void; reject: (err: Error) => void }
  > = {};
  const shown: string[] = [];
  const load = latestOnly(
    (stage: string) =>
      new Promise<string>((resolve, reject) => {
        asked[stage] = { resolve, reject };
      }),
    (data) => shown.push(data),
  );
  return { asked, shown, load };
}

test('an older answer arriving last is dropped, its caller waits for the newest', async () => {
  const { asked, shown, load } = setup();
  const first = load('WP1');
  const second = load('WP2');
  asked.WP2.resolve('WP2 data');
  await second;
  asked.WP1.resolve('WP1 data');
  await first;
  assert.deepEqual(shown, ['WP2 data']);
});

test('an overtaken failure is not reported, the newest one is', async () => {
  const { asked, shown, load } = setup();
  const first = load('WP1');
  const second = load('WP2');
  asked.WP1.reject(new Error('gone'));
  asked.WP2.resolve('WP2 data');
  await Promise.all([first, second]);
  assert.deepEqual(shown, ['WP2 data']);

  const third = load('WP3');
  asked.WP3.reject(new Error('offline'));
  await assert.rejects(third, /offline/);
});
