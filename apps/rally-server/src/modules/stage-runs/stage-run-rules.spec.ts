import { StageRunStatus } from '@rally-gate/shared';
import type { StageRun } from './stage-run.entity';
import { countingRuns, deriveStageRunStatus } from './stage-run-rules';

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
