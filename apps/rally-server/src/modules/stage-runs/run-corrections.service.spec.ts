import { withFakeTransaction } from '../../common/fake-transaction';
import { ChangeAction, StageRunStatus, StageStatus } from '@rally-gate/shared';
import { RunCorrectionsService } from './run-corrections.service';
import { StageRunsService } from './stage-runs.service';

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

/** No DNS rows: the run paths here clear none. */
const noDns = () => ({ delete: jest.fn().mockResolvedValue({ affected: 0 }) });

function makeCorrections(
  stageRuns: unknown,
  stagesService: unknown,
  emitter: unknown = { emit: jest.fn() },
) {
  const runs = new StageRunsService(
    stageRuns as never,
    {} as never,
    stagesService as never,
    emitter as never,
    noDns() as never,
  );
  return new RunCorrectionsService(
    stageRuns as never,
    {} as never,
    runs,
    stagesService as never,
    emitter as never,
    noDns() as never,
  );
}

function makeService(
  run: Record<string, unknown> | null,
  stage: { status: StageStatus } = { status: StageStatus.NOT_STARTED },
) {
  const stageRuns = withFakeTransaction({
    findOneBy: jest.fn().mockResolvedValue(run),
    save: jest.fn().mockImplementation((r) => Promise.resolve(r)),
    delete: jest.fn().mockResolvedValue({ affected: run ? 1 : 0 }),
  });
  const stagesService = { findOne: jest.fn().mockResolvedValue(stage) };
  const emitter = { emit: jest.fn() };
  const service = makeCorrections(stageRuns, stagesService, emitter);
  return { service, stageRuns, emitter };
}

describe('RunCorrectionsService.correctRun', () => {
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

describe('RunCorrectionsService.unvoidRun', () => {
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
      service: makeCorrections(stageRuns, stagesService),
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

describe('RunCorrectionsService.createManual', () => {
  it('throws ConflictException when the entry already has an unfinished run', async () => {
    const stageRuns = withFakeTransaction({
      findOne: jest.fn().mockResolvedValue(null), // nextAttempt lookup
      create: jest.fn().mockImplementation((r: unknown) => r),
      save: jest.fn().mockRejectedValue(uniqueViolation()),
    });
    const stagesService = { findOne: jest.fn() };
    const emitter = { emit: jest.fn() };
    const service = makeCorrections(stageRuns, stagesService, emitter);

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
    const service = makeCorrections(stageRuns, {
      findOne: jest.fn().mockResolvedValue(null),
    });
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

describe('RunCorrectionsService.finishNow', () => {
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
    const service = makeCorrections(stageRuns, stagesService, emitter);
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
