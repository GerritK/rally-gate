import { ConflictException } from '@nestjs/common';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter';
import {
  DETECTION_MAX_AGE_MS,
  GateRole,
  StageStatus,
  EntryStatus,
  TransponderKind,
} from '@rally-gate/shared';
import { GateAssignmentsService } from '../gates/gate-assignments.service';
import { GatesService } from '../gates/gates.service';
import { StageRunsService } from '../stage-runs/stage-runs.service';
import { StagesService } from '../stages/stages.service';
import { EntriesService } from '../entries/entries.service';
import { DetectionEventRecord } from './detection-event.entity';
import { AWAIT_START_MS, DetectionsService } from './detections.service';
import { esp32Messages } from '../../common/esp32-messages';
import { withFakeTransaction } from '../../common/fake-transaction';

const GATE = { id: 'G1', name: 'G1', clockOffsetMs: null };
const ENTRY = { id: 'v1', transponderId: '1234567' };
// Recent, so no detection is ignored as older than DETECTION_MAX_AGE_MS.
const TIMED_AT = new Date(Date.now() - 60_000).toISOString();

function makeService(opts: {
  gate?: unknown;
  entry?: unknown;
  /** What `findByTransponder` returns; defaults to `entry` alone. */
  matches?: unknown[];
  pending?: unknown[];
  startRun?: jest.Mock;
  finishRun?: jest.Mock;
  recordSplit?: jest.Mock;
  /** Whether the entry has any run on the stage; defaults to none. */
  hasRun?: boolean;
  stageStatus?: StageStatus;
  assignment?: unknown;
  stored?: unknown;
  alreadyStored?: boolean;
  insert?: jest.Mock;
  clockCorrectionMs?: number;
}) {
  const saved: DetectionEventRecord[] = [];
  const write = (r: DetectionEventRecord) => {
    saved.push({ ...r });
    return Promise.resolve(r);
  };
  const detections = withFakeTransaction({
    create: jest
      .fn()
      .mockImplementation((r: DetectionEventRecord) => ({ ...r })),
    insert: opts.insert ?? jest.fn().mockImplementation(write),
    save: jest.fn().mockImplementation(write),
    existsBy: jest.fn().mockResolvedValue(opts.alreadyStored ?? false),
    find: jest.fn().mockResolvedValue(opts.pending ?? []),
    findOneBy: jest.fn().mockResolvedValue(opts.stored ?? null),
  });
  const gatesService = {
    findOne: jest.fn().mockResolvedValue('gate' in opts ? opts.gate : GATE),
    clockCorrectionMsFor: jest
      .fn()
      .mockReturnValue(opts.clockCorrectionMs ?? 0),
  } as unknown as GatesService;
  const findByTransponder = jest
    .fn()
    .mockResolvedValue(
      opts.matches ??
        ('entry' in opts ? [opts.entry].filter(Boolean) : [ENTRY]),
    );
  const entriesService = {
    findByTransponder,
    findOne: jest.fn().mockResolvedValue('entry' in opts ? opts.entry : ENTRY),
  } as unknown as EntriesService;
  const gateAssignmentsService = {
    findActiveForGate: jest
      .fn()
      .mockResolvedValue(
        'assignment' in opts
          ? opts.assignment
          : { stageId: 'SS1', role: GateRole.STAGE_START },
      ),
  } as unknown as GateAssignmentsService;
  const startRun =
    opts.startRun ??
    jest
      .fn()
      .mockImplementation((_v: string, _s: string, at: Date) =>
        Promise.resolve({ id: 'r1', startTime: at }),
      );
  const finishRun = opts.finishRun ?? jest.fn().mockResolvedValue(null);
  const recordSplit = opts.recordSplit ?? jest.fn().mockResolvedValue(null);
  const stageRunsService = {
    startRun,
    finishRun,
    recordSplit,
    hasRun: jest.fn().mockResolvedValue(opts.hasRun ?? false),
  } as unknown as StageRunsService;
  const stagesService = {
    findOne: jest.fn().mockResolvedValue({
      id: 'SS1',
      status: opts.stageStatus ?? StageStatus.ACTIVE,
    }),
  } as unknown as StagesService;
  const emitter = { emit: jest.fn() };

  const service = new DetectionsService(
    detections as never,
    gatesService,
    gateAssignmentsService,
    entriesService,
    stageRunsService,
    {} as never,
    stagesService,
    emitter as never,
  );
  return {
    service,
    detections,
    saved,
    startRun,
    finishRun,
    recordSplit,
    emitter,
    findByTransponder,
  };
}

