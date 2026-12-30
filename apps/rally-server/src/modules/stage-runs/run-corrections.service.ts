import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ApiErrorCode,
  ChangeAction,
  StageScoring,
  StageStatus,
} from '@rally-gate/shared';
import { IsNull, Repository } from 'typeorm';
import { apiError } from '../../common/api-error';
import { isUniqueViolation } from '../../common/db-errors';
import { recordChange, runSnapshot } from '../changes/record-change';
import { Stage } from '../stages/stage.entity';
import { StagesService } from '../stages/stages.service';
import { DidNotStart } from './did-not-start.entity';
import { StageRun } from './stage-run.entity';
import { StageSplit } from './stage-split.entity';
import { isUntouchedSlot } from './untouched-slot';
import {
  type StageRunWithStatus,
  isValidRunDuration,
  durationMs,
  assertValidRunDuration,
  parseTime,
} from './stage-run-rules';
import { StageRunsService } from './stage-runs.service';

export interface StageRunCorrection {
  startTime?: string;
  finishTime?: string | null;
}

export interface ManualStageRunInput {
  entryId: string;
  stageId: string;
  /** Absent means "now" by the server's clock, which the gates sync to. */
  startTime?: string;
  finishTime?: string;
}

@Injectable()
export class RunCorrectionsService {
  constructor(
    @InjectRepository(StageRun)
    private readonly stageRuns: Repository<StageRun>,
    @InjectRepository(StageSplit)
    private readonly stageSplits: Repository<StageSplit>,
    private readonly stageRunsService: StageRunsService,
    private readonly stagesService: StagesService,
    private readonly emitter: EventEmitter2,
    @InjectRepository(DidNotStart)
    private readonly dns: Repository<DidNotStart>,
  ) {}

  private async isStageClosed(stageId: string): Promise<boolean> {
    const stage = await this.stagesService.findOne(stageId);
    return stage?.status === StageStatus.CLOSED;
  }

