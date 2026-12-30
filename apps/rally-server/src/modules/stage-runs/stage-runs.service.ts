import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ApiErrorCode,
  ChangeAction,
  StageRunStatus,
  StageScoring,
  type RunSnapshot,
} from '@rally-gate/shared';
import { FindOptionsWhere, In, IsNull, Not, Repository } from 'typeorm';
import { apiError } from '../../common/api-error';
import { isUniqueViolation } from '../../common/db-errors';
import { recordChange, runSnapshot } from '../changes/record-change';
import { StagesService } from '../stages/stages.service';
import { DidNotStart } from './did-not-start.entity';
import { StageRun } from './stage-run.entity';
import { StageSplit } from './stage-split.entity';
import {
  type StageRunWithStatus,
  deriveStageRunStatus,
  countingRuns,
  runCounts,
  isValidRunDuration,
  durationMs,
} from './stage-run-rules';

export interface StageRunSplitPair {
  run: StageRun;
  split: StageSplit;
  elapsedMs: number;
}

@Injectable()
export class StageRunsService {
  private readonly logger = new Logger(StageRunsService.name);

  constructor(
    @InjectRepository(StageRun)
    private readonly stageRuns: Repository<StageRun>,
    @InjectRepository(StageSplit)
    private readonly stageSplits: Repository<StageSplit>,
    private readonly stagesService: StagesService,
    private readonly emitter: EventEmitter2,
    @InjectRepository(DidNotStart)
    private readonly dns: Repository<DidNotStart>,
  ) {}

  /** For the stage marshal check, before anything is changed. */
  async stageIdOf(id: string): Promise<string> {
    return (await this.findOneOrFail(id)).stageId;
  }

  async findOneOrFail(id: string): Promise<StageRun> {
    const run = await this.stageRuns.findOneBy({ id });
    if (!run) {
      throw new NotFoundException(
        apiError(ApiErrorCode.STAGE_RUN_NOT_FOUND, `StageRun ${id} not found`),
      );
    }
    return run;
  }

  withStatus(run: StageRun): Promise<StageRunWithStatus> {
    return Promise.resolve({ ...run, status: deriveStageRunStatus(run) });
  }

  async findAll(stageId?: string): Promise<StageRunWithStatus[]> {
    const runs = await this.stageRuns.find({
      where: stageId ? { stageId } : {},
      order: { startTime: 'DESC' },
    });
    return runs.map((run) => ({ ...run, status: deriveStageRunStatus(run) }));
  }

  // The finders below feed results, so each returns only the run that
  // counts per entry+stage. `findAll` deliberately does not — the
  // dashboard shows every attempt, including superseded ones.

  async findFinishedByStage(stageId: string): Promise<StageRun[]> {
    const runs = await this.stageRuns.find({
      where: { stageId, finishTime: Not(IsNull()) },
    });
    return countingRuns(runs).sort(
      (a, b) => (a.durationMs ?? 0) - (b.durationMs ?? 0),
    );
  }

  async findByStage(stageId: string): Promise<StageRun[]> {
    return countingRuns(await this.stageRuns.find({ where: { stageId } }));
  }

  async findAllFinished(): Promise<StageRun[]> {
    return countingRuns(
      await this.stageRuns.find({ where: { finishTime: Not(IsNull()) } }),
    );
  }

  /** Runs each entry drove on the stage, for a shakedown's results. */
  async countRunsByStage(stageId: string): Promise<Map<string, number>> {
    return runCounts(await this.stageRuns.find({ where: { stageId } }));
  }

  /**
   * The entry's in-progress attempt on this stage, if any. Voided runs are
   * excluded throughout: voiding is what releases an entry to run again, so
   * a voided row must stop counting as either "already running" or "already
   * finished" everywhere the rule engine checks. A DNF run is not in
   * progress either: a gate finish or split after a DNF times nothing.
   */
  findActive(entryId: string, stageId: string): Promise<StageRun | null> {
    return this.stageRuns.findOneBy({
      entryId,
      stageId,
      finishTime: IsNull(),
      voided: false,
      dnf: false,
    });
  }

  /** Whether the entry has any attempt on this stage, open or finished. */
  hasRun(entryId: string, stageId: string): Promise<boolean> {
    return this.stageRuns.existsBy({ entryId, stageId, voided: false });
  }

  /** The entry's last completed run on this stage, if any. */
  private findFinished(
    entryId: string,
    stageId: string,
  ): Promise<StageRun | null> {
    return this.stageRuns.findOne({
      where: { entryId, stageId, finishTime: Not(IsNull()), voided: false },
      order: { finishTime: 'DESC' },
    });
  }

  /** Finished or DNF: on a counted stage either blocks another start. */
  async findDone(entryId: string, stageId: string): Promise<StageRun | null> {
    return (
      (await this.findFinished(entryId, stageId)) ??
      this.stageRuns.findOneBy({
        entryId,
        stageId,
        voided: false,
        dnf: true,
      })
    );
  }

