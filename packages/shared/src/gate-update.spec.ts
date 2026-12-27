import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gateUpdateHead,
  GateUpdateOffer,
  gateUpdateVerdict,
  parseGateUpdateHead,
} from './gate-update';

const signature = Buffer.from('signature');
const manifest = Buffer.from('{"version":"v0.5.0"}');

test('the head is the fixed layout every gate reads', () => {
  assert.equal(
    Buffer.from(gateUpdateHead(Buffer.from('AB'), Buffer.from('C'))).toString(
      'hex',
    ),
    '524755310002000000014142' + '43',
  );
});

test('the head reads back, whatever follows it', () => {
  const body = Buffer.concat([
    gateUpdateHead(signature, manifest),
    Buffer.from('file'),
  ]);
  const head = parseGateUpdateHead(body);
  assert.ok(head && head !== 'incomplete');
  assert.deepEqual(Buffer.from(head.signature), signature);
  assert.deepEqual(Buffer.from(head.manifest), manifest);
  assert.equal(body.subarray(head.length).toString(), 'file');
  for (let n = 0; n < head.length; n++) {
    assert.equal(parseGateUpdateHead(body.subarray(0, n)), 'incomplete');
  }
});

test('anything else, or a head without an end, is no update', () => {
  assert.equal(parseGateUpdateHead(Buffer.from('PK')), null);
  assert.equal(
    parseGateUpdateHead(Buffer.from('52475531ffff00000001', 'hex')),
    null,
  );
  assert.equal(
    parseGateUpdateHead(Buffer.from('524755310046ffffffff', 'hex')),
    null,
  );
});

test('only a gate that can take the version counts', () => {
  const offer: GateUpdateOffer = {
    version: 'v0.5.0',
    systemLevel: 2,
    boards: ['pi', 'xiao-s3'],
  };
  const verdict = (gate: Parameters<typeof gateUpdateVerdict>[0]) =>
    gateUpdateVerdict(gate, offer);
  assert.equal(
    verdict({ version: 'v0.4.0', board: 'pi', systemLevel: 2 }),
    'update',
  );
  assert.equal(verdict({ version: 'v0.4.0', board: 'xiao-s3' }), 'update');
  assert.equal(
    verdict({ version: 'v0.4.0', board: 'pi', systemLevel: 1 }),
    'needsInstaller',
  );
  assert.equal(verdict({ version: 'v0.4.0', board: 'pi' }), 'needsInstaller');
  assert.equal(
    verdict({ version: 'v0.4.0', board: 'xiao-c5' }),
    'unknownBoard',
  );
  assert.equal(verdict({ version: 'v0.4.0' }), 'unknownBoard');
  assert.equal(verdict({ version: 'v0.5.0', board: 'pi' }), 'upToDate');
  assert.equal(verdict({ version: 'v0.6.0', board: 'pi' }), 'newer');
  assert.equal(
    verdict({ version: 'v0.4.0-3-gabc1234', board: 'pi' }),
    'development',
  );
  assert.equal(verdict({ board: 'pi' }), 'development');
});
