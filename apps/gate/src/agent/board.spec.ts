import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readBoard } from './board';

test('only a real Raspberry Pi reports a board', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const model = join(dir, 'model');
  try {
    assert.equal(readBoard(model), undefined);
    writeFileSync(model, 'Raspberry Pi 4 Model B Rev 1.4\0');
    assert.equal(readBoard(model), 'pi');
    writeFileSync(model, 'Radxa ROCK 5B\0');
    assert.equal(readBoard(model), undefined);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