  /** Every attempt of these entries on any stage. */
  findByEntries(entryIds: string[]): Promise<StageRun[]> {
    return this.stageRuns.find({ where: { entryId: In(entryIds) } });
  }

  /** A shakedown is run as often as a car likes; every run counts. */
  async isShakedown(stageId: string): Promise<boolean> {
    const stage = await this.stagesService.findOne(stageId);
    return stage?.scoring === StageScoring.NONE;
  }

  /**
   * Next attempt number for this entry on this stage. Taken from the
   * highest existing attempt rather than a count, so deleting a phantom run
   * can't hand a later attempt a number that's already in use.
   */
  async nextAttempt(entryId: string, stageId: string): Promise<number> {
    const highest = await this.stageRuns.findOne({
      where: { entryId, stageId },
      order: { attempt: 'DESC' },
    });
    return (highest?.attempt ?? 0) + 1;
  }

  async startRun(
    entryId: string,
    stageId: string,
    startTime: Date,
  ): Promise<StageRunWithStatus> {
    const existing = await this.findActive(entryId, stageId);
    if (existing) {
      this.logger.warn(
        `Entry ${entryId} already has a running stage run on ${stageId}, ignoring duplicate start`,
      );
      return this.withStatus(existing);
    }
    const shakedown = await this.isShakedown(stageId);
    const finished = shakedown
      ? await this.findFinished(entryId, stageId)
      : await this.findDone(entryId, stageId);
    if (
      finished &&
      shakedown &&
      startTime.getTime() <= finished.finishTime!.getTime()
    ) {
      // A start from before the last finish is a late passing of a run
      // already timed, not a new one; runs never overlap.
      this.logger.warn(
        `Start ${startTime.toISOString()} for entry ${entryId} on shakedown ${stageId} is not after its last finish, ignoring it`,
      );
      return this.withStatus(finished);
    }
    if (finished && !shakedown) {
      // Re-runs are supported, but a gate detection must not be what starts
      // one. The start gate stays live for the rest of the field while a
      // finished car is recovered back past it, so treating any post-finish
      // start as a new attempt would routinely manufacture a phantom run —
      // and since results count the *latest* attempt, that phantom would
      // silently replace a real time. A re-run is therefore an explicit
      // marshal action (`POST /stage-runs`); the finish gate then completes
      // it on its own, because `findActive` picks up the new open run.
      this.logger.warn(
        `Entry ${entryId} already finished stage ${stageId}, ignoring restart (create a re-run explicitly if the stage was red-flagged)`,
      );
      return this.withStatus(finished);
    }
    const attempt = await this.nextAttempt(entryId, stageId);
    const run = this.stageRuns.create({
      entryId,
      stageId,
      startTime,
      attempt,
      run: shakedown ? attempt : 1,
    });
    try {
      const saved = await this.stageRuns.save(run);
      await this.clearDns(entryId, stageId);
      return this.withStatus(saved);
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }
      // Lost a race with a concurrent detection for the same passing — the
      // partial unique index (one non-voided attempt per entry and stage)
      // catches it, since both callers can clear `findActive` first.
      const raced =
        (await this.findActive(entryId, stageId)) ??
        (await this.findDone(entryId, stageId));
      return this.withStatus(raced!);
    }
  }

  async finishRun(
    entryId: string,
    stageId: string,
    finishTime: Date,
    manual = false,
  ): Promise<StageRunWithStatus | null> {
    const run = await this.findActive(entryId, stageId);
    if (!run) {
      this.logger.warn(
        `No active stage run for entry ${entryId} on ${stageId}, ignoring finish event`,
      );
      return null;
    }
    if (!isValidRunDuration(run.startTime, finishTime)) {
      // Log and ignore, like the duplicate-start/out-of-order cases above —
      // a bad detection shouldn't error out the MQTT pipeline. A burst of
      // these means the finish gate's clock is behind the start gate's.
      this.logger.warn(
        `Finish ${finishTime.toISOString()} is not after start ${run.startTime.toISOString()} for entry ${entryId} on ${stageId} (check gate clock sync), ignoring finish event`,
      );
      return null;
    }
    run.finishTime = finishTime;
    run.finishManual = manual;
    run.durationMs = durationMs(run.startTime, finishTime);
    return this.withStatus(await this.stageRuns.save(run));
  }

  /**
   * A combined start/finish gate: the passing finishes the open run, or
   * starts one. Within `minDurationMs` of the start it is ignored: the same
   * passing reported twice, or the car pulling away after Start now. Decided
   * by arrival order, so a passing that arrives after a later one (a retry,
   * a passing assigned late) is misread; a marshal corrects that.
   */
  async startOrFinishRun(
    entryId: string,
    stageId: string,
    at: Date,
    minDurationMs: number,
  ): Promise<StageRunWithStatus | null> {
    const open = await this.findActive(entryId, stageId);
    if (!open) {
      return this.startRun(entryId, stageId, at);
    }
    if (at.getTime() - open.startTime.getTime() < minDurationMs) {
      this.logger.warn(
        `Passing for entry ${entryId} on ${stageId} is within ${minDurationMs} ms of its start, ignoring it as the same passing`,
      );
      return null;
    }
    return this.finishRun(entryId, stageId, at);
  }

  async recordSplit(
    entryId: string,
    stageId: string,
    gateId: string,
    splitIndex: number,
    at: Date,
  ): Promise<StageSplit | null> {
    const run = await this.findActive(entryId, stageId);
    if (!run) {
      this.logger.warn(
        `No active stage run for entry ${entryId} on ${stageId}, ignoring split event`,
      );
      return null;
    }
    if (at.getTime() <= run.startTime.getTime()) {
      // A negative elapsed time would lead the split ranking: a skewed
      // clock, or a car passing a split before its slot.
      this.logger.warn(
        `Split ${at.toISOString()} is not after start ${run.startTime.toISOString()} for entry ${entryId} on ${stageId}, ignoring it`,
      );
      return null;
    }
    const existing = await this.stageSplits.findOneBy({
      stageRunId: run.id,
      gateId,
    });
    if (existing) {
      this.logger.warn(
        `Split for gate ${gateId} already recorded for run ${run.id}, ignoring duplicate`,
      );
      return existing;
    }
    const split = this.stageSplits.create({
      stageRunId: run.id,
      gateId,
      splitIndex,
      timestamp: at,
    });
    return this.stageSplits.save(split);
  }

  findDns(stageId?: string): Promise<DidNotStart[]> {
    return this.dns.find({ where: stageId ? { stageId } : {} });
  }

  /** A run started for the car ends its DNS on the stage. */
  async clearDns(entryId: string, stageId: string): Promise<void> {
    const { affected } = await this.dns.delete({ entryId, stageId });
    if (affected) {
      this.emitter.emit('dns.changed', { entryId, stageId, dns: false });
    }
  }

  /** False, with nothing changed, if the run is gone or no longer `onlyIf`. */
  async deleteRecorded(
    run: StageRun,
    by: string | null,
    action: ChangeAction,
    onlyIf: FindOptionsWhere<StageRun> = {},
  ): Promise<boolean> {
    const deleted = await this.stageRuns.manager.transaction(
      async (manager) => {
        const { affected } = await manager.delete(StageRun, {
          ...onlyIf,
          id: run.id,
        });
        if (!affected) return false;
        // No foreign keys, so splits don't cascade.
        await manager.delete(StageSplit, { stageRunId: run.id });
        await recordChange(manager, by, {
          action,
          entryId: run.entryId,
          stageId: run.stageId,
          subjectId: run.id,
          before: runSnapshot(run),
        });
        return true;
      },
    );
    if (deleted) {
      this.emitter.emit('stage-run.deleted', {
        id: run.id,
        stageId: run.stageId,
      });
    }
    return deleted;
  }

  /** A hand-made change and its `ChangeRecord`, in one transaction. */
  saveRecorded(
    run: StageRun,
    by: string | null,
    action: ChangeAction,
    before: RunSnapshot | null,
  ): Promise<StageRun> {
    return this.stageRuns.manager.transaction(async (manager) => {
      const saved = await manager.save(StageRun, run);
      await recordChange(manager, by, {
        action,
        entryId: saved.entryId,
        stageId: saved.stageId,
        subjectId: saved.id,
        before,
        after: runSnapshot(saved),
      });
      return saved;
    });
  }

  async findSplitsForStage(stageId: string): Promise<StageSplit[]> {
    const runs = await this.stageRuns.find({
      where: { stageId },
      select: { id: true },
    });
    if (runs.length === 0) {
      return [];
    }
    return this.stageSplits.find({
      where: { stageRunId: In(runs.map((run) => run.id)) },
      order: { splitIndex: 'ASC' },
    });
  }

  async findSplitsForStageAtIndex(
    stageId: string,
    splitIndex: number,
  ): Promise<StageRunSplitPair[]> {
    // Through findByStage, not a direct query: that is what applies
    // `countingRuns`, so a voided attempt's splits stop appearing on the
    // live split leaderboard.
    const runs = await this.findByStage(stageId);
    const activeRuns = runs.filter(
      (run) => deriveStageRunStatus(run) !== StageRunStatus.DNF,
    );
    if (activeRuns.length === 0) {
      return [];
    }
    const runIds = activeRuns.map((run) => run.id);
    const splits = await this.stageSplits.find({
      where: { stageRunId: In(runIds), splitIndex },
    });
    const runById = new Map(activeRuns.map((run) => [run.id, run]));
    // Dropping unmatched splits rather than asserting non-null: a pair with
    // no run would reach `getSplitClassification`, which reads `pair.run`.
    // Likewise a split a corrected start now lies after: it would lead.
    return splits.flatMap((split) => {
      const run = runById.get(split.stageRunId);
      if (!run) return [];
      const elapsedMs = split.timestamp.getTime() - run.startTime.getTime();
      return elapsedMs > 0 ? [{ run, split, elapsedMs }] : [];
    });
  }
}
