import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedFields } from './changed-fields.ts';

test('sends what was edited, cleared fields included, and nothing else', () => {
  const opened = {
    startNumber: 7,
    body: 'Focus' as string | null,
    transponders: [{ kind: 'RC', identifier: '111' }],
    classIds: ['a'],
  };
  assert.deepEqual(changedFields(opened, structuredClone(opened)), {});
  assert.deepEqual(
    changedFields(opened, {
      ...opened,
      body: null,
      transponders: [{ kind: 'RC', identifier: '222' }],
    }),
    { body: null, transponders: [{ kind: 'RC', identifier: '222' }] },
  );
});
