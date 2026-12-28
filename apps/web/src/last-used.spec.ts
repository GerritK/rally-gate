import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lastUsed } from './last-used.ts';

const now = new Date('2026-12-28T10:00:00');
const at = (time: string) => lastUsed(new Date(time), now, 'de');

test('says when an event was last used as one remembers it', () => {
  assert.equal(at('2026-12-28T10:03:00'), 'jetzt');
  assert.equal(at('2026-12-28T09:59:30'), 'jetzt');
  assert.equal(at('2026-12-28T09:55:00'), 'vor 5 Min.');
  assert.equal(at('2026-12-28T07:10:00'), 'vor 2 Std.');
  assert.equal(at('2026-12-27T23:50:00'), 'gestern');
  assert.equal(at('2026-12-27T00:10:00'), 'gestern');
  assert.equal(at('2026-12-26T23:50:00'), '26.12.');
  assert.equal(at('2025-10-24T12:00:00'), '24.10.2025');
});

test('minutes first, also just after midnight', () => {
  const midnight = new Date('2026-12-28T00:05:00');
  assert.equal(
    lastUsed(new Date('2026-12-27T23:55:00'), midnight, 'de'),
    'vor 10 Min.',
  );
});
