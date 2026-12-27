import { withFakeTransaction } from '../../common/fake-transaction';
import {
  ChangeAction,
  StageRunStatus,
  StageScoring,
  StageStatus,
} from '@rally-gate/shared';
import type { StageRun } from './stage-run.entity';
import {
  deriveStageRunStatus,
  countingRuns,
  StageRunsService,
} from './stage-runs.service';

/**
 * Shaped like what the sqlite driver actually throws — the code is what
 * `isUniqueViolation` matches on. `db-errors.spec.ts` pins that against a
 * real constraint violation; this is only a stand-in for the service tests.
 */
function uniqueViolation(): Error {
  return Object.assign(new Error('UNIQUE constraint failed'), {
    code: 'SQLITE_CONSTRAINT_UNIQUE',
  });
}

describe('countingRuns', () => {
  const run = (
    entryId: string,
    stageId: string,
    attempt: number,
    durationMs: number,
  ) =>
    ({
      entryId,
      stageId,
      attempt,
      durationMs,
    }) as StageRun;

  it('takes the fastest finished run of a shakedown', () => {
    const slow = run('v1', 'SD', 1, 120_000);
    const fast = run('v1', 'SD', 2, 90_000);
    const slower = run('v1', 'SD', 3, 130_000);

    expect(countingRuns([slow, fast, slower])).toEqual([fast]);
  });

  it('counts an open run only while the car has no finished one', () => {
    const finished = run('v1', 'SD', 1, 120_000);
    const open = { ...run('v1', 'SD', 2, 0), durationMs: null };

    expect(countingRuns([finished, open])).toEqual([finished]);
    expect(countingRuns([open, finished])).toEqual([finished]);
    expect(countingRuns([open])).toEqual([open]);
  });

  it('ignores a voided attempt so results fall back to the surviving one', () => {
    const original = run('v1', 'SS1', 1, 90_000);
    const voidedRerun = { ...run('v1', 'SS1', 2, 120_000), voided: true };

    expect(countingRuns([original, voidedRerun])).toEqual([original]);
  });

  it('yields no result at all when every attempt is voided', () => {
    const only = { ...run('v1', 'SS1', 1, 90_000), voided: true };

    expect(countingRuns([only])).toEqual([]);
  });

  it('keeps attempts on different stages and by different entries apart', () => {
    const a = run('v1', 'SS1', 1, 90_000);
    const b = run('v1', 'SS2', 1, 95_000);
    const c = run('v2', 'SS1', 1, 88_000);

    expect(countingRuns([a, b, c])).toHaveLength(3);
  });
});

describe('deriveStageRunStatus', () => {
  it('is FINISHED once a finishTime is set', () => {
    expect(deriveStageRunStatus({ finishTime: new Date() })).toBe(
      StageRunStatus.FINISHED,
    );
  });

  it('is STARTED when unfinished and not DNF', () => {
    expect(deriveStageRunStatus({ finishTime: undefined })).toBe(
      StageRunStatus.STARTED,
    );
  });

  it('is DNF when marked DNF', () => {
    expect(deriveStageRunStatus({ finishTime: null, dnf: true })).toBe(
      StageRunStatus.DNF,
    );
  });

  it('is VOIDED ahead of FINISHED, even with a finish time recorded', () => {
    const run = { finishTime: new Date(), voided: true };
    expect(deriveStageRunStatus(run)).toBe(StageRunStatus.VOIDED);
  });
});

/** No DNS rows: the run paths here clear none. */
const noDns = () => ({ delete: jest.fn().mockResolvedValue({ affected: 0 }) });

function makeService(
  run: Record<string, unknown> | null,
  stage: { status: StageStatus } = { status: StageStatus.NOT_STARTED },
) {
  const stageRuns = withFakeTransaction({
    findOneBy: jest.fn().mockResolvedValue(run),
    save: jest.fn().mockImplementation((r) => Promise.resolve(r)),
    delete: jest.fn().mockResolvedValue({ affected: run ? 1 : 0 }),
  });
  const stageSplits = {};
  const stagesService = { findOne: jest.fn().mockResolvedValue(stage) };
  const emitter = { emit: jest.fn() };
  const service = new StageRunsService(
    stageRuns as never,
    stageSplits as never,
    stagesService as never,
    emitter as never,
    {} as never,
    noDns() as never,
  );
  return { service, stageRuns, emitter };
}

