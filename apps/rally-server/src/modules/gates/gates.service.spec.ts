import { esp32Messages } from '../../common/esp32-messages';
import { GatesService, measureClockOffsetMs } from './gates.service';

function makeService(opts: {
  existingGate?: unknown;
  removeAllForGate?: () => Promise<void>;
  allGates?: unknown[];
  hasActiveStage?: boolean;
}) {
  const gates = {
    findOneBy: jest.fn().mockResolvedValue(opts.existingGate ?? null),
    create: jest.fn().mockImplementation((v: unknown) => v),
    save: jest.fn().mockImplementation((v: unknown) => Promise.resolve(v)),
    delete: jest.fn().mockResolvedValue(undefined),
    find: jest.fn().mockResolvedValue(opts.allGates ?? []),
  };
  const emitter = { emit: jest.fn() };
  const gateAssignmentsService = {
    removeAllForGate: jest
      .fn()
      .mockImplementation(opts.removeAllForGate ?? (() => Promise.resolve())),
    hasActiveStage: jest.fn().mockResolvedValue(opts.hasActiveStage ?? false),
  };
  return {
    service: new GatesService(
      gates as never,
      emitter as never,
      gateAssignmentsService as never,
      {
        configPass: (id: string) => (id === 'NOKEY' ? null : `pass-${id}`),
      } as never,
    ),
    gates,
    gateAssignmentsService,
  };
}

describe('GatesService.recordHeartbeat', () => {
  it('registers an unknown gate on its first heartbeat', async () => {
    const { service } = makeService({});

    const gate = await service.recordHeartbeat('GATE1');

    expect(gate).toMatchObject({ id: 'GATE1', name: 'GATE1' });
  });

  it('never registers a gate whose id breaks the gate id rule', async () => {
    const { service } = makeService({});

    expect(await service.recordHeartbeat('start_wp1')).toBeNull();
  });

  it('records the clock offset from the heartbeat sentAt', async () => {
    const { service } = makeService({ existingGate: { id: 'GATE1' } });
    const arrivedAt = new Date('2026-01-01T12:00:04.000Z');

    // Gate stamped 12:00:00 but it arrived at 12:00:04 — its clock is 4s
    // behind, so +4000 is what brings its timestamps onto server time.
    const gate = await service.recordHeartbeat(
      'GATE1',
      { sentAt: '2026-01-01T12:00:00.000Z' },
      arrivedAt,
    );

    expect(gate?.clockOffsetMs).toBe(4_000);
  });

  it('records the address the heartbeat came from, without the IPv4-mapped prefix', async () => {
    const { service } = makeService({ existingGate: { id: 'GATE1' } });

    const gate = await service.recordHeartbeat(
      'GATE1',
      {},
      new Date(),
      '::ffff:192.168.1.23',
    );

    expect(gate?.address).toBe('192.168.1.23');
  });

  it('leaves a previous offset alone when a heartbeat carries no sentAt', async () => {
    // An older gate-agent still counts as alive; "no measurement" must not
    // be confused with "measured zero".
    const { service } = makeService({
      existingGate: { id: 'GATE1', clockOffsetMs: 4_000 },
    });

    const gate = await service.recordHeartbeat('GATE1', {
      capabilities: 'simulated',
    });

    expect(gate?.clockOffsetMs).toBe(4_000);
  });

  it.each([undefined, 'toaster', 7, ['pi']])(
    'keeps the known board when a heartbeat reports %p',
    async (board) => {
      const { service } = makeService({
        existingGate: { id: 'GATE1', board: 'pi' },
      });

      const gate = await service.recordHeartbeat('GATE1', { board } as never);

      expect(gate).toMatchObject({ board: 'pi' });
      expect(gate?.lastHeartbeatAt).toBeInstanceOf(Date);
    },
  );

  it('records the system level, and keeps it over a senseless one', async () => {
    const { service } = makeService({ existingGate: { id: 'GATE1' } });
    await service.recordHeartbeat('GATE1', { systemLevel: 2 });
    const gate = await service.recordHeartbeat('GATE1', {
      systemLevel: 'x',
    } as never);
    expect(gate).toMatchObject({ systemLevel: 2 });
  });

  it('records chrony state, and clears it when a heartbeat stops carrying it', async () => {
    const { service } = makeService({ existingGate: { id: 'GATE1' } });

    const synced = await service.recordHeartbeat('GATE1', {
      ntpSynced: true,
      ntpOffsetMs: 0.4,
    });
    expect(synced).toMatchObject({ ntpSynced: true, ntpOffsetMs: 0.4 });

    // Unknown, not "still synced": the last report may be long out of date.
    const unknown = await service.recordHeartbeat('GATE1', {});
    expect(unknown).toMatchObject({ ntpSynced: null, ntpOffsetMs: null });
  });
});

describe('GatesService with an ESP32 gate', () => {
  afterEach(() => jest.useRealTimers());

  it('understands its heartbeat, before and after its clock is set', async () => {
    const messages = esp32Messages('heartbeat');
    expect(messages).toHaveLength(2);
    const [synced, unsynced] = messages;
    jest.useFakeTimers({ now: new Date('2026-10-08T21:04:05.623Z') });
    const { service, gates } = makeService({});

    await service.handleMqttMessage(synced);
    expect(gates.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'CLUB_CHECKIN',
        capabilities: 'nfc',
        version: 'v0.3.0',
        board: 'xiao-s3',
        clockOffsetMs: 500,
        ntpSynced: true,
        ntpOffsetMs: 0.412,
      }),
    );

    await service.handleMqttMessage(unsynced);
    expect(gates.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        capabilities: 'nfc',
        board: 'xiao-c5',
        ntpSynced: false,
        ntpOffsetMs: null,
      }),
    );
    expect(gates.save).not.toHaveBeenLastCalledWith(
      expect.objectContaining({ clockOffsetMs: 500 }),
    );
  });
});

