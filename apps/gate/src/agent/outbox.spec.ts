import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Outbox, resolveDetection, StoredDetection } from './outbox';

const T = Date.parse('2026-11-01T10:00:00.000Z');
const HOUR = 3_600_000;

const stored = (
  eventId: string,
  over: Partial<StoredDetection> = {},
): StoredDetection => ({
  event: {
    eventId,
    gateId: 'G1',
    transponderId: '1',
    timestampGate: new Date(T).toISOString(),
    source: 'test',
  },
  monoMs: 5_000,
  bootId: 'a',
  synced: true,
  ...over,
});
const outboxDir = () => mkdtempSync(join(tmpdir(), 'outbox-'));

test('keeps a detection across a restart until it is removed', () => {
  const dir = outboxDir();
  new Outbox(dir, 'G1').add(stored('e1'));

  const restarted = new Outbox(dir, 'G1');
  assert.deepEqual(restarted.all(), [stored('e1')]);
  restarted.remove('e1');
  assert.deepEqual(new Outbox(dir, 'G1').all(), []);
});

test('drops a cut-off file and one from another gate id, not the rest', () => {
  const dir = outboxDir();
  new Outbox(dir, 'OLD').add(
    stored('e1', { event: { ...stored('e1').event, gateId: 'OLD' } }),
  );
  writeFileSync(join(dir, 'e2.json'), '{"event":{"eve');
  new Outbox(dir, 'G1').add(stored('e3'));

  assert.deepEqual(
    new Outbox(dir, 'G1').all().map((d) => d.event.eventId),
    ['e3'],
  );
  assert.deepEqual(readdirSync(dir), ['e3.json']);
});

test('still hands out a detection it cannot write', () => {
  const outbox = new Outbox(join(outboxDir(), 'gone'), 'G1');
  outbox.add(stored('no/such/dir'));
  assert.equal(outbox.all().length, 1);
});

test('leaves the time alone while the clock was not set', () => {
  // 10 s later on both clocks, bar a few ms of rounding.
  const now = { wallMs: T + 10_003, monoMs: 15_000, bootId: 'a' };
  assert.deepEqual(resolveDetection(stored('e1'), now), stored('e1').event);
});

test('moves the time along with a clock set after the passing', () => {
  const now = { wallMs: T + 2 * HOUR + 10_000, monoMs: 15_000, bootId: 'a' };
  assert.equal(
    resolveDetection(stored('e1', { synced: false }), now).timestampGate,
    new Date(T + 2 * HOUR).toISOString(),
  );
});

test('after a reboot trusts only a time from a set clock', () => {
  const now = { wallMs: T + HOUR, monoMs: 1_000, bootId: 'b' };
  assert.deepEqual(resolveDetection(stored('e1'), now), stored('e1').event);
  const unknown = resolveDetection(stored('e1', { synced: false }), now);
  assert.equal(unknown.timestampGate, new Date(T + HOUR).toISOString());
  assert.deepEqual(unknown.metadata, { timeUnknown: true });
});