describe('StageRunsService.findSplitsForStageAtIndex', () => {
  it('drops a voided attempt so its splits leave the live leaderboard', async () => {
    // Regression: this queried the repository directly instead of going
    // through findByStage, so it never applied countingRuns and a voided
    // attempt's split times kept showing on the split classification.
    const surviving = {
      id: 'r2',
      entryId: 'v1',
      stageId: 's1',
      attempt: 2,
      voided: false,
      startTime: new Date('2026-01-01T00:00:00.000Z'),
      finishTime: new Date(),
    };
    const voided = {
      id: 'r1',
      entryId: 'v1',
      stageId: 's1',
      attempt: 1,
      voided: true,
      finishTime: new Date(),
    };
    const timestamp = new Date('2026-01-01T00:00:02.000Z');
    const stageRuns = withFakeTransaction({
      find: jest.fn().mockResolvedValue([voided, surviving]),
    });
    const stageSplits = {
      find: jest.fn().mockResolvedValue([
        { id: 's-voided', stageRunId: 'r1', splitIndex: 1, timestamp },
        { id: 's-live', stageRunId: 'r2', splitIndex: 1, timestamp },
      ]),
    };
    const service = new StageRunsService(
      stageRuns as never,
      stageSplits as never,
      {
        findOne: jest.fn().mockResolvedValue({ status: StageStatus.ACTIVE }),
      } as never,
      { emit: jest.fn() } as never,
      {} as never,
      noDns() as never,
    );

    const pairs = await service.findSplitsForStageAtIndex('s1', 1);

    expect(pairs.map((p) => p.split.id)).toEqual(['s-live']);
  });
});