describe('measureClockOffsetMs', () => {
  const arrivedAt = new Date('2026-01-01T12:00:00.000Z');

  it('is negative when the gate clock runs ahead of the server', () => {
    expect(measureClockOffsetMs('2026-01-01T12:00:02.500Z', arrivedAt)).toBe(
      -2_500,
    );
  });

  it.each([
    ['missing', undefined],
    ['unparseable', 'yesterday-ish'],
  ])('returns null for a %s sentAt', (_label, sentAt) => {
    expect(measureClockOffsetMs(sentAt, arrivedAt)).toBeNull();
  });
});

describe('GatesService.clockCorrectionMsFor', () => {
  const gateWith = (clockOffsetMs?: number | null) =>
    ({ id: 'GATE1', name: 'GATE1', clockOffsetMs }) as never;

  it('applies an offset that clears the threshold', () => {
    const { service } = makeService({});

    expect(service.clockCorrectionMsFor(gateWith(4_000))).toBe(4_000);
  });

  it('applies a negative offset that clears the threshold', () => {
    const { service } = makeService({});

    expect(service.clockCorrectionMsFor(gateWith(-4_000))).toBe(-4_000);
  });

  it('ignores an offset inside the deadband', () => {
    // 40ms is indistinguishable from transit time in a one-way measurement,
    // so "correcting" it would inject network jitter into a clock that may
    // be perfectly synced.
    const { service } = makeService({});

    expect(service.clockCorrectionMsFor(gateWith(40))).toBe(0);
  });

  it('leaves a gate in NTP sync alone when its heartbeat was delivered late', () => {
    const { service } = makeService({});
    const gate = (ntpSynced: boolean, ntpOffsetMs?: number) =>
      ({ id: 'GATE1', clockOffsetMs: 15_000, ntpSynced, ntpOffsetMs }) as never;

    expect(service.clockCorrectionMsFor(gate(true, 0.4))).toBe(0);
    expect(service.clockCorrectionMsFor(gate(false))).toBe(15_000);
    // "Synchronised", but still slewing away a large error.
    expect(service.clockCorrectionMsFor(gate(true, 5_000))).toBe(15_000);
  });

  it('never corrects a gate that has no measurement yet', () => {
    const { service } = makeService({});

    expect(service.clockCorrectionMsFor(gateWith(null))).toBe(0);
    expect(service.clockCorrectionMsFor(gateWith(undefined))).toBe(0);
  });
});

describe('GatesService.remove', () => {
  it('deletes the gate after cascading its assignments', async () => {
    const { service, gates, gateAssignmentsService } = makeService({});

    await service.remove('GATE1', true);

    expect(gateAssignmentsService.removeAllForGate).toHaveBeenCalledWith(
      'GATE1',
      true,
    );
    expect(gates.delete).toHaveBeenCalledWith('GATE1');
  });

  it('does not delete the gate when the assignment cascade refuses', async () => {
    const { service, gates } = makeService({
      removeAllForGate: () => Promise.reject(new Error('refused')),
    });

    await expect(service.remove('GATE1')).rejects.toThrow('refused');
    expect(gates.delete).not.toHaveBeenCalled();
  });
});

describe('GatesService.powerOffAll', () => {
  const now = new Date('2026-01-01T12:00:00Z').getTime();
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as never;
  });

  it('refuses while a stage is active, without calling any gate', async () => {
    const { service } = makeService({ hasActiveStage: true });

    await expect(service.powerOffAll(now)).rejects.toThrow('stage is active');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('calls gate-config on online gates only and reports each result', async () => {
    const { service } = makeService({
      allGates: [
        {
          id: 'ONLINE',
          address: '10.0.0.5',
          lastHeartbeatAt: new Date(now - 5_000),
        },
        {
          id: 'STALE',
          address: '10.0.0.6',
          lastHeartbeatAt: new Date(now - 60_000),
        },
        {
          id: 'FAILS',
          address: '10.0.0.7',
          lastHeartbeatAt: new Date(now - 5_000),
        },
      ],
    });
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({
        status: 200,
        json: () =>
          Promise.resolve(
            url.includes('10.0.0.5')
              ? { started: true, output: '' }
              : { started: false, output: 'sudo: not allowed' },
          ),
      }),
    );

    const results = await service.powerOffAll(now);

    expect(fetchMock).toHaveBeenCalledWith(
      'http://10.0.0.5:57439/api/power-off?t=pass-ONLINE',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(results).toEqual([
      { gateId: 'ONLINE', ok: true },
      {
        gateId: 'FAILS',
        ok: false,
        error: 'refused',
        detail: 'sudo: not allowed',
      },
    ]);
  });
});

describe('GatesService.configureUrl', () => {
  it('links to the gate with a pass, and refuses a gate without a key', async () => {
    const { service } = makeService({
      existingGate: { id: 'G1', address: '10.0.0.5' },
    });

    await expect(service.configureUrl('G1')).resolves.toBe(
      'http://10.0.0.5:57439/?t=pass-G1',
    );
    await expect(service.configureUrl('NOKEY')).rejects.toThrow('no address');
  });
});
