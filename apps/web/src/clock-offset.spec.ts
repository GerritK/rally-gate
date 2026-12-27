import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextOffset, resyncDue, RESYNC_MS } from './clock-offset.ts';

test('asks again after a while, or at once when the clock was set or slept', () => {
  const last = { clock: 1_000_000, steady: 0 };
  const after = (steady: number, step = 0) =>
    resyncDue(last, { clock: last.clock + steady + step, steady });
  assert.equal(after(1000), false);
  assert.equal(after(RESYNC_MS), true);
  assert.equal(after(1000, 30_000), true);
  assert.equal(after(1000, -30_000), true);
});

test('a slow answer moves the offset only if it contradicts it', () => {
  assert.equal(nextOffset(100, 900, 2000), 100);
  assert.equal(nextOffset(100, 900, 50), 900);
  assert.equal(nextOffset(100, -30_000, 2000), -30_000);
});