describe('StageRunsService.correctRun', () => {
  const baseRun = {
    id: 'r1',
    entryId: 'v1',
    stageId: 's1',
    startTime: new Date('2026-01-01T00:00:00.000Z'),
    finishTime: new Date('2026-01-01T00:01:00.000Z'),
    durationMs: 60_000,
  };

  it('recomputes durationMs from the corrected finish time', async () => {
    const { service, emitter } = makeService({ ...baseRun });

    const corrected = await service.correctRun(
      'r1',
      {
        finishTime: '2026-01-01T00:01:30.000Z',
      },
      null,
    );

    expect(corrected.durationMs).toBe(90_000);
    expect(corrected.status).toBe(StageRunStatus.FINISHED);
    expect(emitter.emit).toHaveBeenCalledWith('stage-run.updated', corrected);
  });

  it('records the old and new times and the device that changed them', async () => {
    const { service, stageRuns } = makeService({ ...baseRun });

    await service.correctRun(
      'r1',
      { finishTime: '2026-01-01T00:01:30.000Z' },
      'device-2',
    );

    expect(stageRuns.inserted).toHaveLength(1);
    expect(stageRuns.inserted[0]).toMatchObject({
      action: ChangeAction.RUN_CORRECTED,
      deviceId: 'device-2',
      entryId: 'v1',
      stageId: 's1',
      subjectId: 'r1',
      before: { finishTime: '2026-01-01T00:01:00.000Z' },
      after: { finishTime: '2026-01-01T00:01:30.000Z' },
    });
  });

  it('records nothing when the correction is refused', async () => {
    const { service, stageRuns } = makeService({ ...baseRun });

    await expect(
      service.correctRun(
        'r1',
        { finishTime: '2025-12-31T23:59:00.000Z' },
        'device-2',
      ),
    ).rejects.toThrow();
    expect(stageRuns.inserted).toEqual([]);
  });

  it('marks only the corrected end as hand-set, and a cleared finish as not', async () => {
    const { service } = makeService({ ...baseRun });

    const corrected = await service.correctRun(
      'r1',
      {
        startTime: '2026-01-01T00:00:05.000Z',
      },
      null,
    );
    expect(corrected.startManual).toBe(true);
    expect(corrected.finishManual).toBeFalsy();

    const cleared = await service.correctRun('r1', { finishTime: null }, null);
    expect(cleared.finishManual).toBe(false);
  });

  it('reports STARTED when finishTime is cleared and the stage is open', async () => {
    const { service } = makeService(
      { ...baseRun },
      { status: StageStatus.NOT_STARTED },
    );

    const corrected = await service.correctRun(
      'r1',
      { finishTime: null },
      null,
    );

    // Must be null, not undefined: TypeORM's save() silently skips
    // undefined properties (leaves the DB column untouched), so only null
    // actually clears finishTime — see the entity's doc comment.
    expect(corrected.finishTime).toBeNull();
    expect(corrected.durationMs).toBeNull();
    expect(corrected.status).toBe(StageRunStatus.STARTED);
  });

  it('makes the run DNF again when finishTime is cleared on a closed stage', async () => {
    const { service } = makeService(
      { ...baseRun },
      { status: StageStatus.CLOSED },
    );

    const corrected = await service.correctRun(
      'r1',
      { finishTime: null },
      null,
    );

    expect(corrected.status).toBe(StageRunStatus.DNF);
  });

  it('throws NotFoundException for a missing run', async () => {
    const { service } = makeService(null);
    await expect(service.correctRun('missing', {}, null)).rejects.toThrow(
      'StageRun missing not found',
    );
  });

  it('rejects a finish time at or before the start time', async () => {
    const { service, stageRuns } = makeService({ ...baseRun });

    await expect(
      service.correctRun(
        'r1',
        { finishTime: '2025-12-31T23:59:00.000Z' },
        null,
      ),
    ).rejects.toThrow('must be after startTime');
    expect(stageRuns.save).not.toHaveBeenCalled();
  });

  it('rejects a start time moved past an existing finish time', async () => {
    // Only startTime is patched here — the pair still has to end up ordered,
    // so the check runs against the merged run, not just the patch.
    const { service } = makeService({ ...baseRun });

    await expect(
      service.correctRun('r1', { startTime: '2026-01-01T00:02:00.000Z' }, null),
    ).rejects.toThrow('must be after startTime');
  });

  it('rejects an unparseable date instead of storing NaN', async () => {
    const { service, stageRuns } = makeService({ ...baseRun });

    await expect(
      service.correctRun('r1', { finishTime: 'yesterday-ish' }, null),
    ).rejects.toThrow('finishTime is not a valid date/time');
    expect(stageRuns.save).not.toHaveBeenCalled();
  });
});

