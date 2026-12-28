import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  GateBoard,
  GateUpdates,
  parseGateUpdateHead,
  RELEASE_MANIFEST_NAME,
  RELEASE_SIGNATURE_NAME,
} from '@rally-gate/shared';
import { RELEASE_PUBLIC_KEYS } from '@rally-gate/shared/dist/release-signature';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GateUpdatesService } from './gate-updates.service';

const key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const accepted = RELEASE_PUBLIC_KEYS as string[];
const pi = Buffer.from('the pi package');

const gate = (id: string, more: object = {}) => ({
  id,
  version: 'v0.1.0',
  board: 'pi' as GateBoard,
  systemLevel: 1,
  address: `10.0.0.${id.slice(1)}`,
  lastHeartbeatAt: new Date(),
  ...more,
});

describe('GateUpdatesService', () => {
  let root: string;
  const argv1 = process.argv[1];
  const realFetch = globalThis.fetch;
  const send = jest.fn<(url: string, init: RequestInit) => Promise<Response>>();
  let stageActive: boolean;
  let emitter: EventEmitter2;

  function writeFiles(signedBy = key) {
    const manifest = Buffer.from(
      JSON.stringify({
        version: 'v0.2.0',
        files: [
          {
            target: 'gate-pi',
            name: 'gate.tar.gz',
            size: pi.length,
            sha256: createHash('sha256').update(pi).digest('hex'),
            systemLevel: 1,
          },
        ],
      }),
    );
    const dir = join(root, 'gates');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, RELEASE_MANIFEST_NAME), manifest);
    writeFileSync(
      join(dir, RELEASE_SIGNATURE_NAME),
      sign('sha256', manifest, signedBy.privateKey),
    );
    writeFileSync(join(dir, 'gate.tar.gz'), pi);
  }

  function make(gates: ReturnType<typeof gate>[]) {
    return new GateUpdatesService(
      {
        findAll: () => Promise.resolve(gates),
        findOne: (id: string) =>
          Promise.resolve(gates.find((g) => g.id === id) ?? null),
      } as never,
      { hasActiveStage: () => Promise.resolve(stageActive) } as never,
      { configPass: () => 'pass' } as never,
      emitter,
    );
  }

  const reports = (id: string, version = 'v0.2.0') =>
    emitter.emit('gate.heartbeat', { id, version });
  const statuses = (service: GateUpdatesService) =>
    service.state().gates.map((g) => [g.gateId, g.status, g.error]);
  /** Until the state says so; the run goes on after `start()` answered. */
  async function until(
    service: GateUpdatesService,
    done: (state: GateUpdates) => boolean,
  ) {
    for (let i = 0; i < 200 && !done(service.state()); i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(done(service.state())).toBe(true);
  }
  const restarting = (id: string) => (s: GateUpdates) =>
    s.gates.some((g) => g.gateId === id && g.status === 'restarting');
  const answer = (status: number, body: object) =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gate-updates-'));
    process.argv[1] = join(root, 'server', 'dist', 'main.js');
    accepted.push(
      key.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    );
    stageActive = false;
    emitter = new EventEmitter2();
    send.mockReset();
    send.mockImplementation(() => answer(200, { started: true }));
    globalThis.fetch = send as never;
    writeFiles();
  });
  afterEach(() => {
    process.argv[1] = argv1;
    accepted.length = 0;
    globalThis.fetch = realFetch;
    rmSync(root, { recursive: true });
  });

  it('offers nothing without gate files, or with ones nobody accepted signed', async () => {
    writeFiles(generateKeyPairSync('ec', { namedCurve: 'P-256' }));
    const service = make([gate('G1')]);
    expect(service.state().offer).toBeNull();
    rmSync(join(root, 'gates'), { recursive: true });
    expect(await service.start()).toEqual({
      offer: null,
      running: false,
      gates: [],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('updates one gate after the other, done when it reports the version', async () => {
    const service = make([
      gate('G1'),
      gate('G2'),
      gate('G3', { version: 'v0.2.0' }),
      gate('G4', { lastHeartbeatAt: new Date(0) }),
      gate('G5', { systemLevel: null }),
    ]);
    await service.start();
    await until(service, restarting('G1'));
    expect(service.updatingGateId()).toBe('G1');
    expect(statuses(service)[1]).toEqual(['G2', 'waiting', undefined]);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0];
    expect(url).toBe('http://10.0.0.1:57439/api/update?t=pass');
    const body = Buffer.from(init.body as Uint8Array);
    const head = parseGateUpdateHead(body);
    if (!head || head === 'incomplete') throw new Error('no head');
    expect(body.subarray(head.length)).toEqual(pi);

    // The old version's last heartbeats, and another gate's.
    reports('G1', 'v0.1.0');
    reports('G2');
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.updatingGateId()).toBe('G1');

    // A second click joins the run.
    await service.start();
    reports('G1');
    await until(service, restarting('G2'));
    reports('G2');
    await until(service, (s) => !s.running);
    expect(statuses(service)).toEqual([
      ['G1', 'updated', undefined],
      ['G2', 'updated', undefined],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(service.updatingGateId()).toBeNull();
    expect(emitter.listenerCount('gate.heartbeat')).toBe(0);
  });

  it.each([
    [() => answer(409, { error: 'waitingDetections' }), 'waitingDetections'],
    [() => answer(500, { error: 'notStarted' }), 'unexpected'],
    [() => answer(404, {}), 'unexpected'],
    [() => Promise.reject(new TypeError('fetch failed')), 'unreachable'],
  ])('the first failure stops the rest (%#)', async (reply, error) => {
    send.mockImplementation(reply);
    const service = make([gate('G1'), gate('G2')]);
    await service.start();
    await until(service, (s) => !s.running);
    expect(statuses(service)).toEqual([
      ['G1', 'failed', error],
      ['G2', 'skipped', undefined],
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('gives a gate that never reports up after the time', async () => {
    const timeout = new AbortController();
    const spy = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timeout.signal);
    const service = make([gate('G1'), gate('G2')]);
    await service.start();
    await until(service, restarting('G1'));
    timeout.abort();
    await until(service, (s) => !s.running);
    expect(statuses(service)).toEqual([
      ['G1', 'failed', 'timeout'],
      ['G2', 'skipped', undefined],
    ]);
    expect(spy).toHaveBeenCalledWith(5 * 60_000);
    spy.mockRestore();
  });

  it('stops when the event is closed', async () => {
    const service = make([gate('G1'), gate('G2')]);
    await service.start();
    await until(service, restarting('G1'));
    service.onModuleDestroy();
    await until(service, (s) => !s.running);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is refused while a stage is active, also one activated between two gates', async () => {
    const service = make([gate('G1'), gate('G2')]);
    stageActive = true;
    await expect(service.start()).rejects.toMatchObject({
      response: { code: 'closeStageBeforeUpdate' },
    });
    expect(service.state().running).toBe(false);

    stageActive = false;
    await service.start();
    await until(service, restarting('G1'));
    stageActive = true;
    reports('G1');
    await until(service, (s) => !s.running);
    expect(statuses(service)).toEqual([
      ['G1', 'updated', undefined],
      ['G2', 'failed', 'stageActive'],
    ]);
  });

  it('hands out the same body as a file', async () => {
    const service = make([gate('G1'), gate('G2', { board: 'xiao-s3' })]);
    const { name, data } = await service.file('G1');
    expect(name).toBe('rally-gate-0.2.0-pi-update.rgu');
    expect(data.subarray(-pi.length)).toEqual(pi);
    await expect(service.file('G2')).rejects.toMatchObject({
      response: { code: 'noUpdateFile' },
    });
  });
});
