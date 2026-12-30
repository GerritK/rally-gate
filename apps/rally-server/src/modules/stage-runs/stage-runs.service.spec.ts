import { withFakeTransaction } from '../../common/fake-transaction';
import { StageRunStatus, StageScoring, StageStatus } from '@rally-gate/shared';
import type { StageRun } from './stage-run.entity';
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
    noDns() as never,
  );
  return { service, stageRuns };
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
      noDns() as never,
    );

    const pairs = await service.findSplitsForStageAtIndex('s1', 1);

    expect(pairs.map((p) => p.split.id)).toEqual(['s-live']);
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