function detection(overrides: Record<string, unknown> = {}) {
  return {
    topic: 'rally/gates/G1/detections',
    payload: Buffer.from(
      JSON.stringify({
        eventId: 'e1',
        gateId: 'G1',
        transponderId: '1234567',
        timestampGate: TIMED_AT,
        source: 'test',
        ...overrides,
      }),
    ),
  };
}

describe('DetectionsService with an ESP32 gate', () => {
  afterEach(() => jest.useRealTimers());

  it('understands its detections, also one whose time is unknown', async () => {
    const messages = esp32Messages('detections');
    expect(messages).toHaveLength(2);
    const [known, unknown] = messages;
    jest.useFakeTimers({ now: new Date('2026-10-08T21:05:00.000Z') });
    const { service, saved, findByTransponder } = makeService({});

    await service.handleMqttMessage(known);

    expect(findByTransponder).toHaveBeenCalledWith(
      TransponderKind.NFC,
      '04A10BFF007C80',
    );
    expect(saved[0]).toMatchObject({
      eventId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      gateId: 'CLUB_CHECKIN',
      timestampGate: new Date('2026-10-08T21:04:05.123Z'),
    });

    // Its time says nothing, so it isn't dropped as a previous event's.
    jest.setSystemTime(new Date('2026-10-12T12:00:00.000Z'));
    const later = makeService({});
    await later.service.handleMqttMessage(known);
    expect(later.saved).toHaveLength(0);
    await later.service.handleMqttMessage(unknown);
    expect(later.saved.length).toBeGreaterThan(0);
  });
});

describe('DetectionsService detection failures', () => {
  it('ignores a detection for another gate than its topic', async () => {
    // The broker lets a gate publish under its own topic only.
    const { service, saved } = makeService({});

    await service.handleMqttMessage(detection({ gateId: 'G2' }));

    expect(saved).toHaveLength(0);
  });

  it('keeps the raw detection when rule application fails', async () => {
    // The detection is the only evidence the car came past at all.
    const { service, saved } = makeService({
      startRun: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
    });

    await service.handleMqttMessage(detection());

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ eventId: 'e1', processed: false });
  });

  it('leaves a failed detection pending instead of throwing it away', async () => {
    // @nestjs/event-emitter defaults to suppressErrors, so a throw here would
    // be dropped; staying unprocessed is what makes it retryable.
    const { service, saved } = makeService({
      startRun: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
    });

    await expect(service.handleMqttMessage(detection())).resolves.not.toThrow();

    expect(saved.some((r) => r.processed)).toBe(false);
  });

  it('publishes the backlog on failure instead of only logging it', async () => {
    // An emit nothing listens for is indistinguishable from no emit at all,
    // which is how this was missed the first time.
    const { service, emitter } = makeService({
      startRun: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
    });

    await service.handleMqttMessage(detection());

    // Empty because the repository is mocked; what matters is that the event
    // fires under the name LiveController subscribes to, carrying the list.
    expect(emitter.emit).toHaveBeenCalledWith('detection.pending-changed', {
      pending: [],
    });
  });

  it.each([StageStatus.NOT_STARTED, StageStatus.CLOSED])(
    'stores without timing when the assigned stage is %s',
    async (stageStatus) => {
      // A gate can be live on a stage that isn't — see applyRules. The
      // detection is kept, it just must not attach a run to that stage.
      const { service, saved, startRun } = makeService({ stageStatus });

      await service.handleMqttMessage(detection());

      expect(startRun).not.toHaveBeenCalled();
      expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
    },
  );

  it('marks a detection processed once its rules apply', async () => {
    const { service, saved } = makeService({});

    await service.handleMqttMessage(detection());

    expect(saved.at(-1)).toMatchObject({ processed: true });
  });

  const nothingToApply: [string, { gate?: null; entry?: null }][] = [
    ['an unknown gate', { gate: null }],
    ['an unregistered transponder', { entry: null }],
  ];

  it.each(nothingToApply)(
    'marks %s processed rather than leaving it pending',
    async (_l, opts) => {
      // Retrying would never change these, so they must not accumulate in a
      // pending list meant to hold real failures.
      const { service, saved } = makeService(opts);

      await service.handleMqttMessage(detection());

      expect(saved.at(-1)).toMatchObject({ processed: true });
    },
  );
});