  /** Admin override: fix a run's timing when a gate detection was missed or wrong. */
  async correctRun(
    id: string,
    patch: StageRunCorrection,
    by: string | null,
  ): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    const before = runSnapshot(run);
    if (patch.startTime !== undefined) {
      run.startTime = parseTime(patch.startTime, 'startTime');
      run.startManual = true;
    }
    if (patch.finishTime !== undefined) {
      run.finishTime = patch.finishTime
        ? parseTime(patch.finishTime, 'finishTime')
        : null;
      run.finishManual = !!run.finishTime;
      // A finish typed in is the marshal's call, unlike a gate passing after
      // DNF. Cleared on a closed stage, the run is DNF again: closing left no
      // run open, and nothing could finish it now.
      run.dnf = !run.finishTime && (await this.isStageClosed(run.stageId));
    }
    // Checked against the merged result, not the patch: correcting only one
    // of the two still has to leave the pair ordered.
    if (run.finishTime) {
      assertValidRunDuration(run.startTime, run.finishTime);
    }
    run.durationMs = durationMs(run.startTime, run.finishTime);
    const saved = await this.stageRunsService.saveRecorded(
      run,
      by,
      ChangeAction.RUN_CORRECTED,
      before,
    );
    const withStatus = await this.stageRunsService.withStatus(saved);
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /** Admin override: record a run whose start (and maybe finish) detection never arrived. */
  async createManual(
    input: ManualStageRunInput,
    by: string | null,
  ): Promise<StageRunWithStatus> {
    const startTime = input.startTime
      ? parseTime(input.startTime, 'startTime')
      : new Date();
    const finishTime = input.finishTime
      ? parseTime(input.finishTime, 'finishTime')
      : null;
    if (finishTime) {
      assertValidRunDuration(startTime, finishTime);
    }
    const attempt = await this.stageRunsService.nextAttempt(
      input.entryId,
      input.stageId,
    );
    const run = this.stageRuns.create({
      entryId: input.entryId,
      stageId: input.stageId,
      attempt,
      run: (await this.stageRunsService.isShakedown(input.stageId))
        ? attempt
        : 1,
      startTime,
      finishTime,
      startManual: true,
      finishManual: !!finishTime,
      durationMs: durationMs(startTime, finishTime),
      // On a closed stage nothing could finish it; closing left no run open.
      dnf: !finishTime && (await this.isStageClosed(input.stageId)),
    });
    let saved: StageRun;
    try {
      saved = await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.RUN_CREATED,
        null,
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        // An entry has at most one non-voided attempt per stage. Recording
        // a re-run by hand therefore means voiding the previous attempt
        // first — the same act that frees the car for a gate-timed re-run.
        throw new ConflictException(
          apiError(
            ApiErrorCode.ATTEMPT_ALREADY_COUNTS,
            `Entry ${input.entryId} already has an attempt on stage ${input.stageId} that counts; void it first to record another`,
          ),
        );
      }
      throw err;
    }
    await this.stageRunsService.clearDns(input.entryId, input.stageId);
    const withStatus = await this.stageRunsService.withStatus(saved);
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /**
   * "Finish now": a hand-timed finish stamped with the server clock, the
   * fallback when the finish gate misses a car. Unlike a gate finish it
   * refuses instead of ignoring, so a double click can't move a time.
   */
  async finishNow(id: string, by: string | null): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    if (
      run.voided ||
      run.finishTime ||
      run.dnf ||
      (await this.isStageClosed(run.stageId))
    ) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.RUN_NOT_FINISHABLE,
          `StageRun ${id} is ${run.voided ? 'voided' : run.finishTime ? 'already finished' : run.dnf ? 'DNF' : 'on a closed stage'}`,
        ),
      );
    }
    const finishTime = new Date();
    if (!isValidRunDuration(run.startTime, finishTime)) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.RUN_STARTS_IN_FUTURE,
          `StageRun ${id} starts after now; correct its start first`,
        ),
      );
    }
    const before = runSnapshot(run);
    run.finishTime = finishTime;
    run.finishManual = true;
    run.durationMs = durationMs(run.startTime, finishTime);
    const finished = await this.stageRunsService.withStatus(
      await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.RUN_FINISHED,
        before,
      ),
    );
    this.emitter.emit('stage-run.updated', finished);
    return finished;
  }

  /**
   * Strikes out an attempt — the red-flag action. The row stays: it is the
   * record of what was originally timed, which is exactly what a protest
   * would turn on, so this is deliberately not a delete.
   *
   * Once voided the entry has no active and no finished attempt on the
   * stage, so the *start gate* opens the re-run by itself on the car's next
   * pass. That is the point of doing it this way rather than hand-entering a
   * replacement run: both ends of the re-run stay gate-timed.
   */
  async voidRun(id: string, by: string | null): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    run.voided = true;
    const withStatus = await this.stageRunsService.withStatus(
      await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.RUN_VOIDED,
        null,
      ),
    );
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /**
   * Reverses a void. Allowed exactly when no other attempt survives in its
   * place: the same `run`, or, both open, the entry's one open run. Refuses
   * rather than cascading: striking out a run the car actually drove is the
   * marshal's call to make explicitly, not a side effect of "restore".
   */
  async unvoidRun(id: string, by: string | null): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    const survivor = (
      await this.stageRuns.find({
        where: {
          entryId: run.entryId,
          stageId: run.stageId,
          voided: false,
        },
      })
    ).find(
      (other) =>
        other.id !== run.id &&
        (other.run === run.run || (!other.finishTime && !run.finishTime)),
    );

    if (survivor) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.OTHER_ATTEMPT_COUNTS,
          `Attempt ${survivor.attempt} already counts for this stage; void it first if attempt ${run.attempt} should count instead`,
          { blockingAttempt: survivor.attempt, attempt: run.attempt },
        ),
      );
    }

    run.voided = false;
    const withStatus = await this.stageRunsService.withStatus(
      await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.RUN_RESTORED,
        null,
      ),
    );
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /**
   * DNF on this stage, at once: the car leaves "On stage", its splits stop
   * counting and a gate finish after it times nothing. On a shakedown it
   * only ends the open run, so the car can start again.
   */
  async markDnf(id: string, by: string | null): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    await this.assertStageOpen(run.stageId);
    if (run.voided || run.finishTime || run.dnf) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.RUN_NOT_DNFABLE,
          `StageRun ${id} is voided, finished or DNF already`,
        ),
      );
    }
    const before = runSnapshot(run);
    run.dnf = true;
    const withStatus = await this.stageRunsService.withStatus(
      await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.DNF_MARKED,
        before,
      ),
    );
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /** Undoes a DNF while the stage runs. 409s like unvoid if the car has
   *  started another run since (a shakedown). */
  async undoDnf(id: string, by: string | null): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    await this.assertStageOpen(run.stageId);
    if (!run.dnf) {
      return this.stageRunsService.withStatus(run);
    }
    const open = run.voided
      ? null
      : await this.stageRunsService.findActive(run.entryId, run.stageId);
    if (open) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.OTHER_ATTEMPT_COUNTS,
          `Attempt ${open.attempt} is open on this stage; void it first if attempt ${run.attempt} should count instead`,
          { blockingAttempt: open.attempt, attempt: run.attempt },
        ),
      );
    }
    const before = runSnapshot(run);
    run.dnf = false;
    const withStatus = await this.stageRunsService.withStatus(
      await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.DNF_UNDONE,
        before,
      ),
    );
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /**
   * DNS on this stage, at once: the car drops out of Up next and the start
   * card. Only without a counting run, but an untouched slot run (no start
   * passing, no split) is deleted as a cancelled countdown is: its slot
   * stays empty and nobody moves up.
   */
  async markDns(
    entryId: string,
    stageId: string,
    by: string | null,
  ): Promise<void> {
    const stage = await this.assertStageOpen(stageId);
    if (stage.status === StageStatus.NOT_STARTED) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.STAGE_NOT_STARTED,
          `Stage ${stageId} hasn't started`,
          { stage: stageId },
        ),
      );
    }
    if (stage.scoring === StageScoring.NONE) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.DNS_ON_SHAKEDOWN,
          `Stage ${stageId} is a shakedown; nobody is due to start it`,
        ),
      );
    }
    const runs = await this.stageRuns.findBy({
      entryId,
      stageId,
      voided: false,
    });
    const slot =
      runs.length === 1 &&
      isUntouchedSlot(runs[0]) &&
      !(await this.stageSplits.existsBy({ stageRunId: runs[0].id }))
        ? runs[0]
        : null;
    const attemptCounts = () =>
      new ConflictException(
        apiError(
          ApiErrorCode.ATTEMPT_ALREADY_COUNTS,
          `Entry ${entryId} has a run on stage ${stageId} that counts`,
        ),
      );
    if (runs.length > 0 && !slot) throw attemptCounts();
    if (!slot && (await this.dns.existsBy({ entryId, stageId }))) return;
    await this.stageRuns.manager.transaction(async (manager) => {
      if (slot) {
        // Conditional: a start passing recorded since the read means the car
        // left after all.
        const { affected } = await manager.delete(StageRun, {
          id: slot.id,
          startPassingAt: IsNull(),
          finishTime: IsNull(),
        });
        if (!affected) throw attemptCounts();
        await recordChange(manager, by, {
          action: ChangeAction.COUNTDOWN_CANCELLED,
          entryId,
          stageId,
          subjectId: slot.id,
          before: runSnapshot(slot),
        });
      }
      await manager.save(DidNotStart, { entryId, stageId });
      await recordChange(manager, by, {
        action: ChangeAction.DNS_MARKED,
        entryId,
        stageId,
        subjectId: stageId,
      });
    });
    if (slot) {
      this.emitter.emit('stage-run.deleted', { id: slot.id, stageId });
    }
    this.emitter.emit('dns.changed', { entryId, stageId, dns: true });
  }

  /** Undoes a DNS while the stage runs; the car is due to start again. */
  async undoDns(
    entryId: string,
    stageId: string,
    by: string | null,
  ): Promise<void> {
    await this.assertStageOpen(stageId);
    const deleted = await this.stageRuns.manager.transaction(
      async (manager) => {
        const { affected } = await manager.delete(DidNotStart, {
          entryId,
          stageId,
        });
        if (affected) {
          await recordChange(manager, by, {
            action: ChangeAction.DNS_UNDONE,
            entryId,
            stageId,
            subjectId: stageId,
          });
        }
        return !!affected;
      },
    );
    if (deleted) {
      this.emitter.emit('dns.changed', { entryId, stageId, dns: false });
    }
  }

  /** DNF, DNS and their undo stop once the stage closes. */
  private async assertStageOpen(stageId: string): Promise<Stage> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    if (stage.status === StageStatus.CLOSED) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.STAGE_ALREADY_CLOSED,
          `Stage ${stageId} is closed; its DNF and DNS are final`,
          { stage: stageId },
        ),
      );
    }
    return stage;
  }

  async remove(id: string, by: string | null): Promise<void> {
    await this.stageRunsService.deleteRecorded(
      await this.stageRunsService.findOneOrFail(id),
      by,
      ChangeAction.RUN_DELETED,
    );
  }
}
