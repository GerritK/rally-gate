import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TAP_LOCK_MS, withTapLock } from './tap-lock.ts';

test('a double tap does not reach what the first one put in its place', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const busy = { value: null as string | null };
  const done: string[] = [];
  const tap = (id: string) => withTapLock(busy, id, async () => done.push(id));

  await tap('car 1');
  await tap('car 2');
  assert.deepEqual(done, ['car 1']);

  ctx.mock.timers.tick(TAP_LOCK_MS);
  await tap('car 2');
  assert.deepEqual(done, ['car 1', 'car 2']);
});

test('a failed action is passed on and unlocks too', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const busy = { value: null as string | null };
  await assert.rejects(
    withTapLock(busy, 'car 1', () => Promise.reject(new Error('offline'))),
  );
  ctx.mock.timers.tick(TAP_LOCK_MS);
  assert.equal(busy.value, null);
});
