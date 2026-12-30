import { BadRequestException } from '@nestjs/common';
import { ApiErrorCode, StageRunStatus } from '@rally-gate/shared';
import { apiError } from '../../common/api-error';
import type { StageRun } from './stage-run.entity';

export type StageRunWithStatus = StageRun & { status: StageRunStatus };

/** Status is derived, never stored — see the note on `StageRun`. */
export function deriveStageRunStatus(
  run: Pick<StageRun, 'finishTime'> & Partial<Pick<StageRun, 'voided' | 'dnf'>>,
): StageRunStatus {
  // First: a voided run usually does have a finishTime, and FINISHED would
  // present a struck-out time as a result.
  if (run.voided) {
    return StageRunStatus.VOIDED;
  }
  if (run.finishTime) {
    return StageRunStatus.FINISHED;
  }
  return run.dnf ? StageRunStatus.DNF : StageRunStatus.STARTED;
}

/**
 * Collapses a set of runs to the one that counts per entry+stage.
 *
 * A stage that gets red-flagged is re-run, and both attempts are kept — the
 * earlier one is evidence, not garbage — so only a non-voided run counts. On
 * a counted stage the unique index leaves one; on a shakedown every run
 * survives and the fastest finished one is the result, an open one only
 * while there is none. Every query feeding classification passes through
 * here rather than leaving each caller to remember.
 */
export function countingRuns(runs: StageRun[]): StageRun[] {
  const counting = new Map<string, StageRun>();
  for (const run of runs) {
    // Every attempt voided means no result at all — the correct reading of
    // "that run didn't happen".
    if (run.voided) {
      continue;
    }
    const key = `${run.entryId}:${run.stageId}`;
    const seen = counting.get(key);
    if (
      !seen ||
      (run.durationMs != null &&
        (seen.durationMs == null || run.durationMs < seen.durationMs))
    ) {
      counting.set(key, run);
    }
  }
  return [...counting.values()];
}

/** Non-voided runs per entry, the open one included. */
export function runCounts(runs: StageRun[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const run of runs) {
    if (!run.voided) {
      counts.set(run.entryId, (counts.get(run.entryId) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * A finish must be strictly after its start. Nothing downstream re-checks
 * this: `ClassificationService.rank` sorts `durationMs` ascending, so a
 * negative duration doesn't surface as an error — it takes first place. The
 * two ways it happens are both routine rather than exotic: the finish gate's
 * clock trailing the start gate's (the two are separate Pis, see CLAUDE.md
 * "Timing correctness"), and a mistyped manual correction.
 */
export function isValidRunDuration(startTime: Date, finishTime: Date): boolean {
  return finishTime.getTime() > startTime.getTime();
}

/** Callers check `isValidRunDuration` first. */
export function durationMs(
  startTime: Date,
  finishTime?: Date | null,
): number | null {
  return finishTime ? finishTime.getTime() - startTime.getTime() : null;
}

/** Throwing form of {@link isValidRunDuration}, for the admin HTTP paths. */
export function assertValidRunDuration(
  startTime: Date,
  finishTime: Date,
): void {
  if (!isValidRunDuration(startTime, finishTime)) {
    throw new BadRequestException(
      apiError(
        ApiErrorCode.FINISH_NOT_AFTER_START,
        `finishTime (${finishTime.toISOString()}) must be after startTime (${startTime.toISOString()})`,
      ),
    );
  }
}

/**
 * An Invalid Date has a NaN getTime() rather than throwing, so unparseable
 * input reaching here would propagate into durationMs. See `dto.ts` for why
 * the pipe's `@IsISO8601` isn't the only check.
 */
export function parseTime(value: string, field: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(
      apiError(
        ApiErrorCode.INVALID_TIME,
        `${field} is not a valid date/time: ${value}`,
      ),
    );
  }
  return parsed;
}