describe('DetectionsService cars out of the event', () => {
  it("stores a withdrawn car's passing as evidence without starting a run", async () => {
    const { service, saved, startRun } = makeService({
      entry: { ...ENTRY, startNumber: 7, status: EntryStatus.WITHDRAWN },
    });

    await service.handleMqttMessage(detection());

    expect(startRun).not.toHaveBeenCalled();
    // Nothing to apply is not a failure: processed, so it isn't retried.
    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
  });
});

describe('DetectionsService live detection payload', () => {
  // The live stream serialises the record when it is emitted; a payload sent
  // before the rules ran read as a rule failure on every gate page.
  function emittedDetection(emitter: { emit: jest.Mock }) {
    const sent: DetectionEventRecord[] = [];
    emitter.emit.mockImplementation((name: string, payload: unknown) => {
      if (name === 'detection.created') {
        sent.push({ ...(payload as DetectionEventRecord) });
      }
    });
    return sent;
  }

  it('is sent processed once the rules have run', async () => {
    const { service, emitter } = makeService({});
    const sent = emittedDetection(emitter);

    await service.handleMqttMessage(detection());

    expect(sent).toHaveLength(1);
    expect(sent[0].processed).toBe(true);
  });

  it('is still sent, unprocessed, when the rules fail', async () => {
    const { service, emitter } = makeService({
      startRun: jest.fn().mockRejectedValue(new Error('db down')),
    });
    const sent = emittedDetection(emitter);

    await service.handleMqttMessage(detection());

    expect(sent).toHaveLength(1);
    expect(sent[0].processed).toBe(false);
  });
});