describe('StageRunsService.unvoidRun', () => {
  const voidedRun = {
    id: 'r1',
    entryId: 'v1',
    stageId: 's1',
    attempt: 1,
    run: 1,
    voided: true,
    startTime: new Date('2026-01-01T00:00:00.000Z'),
    finishTime: new Date('2026-01-01T00:01:30.000Z'),
  };

  function makeUnvoidService(siblings: Record<string, unknown>[]) {
    const stageRuns = withFakeTransaction({
      findOneBy: jest.fn().mockResolvedValue({ ...voidedRun }),
      // The service filters itself out, so return it alongside the siblings
      // exactly as the repository would.
      find: jest.fn().mockResolvedValue(siblings),
      save: jest.fn().mockImplementation((r) => Promise.resolve(r)),
    });
    const stagesService = {
      findOne: jest.fn().mockResolvedValue({ status: StageStatus.NOT_STARTED }),
    };
    return {
      service: new StageRunsService(
        stageRuns as never,
        {} as never,
        stagesService as never,
        { emit: jest.fn() } as never,
        {} as never,
        noDns() as never,
      ),
      stageRuns,
    };
  }

  it('restores a void when nothing else survives on that stage', async () => {
    const { service } = makeUnvoidService([]);

    const restored = await service.unvoidRun('r1', null);

    expect(restored.voided).toBe(false);
    expect(restored.status).toBe(StageRunStatus.FINISHED);
  });

  // One rule covers every shape of "something else already counts", because
  // there is one invariant: at most one non-voided attempt per entry+stage.
  it.each([
    ['a higher attempt survives', { id: 'r2', attempt: 2 }],
    ['a lower attempt survives', { id: 'r0', attempt: 0 }],
  ])('refuses when %s', async (_label, survivor) => {
    const { service, stageRuns } = makeUnvoidService([
      { ...survivor, run: 1, voided: false, finishTime: new Date() },
    ]);

    await expect(service.unvoidRun('r1', null)).rejects.toThrow(
      `Attempt ${survivor.attempt} already counts`,
    );
    expect(stageRuns.save).not.toHaveBeenCalled();
  });

  it('restores a shakedown run beside the other runs that count', async () => {
    const { service } = makeUnvoidService([
      { id: 'r2', attempt: 2, run: 2, voided: false, finishTime: new Date() },
    ]);

    const restored = await service.unvoidRun('r1', null);

    expect(restored.voided).toBe(false);
  });

  it('refuses rather than cascading a void onto the surviving run', async () => {
    const { service, stageRuns } = makeUnvoidService([
      { id: 'r2', attempt: 2, run: 1, voided: false, finishTime: new Date() },
    ]);

    await expect(service.unvoidRun('r1', null)).rejects.toThrow();
    expect(stageRuns.save).not.toHaveBeenCalled();
  });
});