describe('DetectionsService redelivered detections', () => {
  // QoS 1 is at-least-once: a lost PUBACK makes the gate publish again.
  it('leaves an already stored detection untouched', async () => {
    const { service, detections, saved, startRun, emitter } = makeService({
      alreadyStored: true,
    });

    await service.handleMqttMessage(detection());

    // A rewrite would re-measure the clock correction and un-assign a passing
    // a marshal already timed.
    expect(saved).toHaveLength(0);
    expect(detections.insert).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('drops the loser of two concurrent deliveries', async () => {
    const { service, detections, startRun } = makeService({
      insert: jest.fn().mockRejectedValue(new Error('UNIQUE constraint')),
    });
    detections.existsBy
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await expect(service.handleMqttMessage(detection())).resolves.not.toThrow();

    expect(startRun).not.toHaveBeenCalled();
  });

  it('still fails loudly when the insert fails for another reason', async () => {
    // The broker withholds the PUBACK on this, so the gate sends it again.
    const { service } = makeService({
      insert: jest.fn().mockRejectedValue(new Error('SQLITE_FULL')),
    });

    await expect(service.handleMqttMessage(detection())).rejects.toThrow(
      'SQLITE_FULL',
    );
  });

  it('lets that failure reach the broker instead of swallowing it', () => {
    // @OnEvent's default would turn the throw above into a log line and an
    // acknowledged, lost detection.
    const [{ options }] = Reflect.getMetadata(
      EVENT_LISTENER_METADATA,
      Object.getOwnPropertyDescriptor(
        DetectionsService.prototype,
        'handleMqttMessage',
      )!.value as object,
    ) as { options: { suppressErrors?: boolean } }[];

    expect(options.suppressErrors).toBe(false);
  });
});

describe('DetectionsService finish or split before its start', () => {
  // A start gate off Wi-Fi replays its starts on reconnect, after the finish.
  const timedAt = new Date(TIMED_AT);
  const at = (role: GateRole) => ({ assignment: { stageId: 'SS1', role } });

  it('keeps a finish pending until its start is in, then times it', async () => {
    const finishRun = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementation((_e: string, _s: string, finishTime: Date) =>
        Promise.resolve({ id: 'r1', finishTime }),
      );
    const { service, detections, saved } = makeService({
      ...at(GateRole.STAGE_FINISH),
      finishRun,
    });

    await service.handleMqttMessage(detection());
    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: false });

    detections.find.mockResolvedValue([{ ...saved[0] }]);
    await expect(service.reprocessPending()).resolves.toBe(1);

    expect(finishRun).toHaveBeenLastCalledWith('v1', 'SS1', timedAt);
    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
  });

  it('keeps a split pending until its start is in, then records it', async () => {
    const recordSplit = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementation(
        (_e: string, _s: string, _g: string, _i: number, timestamp: Date) =>
          Promise.resolve({ id: 's1', timestamp }),
      );
    const { service, detections, saved } = makeService({
      ...at(GateRole.STAGE_SPLIT),
      recordSplit,
    });

    await service.handleMqttMessage(detection());
    expect(saved.at(-1)).toMatchObject({ processed: false });

    detections.find.mockResolvedValue([{ ...saved[0] }]);
    await expect(service.reprocessPending()).resolves.toBe(1);

    expect(recordSplit).toHaveBeenLastCalledWith('v1', 'SS1', 'G1', 0, timedAt);
    expect(saved.at(-1)).toMatchObject({ processed: true });
  });

  it('applies a finish once when the gate sends it again while it waits', async () => {
    const { service, detections, finishRun } = makeService(
      at(GateRole.STAGE_FINISH),
    );

    await service.handleMqttMessage(detection());
    detections.existsBy.mockResolvedValue(true);
    await service.handleMqttMessage(detection());

    expect(detections.insert).toHaveBeenCalledTimes(1);
    expect(finishRun).toHaveBeenCalledTimes(1);
  });

  it('does not hold a second finish for a car that already finished', async () => {
    // A double trigger at the finish beam: there's a run, just no open one.
    const { service, saved } = makeService({
      ...at(GateRole.STAGE_FINISH),
      hasRun: true,
    });

    await service.handleMqttMessage(detection());

    expect(saved.at(-1)).toMatchObject({ processed: true });
  });

  it('stops waiting for the start after AWAIT_START_MS', async () => {
    const { service, saved } = makeService({
      ...at(GateRole.STAGE_FINISH),
      pending: [
        {
          eventId: 'e1',
          gateId: 'G1',
          entryId: 'v1',
          timestampGate: timedAt,
          timestampServer: new Date(Date.now() - AWAIT_START_MS - 1),
          clockCorrectionMs: 0,
          processed: false,
        },
      ],
    });

    await service.reprocessPending();

    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
  });
});

describe('DetectionsService detection payload validation', () => {
  // MQTT is the one ingress the global ValidationPipe doesn't cover, on an
  // unauthenticated broker.
  it.each([
    ['a missing eventId', { eventId: undefined }],
    ['an empty gateId', { gateId: '' }],
    ['a non-string transponderId', { transponderId: 1234567 }],
    ['an unknown transponderKind', { transponderKind: 'RFID-ish' }],
    ['an unparseable timestampGate', { timestampGate: 'yesterday-ish' }],
    ['an absurdly long gateId', { gateId: 'g'.repeat(500) }],
  ])('drops a detection with %s', async (_label, overrides) => {
    const { service, saved, startRun } = makeService({});

    await service.handleMqttMessage(detection(overrides));

    // Dropped outright rather than stored — see parseDetection.
    expect(saved).toHaveLength(0);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('accepts a well-formed detection', async () => {
    const { service, saved } = makeService({});

    await service.handleMqttMessage(detection());

    expect(saved).not.toHaveLength(0);
  });
});

describe('DetectionsService.reprocessPending', () => {
  const pendingRecord = {
    eventId: 'e1',
    gateId: 'G1',
    entryId: 'v1',
    transponderId: '1234567',
    timestampGate: new Date('2026-01-01T12:00:00.000Z'),
    clockCorrectionMs: 0,
    processed: false,
  };

  it('retries a pending detection and marks it processed', async () => {
    const { service, saved, startRun } = makeService({
      pending: [{ ...pendingRecord }],
    });

    await expect(service.reprocessPending()).resolves.toBe(1);

    expect(startRun).toHaveBeenCalled();
    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
  });

  it('reports nothing recovered when the retry fails again', async () => {
    const { service } = makeService({
      pending: [{ ...pendingRecord }],
      startRun: jest.fn().mockRejectedValue(new Error('still broken')),
    });

    await expect(service.reprocessPending()).resolves.toBe(0);
  });

  it('replays with the correction stored at ingest, not a fresh one', async () => {
    // The gate's offset may have moved since. Re-measuring would time the
    // run against a clock the detection was never read on — the reason the
    // applied correction is stored per detection in the first place.
    const { service, startRun } = makeService({
      pending: [{ ...pendingRecord, clockCorrectionMs: 5_000 }],
    });

    await service.reprocessPending();

    expect(startRun).toHaveBeenCalledWith(
      'v1',
      'SS1',
      new Date('2026-01-01T12:00:05.000Z'),
    );
  });

  it('does nothing when there is nothing pending', async () => {
    const { service, startRun } = makeService({ pending: [] });

    await expect(service.reprocessPending()).resolves.toBe(0);
    expect(startRun).not.toHaveBeenCalled();
  });
});

describe('DetectionsService unidentified passings', () => {
  const beam = { transponderId: undefined, source: 'beam' };
  const awaiting = {
    eventId: 'e1',
    gateId: 'G1',
    transponderId: null,
    entryId: null,
    timestampGate: new Date('2026-01-01T12:00:00.000Z'),
    clockCorrectionMs: 2_000,
    processed: true,
    awaitingEntry: true,
  };

  it('holds a passing without a transponder for a marshal', async () => {
    const { service, saved, startRun, emitter } = makeService({});

    await service.handleMqttMessage(detection(beam));

    expect(startRun).not.toHaveBeenCalled();
    expect(saved.at(-1)).toMatchObject({
      transponderId: null,
      awaitingEntry: true,
      processed: true,
    });
    expect(emitter.emit).toHaveBeenCalledWith(
      'detection.awaiting-changed',
      expect.anything(),
    );
  });

  it('matches a transponder of the kind the gate states, RC if none', async () => {
    const { service, findByTransponder } = makeService({});

    await service.handleMqttMessage(detection());
    await service.handleMqttMessage(
      detection({ eventId: 'e2', transponderKind: 'NFC' }),
    );

    expect(findByTransponder).toHaveBeenNthCalledWith(1, 'RC', '1234567');
    expect(findByTransponder).toHaveBeenNthCalledWith(2, 'NFC', '1234567');
  });

  it('holds a passing whose transponder is on several entries', async () => {
    const { service, saved, startRun } = makeService({
      matches: [ENTRY, { id: 'v2', transponderId: '1234567' }],
    });

    await service.handleMqttMessage(detection());

    expect(startRun).not.toHaveBeenCalled();
    expect(saved.at(-1)).toMatchObject({
      transponderId: '1234567',
      entryId: null,
      awaitingEntry: true,
    });
  });

  it('times a shared transponder for the one entry still in the event', async () => {
    const { service, startRun } = makeService({
      matches: [
        { id: 'v2', transponderId: '1234567', status: EntryStatus.WITHDRAWN },
        ENTRY,
      ],
    });

    await service.handleMqttMessage(detection());

    expect(startRun).toHaveBeenCalledWith('v1', 'SS1', expect.any(Date));
  });

  it('does not ask a marshal about a passing at an idle gate', async () => {
    const { service, saved } = makeService({ assignment: null });

    await service.handleMqttMessage(detection(beam));

    expect(saved.at(-1)).toMatchObject({ awaitingEntry: false });
  });

  it('times an assigned passing with the correction stored at ingest', async () => {
    const { service, saved, startRun } = makeService({
      stored: { ...awaiting },
    });

    await service.assignEntry('e1', 'v1', null);

    expect(startRun).toHaveBeenCalledWith(
      'v1',
      'SS1',
      new Date('2026-01-01T12:00:02.000Z'),
    );
    expect(saved.at(-1)).toMatchObject({
      entryId: 'v1',
      awaitingEntry: false,
    });
  });

  it('refuses an assignment the rules would silently ignore', async () => {
    // A duplicate start hands back the existing run. Consuming the passing
    // anyway would lose it from the list with nothing timed.
    const { service, saved } = makeService({
      stored: { ...awaiting },
      startRun: jest.fn().mockResolvedValue({
        id: 'r1',
        startTime: new Date('2026-01-01T11:00:00.000Z'),
      }),
    });

    await expect(service.assignEntry('e1', 'v1', null)).rejects.toThrow(
      ConflictException,
    );
    expect(saved).toHaveLength(0);
  });

  it('dismisses a passing without timing it', async () => {
    const { service, saved, startRun } = makeService({
      stored: { ...awaiting },
    });

    await service.dismissAwaiting('e1', null);

    expect(startRun).not.toHaveBeenCalled();
    expect(saved.at(-1)).toMatchObject({
      entryId: null,
      awaitingEntry: false,
    });
  });
});

describe('DetectionsService detections from a previous event', () => {
  const old = new Date(Date.now() - DETECTION_MAX_AGE_MS - 60_000);

  it('acknowledges a detection older than 24 h without storing it', async () => {
    // Returning normally PUBACKs it, so the gate drops it from its buffer.
    const { service, saved } = makeService({});

    await expect(
      service.handleMqttMessage(
        detection({ timestampGate: old.toISOString() }),
      ),
    ).resolves.not.toThrow();

    expect(saved).toHaveLength(0);
  });

  it('stores an old detection whose time of day was unknown, but times nothing by it', async () => {
    const { service, saved, startRun } = makeService({});

    await service.handleMqttMessage(
      detection({
        timestampGate: old.toISOString(),
        metadata: { timeUnknown: true },
      }),
    );

    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('judges age after the clock correction', async () => {
    // The gate's clock is behind: corrected, the passing is recent.
    const { service, saved } = makeService({ clockCorrectionMs: 2 * 60_000 });

    await service.handleMqttMessage(
      detection({ timestampGate: old.toISOString() }),
    );

    expect(saved.at(-1)).toMatchObject({ eventId: 'e1', processed: true });
  });
});

describe('DetectionsService raw payload', () => {
  it('stores the payload as published, metadata included', async () => {
    // The ESP32 gate flags a passing it timed without a set clock; parsing
    // drops `metadata`, so only the stored payload keeps that evidence.
    const { service, saved } = makeService({});
    const message = detection({ metadata: { timeUnknown: true } });

    await service.handleMqttMessage(message);

    expect(saved[0].rawPayload).toBe(message.payload.toString());
    expect(JSON.parse(saved[0].rawPayload)).toMatchObject({
      metadata: { timeUnknown: true },
    });
  });

  it('ignores an oversized payload instead of storing it', async () => {
    const { service, saved } = makeService({});

    await service.handleMqttMessage(
      detection({ metadata: { filler: 'x'.repeat(5000) } }),
    );

    expect(saved).toHaveLength(0);
  });
});