describe('StageRunsService.createManual', () => {
  it('throws ConflictException when the entry already has an unfinished run', async () => {
    const stageRuns = withFakeTransaction({
      findOne: jest.fn().mockResolvedValue(null), // nextAttempt lookup
      create: jest.fn().mockImplementation((r: unknown) => r),
      save: jest.fn().mockRejectedValue(uniqueViolation()),
    });
    const stagesService = { findOne: jest.fn() };
    const emitter = { emit: jest.fn() };
    const service = new StageRunsService(
      stageRuns as never,
      {} as never,
      stagesService as never,
      emitter as never,
      {} as never,
      noDns() as never,
    );

    await expect(
      service.createManual(
        {
          entryId: 'v1',
          stageId: 's1',
          startTime: '2026-01-01T00:00:00.000Z',
        },
        null,
      ),
    ).rejects.toThrow('already has an attempt on stage s1 that counts');
  });

  it('stamps a run without a start time with the server clock', async () => {
    const stageRuns = withFakeTransaction({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((r: { startTime: Date }) => r),
      save: jest.fn((r: unknown) => Promise.resolve(r)),
    });
    const service = new StageRunsService(
      stageRuns as never,
      {} as never,
      { findOne: jest.fn().mockResolvedValue(null) } as never,
      { emit: jest.fn() } as never,
      {} as never,
      noDns() as never,
    );
    const before = Date.now();

    await service.createManual({ entryId: 'v1', stageId: 's1' }, null);

    const { startTime } = stageRuns.create.mock.calls[0][0];
    expect(startTime.getTime()).toBeGreaterThanOrEqual(before);
    expect(startTime.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('rejects a finish time at or before the start time', async () => {
    const { service, stageRuns } = makeService(null);

    await expect(
      service.createManual(
        {
          entryId: 'v1',
          stageId: 's1',
          startTime: '2026-01-01T00:01:00.000Z',
          finishTime: '2026-01-01T00:00:00.000Z',
        },
        null,
      ),
    ).rejects.toThrow('must be after startTime');
    expect(stageRuns.save).not.toHaveBeenCalled();
  });
});

describe('StageRunsService.finishNow', () => {
  function makeFinishNowService(run: Record<string, unknown>) {
    const stageRuns = withFakeTransaction({
      findOneBy: jest.fn().mockResolvedValue(run),
      findOne: jest.fn().mockResolvedValue(run),
      save: jest.fn((r: unknown) => Promise.resolve(r)),
    });
    const stagesService = {
      findOne: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    };
    const emitter = { emit: jest.fn() };
    const service = new StageRunsService(
      stageRuns as never,
      {} as never,
      stagesService as never,
      emitter as never,
      {} as never,
      noDns() as never,
    );
    return { service, stageRuns, emitter };
  }

  it('finishes a running car with the server clock', async () => {
    const { service, emitter } = makeFinishNowService({
      id: 'r1',
      entryId: 'v1',
      stageId: 's1',
      startTime: new Date(Date.now() - 60_000),
      finishTime: null,
      voided: false,
    });

    const finished = await service.finishNow('r1', null);

    expect(finished.durationMs).toBeGreaterThanOrEqual(60_000);
    expect(finished.finishManual).toBe(true);
    expect(emitter.emit).toHaveBeenCalledWith('stage-run.updated', finished);
  });

  it('refuses a run that already finished, so a double click moves nothing', async () => {
    const { service, stageRuns } = makeFinishNowService({
      id: 'r1',
      startTime: new Date(Date.now() - 60_000),
      finishTime: new Date(),
      voided: false,
    });

    await expect(service.finishNow('r1', null)).rejects.toThrow(
      'already finished',
    );
    expect(stageRuns.save).not.toHaveBeenCalled();
  });
});

describe('StageRunsService.startOrFinishRun', () => {
  const start = new Date('2026-10-04T10:00:00Z');
  const after = (ms: number) => new Date(start.getTime() + ms);

  function makeCombinedService(open: StageRun | null) {
    const service = new StageRunsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      noDns() as never,
    );
    const internals = service as unknown as {
      findActive: () => Promise<StageRun | null>;
    };
    internals.findActive = jest.fn().mockResolvedValue(open);
    const startRun = jest
      .spyOn(service, 'startRun')
      .mockResolvedValue({ id: 'new' } as never);
    const finishRun = jest
      .spyOn(service, 'finishRun')
      .mockResolvedValue({ id: 'r1' } as never);
    return { service, startRun, finishRun };
  }

  it('starts a run when the car has none open', async () => {
    const { service, startRun, finishRun } = makeCombinedService(null);

    await service.startOrFinishRun('v1', 's1', start, 10_000);

    expect(startRun).toHaveBeenCalledWith('v1', 's1', start);
    expect(finishRun).not.toHaveBeenCalled();
  });

  it('finishes the open run once the minimum stage time has passed', async () => {
    const { service, startRun, finishRun } = makeCombinedService({
      startTime: start,
    } as StageRun);

    await service.startOrFinishRun('v1', 's1', after(95_000), 10_000);

    expect(finishRun).toHaveBeenCalledWith('v1', 's1', after(95_000));
    expect(startRun).not.toHaveBeenCalled();
  });

  it('ignores a passing within the minimum stage time as the same passing', async () => {
    const { service, startRun, finishRun } = makeCombinedService({
      startTime: start,
    } as StageRun);

    await expect(
      service.startOrFinishRun('v1', 's1', after(3_000), 10_000),
    ).resolves.toBeNull();
    expect(finishRun).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });
});

describe('StageRunsService.finishRun', () => {
  const activeRun = {
    id: 'r1',
    entryId: 'v1',
    stageId: 's1',
    startTime: new Date('2026-01-01T00:00:00.000Z'),
    finishTime: null,
  };

  it('records a finish after the start normally', async () => {
    const { service } = makeService({ ...activeRun });

    const finished = await service.finishRun(
      'v1',
      's1',
      new Date('2026-01-01T00:01:00.000Z'),
    );

    expect(finished?.durationMs).toBe(60_000);
  });

  it('ignores a finish before the start rather than storing a negative duration', async () => {
    // The classic clock-skew case: the finish gate's Pi is behind the start
    // gate's. Ranking sorts durationMs ascending, so persisting this would
    // silently put the car first.
    const { service, stageRuns } = makeService({ ...activeRun });

    const finished = await service.finishRun(
      'v1',
      's1',
      new Date('2025-12-31T23:59:00.000Z'),
    );

    expect(finished).toBeNull();
    expect(stageRuns.save).not.toHaveBeenCalled();
  });
});

describe('StageRunsService.startRun', () => {
  it('falls back to the existing row when it loses a race on the unique index', async () => {
    // Two detections for the same passing can both clear the findActive
    // check; the partial unique index on unfinished runs is what stops the
    // second one becoming a duplicate row.
    const existing = {
      id: 'r1',
      entryId: 'v1',
      stageId: 's1',
      startTime: new Date('2026-01-01T00:00:00.000Z'),
      finishTime: undefined,
    };
    const stageRuns = withFakeTransaction({
      findOneBy: jest
        .fn()
        .mockResolvedValueOnce(null) // findActive pre-check
        .mockResolvedValueOnce(existing), // findActive after losing the race
      findOne: jest.fn().mockResolvedValue(null), // findFinished pre-check
      create: jest.fn().mockImplementation((r: unknown) => r),
      save: jest.fn().mockRejectedValue(uniqueViolation()),
    });
    const stagesService = {
      findOne: jest.fn().mockResolvedValue({ status: StageStatus.NOT_STARTED }),
    };
    const service = new StageRunsService(
      stageRuns as never,
      {} as never,
      stagesService as never,
      { emit: jest.fn() } as never,
      {} as never,
      noDns() as never,
    );

    const result = await service.startRun(
      'v1',
      's1',
      new Date('2026-01-01T00:00:00.000Z'),
    );

    expect(result.id).toBe('r1');
    expect(result.status).toBe(StageRunStatus.STARTED);
  });

  describe('a car that already finished', () => {
    const finished = {
      id: 'r1',
      entryId: 'v1',
      stageId: 's1',
      attempt: 1,
      run: 1,
      voided: false,
      startTime: new Date('2026-01-01T00:00:00.000Z'),
      finishTime: new Date('2026-01-01T00:01:30.000Z'),
      durationMs: 90_000,
    };

    function makeFinishedService(scoring: StageScoring) {
      const stageRuns = withFakeTransaction({
        findOneBy: jest.fn().mockResolvedValue(null), // no open run
        findOne: jest.fn().mockResolvedValue(finished), // findFinished, nextAttempt
        create: jest.fn().mockImplementation((r: unknown) => r),
        save: jest.fn().mockImplementation((r) => Promise.resolve(r)),
      });
      const stagesService = {
        findOne: jest
          .fn()
          .mockResolvedValue({ status: StageStatus.ACTIVE, scoring }),
      };
      const service = new StageRunsService(
        stageRuns as never,
        {} as never,
        stagesService as never,
        { emit: jest.fn() } as never,
        {} as never,
        noDns() as never,
      );
      return { service, stageRuns };
    }

    it('ignores a restart on a counted stage', async () => {
      const { service, stageRuns } = makeFinishedService(StageScoring.OVERALL);

      const result = await service.startRun(
        'v1',
        's1',
        new Date('2026-01-01T00:05:00.000Z'),
      );

      expect(result.id).toBe('r1');
      expect(stageRuns.save).not.toHaveBeenCalled();
    });

    it('starts its next run on a shakedown', async () => {
      const { service } = makeFinishedService(StageScoring.NONE);
      const at = new Date('2026-01-01T00:05:00.000Z');

      const result = await service.startRun('v1', 's1', at);

      expect(result).toMatchObject({ attempt: 2, run: 2, startTime: at });
      expect(result.status).toBe(StageRunStatus.STARTED);
    });

    it('ignores a shakedown start from before its last finish', async () => {
      const { service, stageRuns } = makeFinishedService(StageScoring.NONE);

      const result = await service.startRun(
        'v1',
        's1',
        new Date('2026-01-01T00:01:00.000Z'),
      );

      expect(result.id).toBe('r1');
      expect(stageRuns.save).not.toHaveBeenCalled();
    });
  });
});
