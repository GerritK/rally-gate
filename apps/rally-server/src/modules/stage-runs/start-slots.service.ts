import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
  ApiErrorCode,
  ChangeAction,
  type DelaySnapshot,
  COUNTDOWN_MS_KEY,
  DEFAULT_COUNTDOWN_MS,
  DEFAULT_JUMP_START_TOLERANCE_MS,
  DEFAULT_MIN_START_GAP_MS,
  DEFAULT_SLOT_INTERVAL_MS,
  EntryStatus,
  isOutOfEvent,
  JUMP_START_TOLERANCE_MS_KEY,
  MIN_START_GAP_MS_KEY,
  SLOT_PASSING_AFTER_MS,
  SLOT_PASSING_BEFORE_MS,
  StageScoring,
  StageStatus,
  StartMode,
} from '@rally-gate/shared';
import {
  In,
  IsNull,
  MoreThan,
  MoreThanOrEqual,
  Not,
  Or,
  Repository,
} from 'typeorm';
import { apiError } from '../../common/api-error';
import { isUniqueViolation } from '../../common/db-errors';
import { ChangeRecord } from '../changes/change-record.entity';
import { recordChange, runSnapshot } from '../changes/record-change';
import { SettingsService } from '../settings/settings.service';
import { Stage } from '../stages/stage.entity';
import { StagesService } from '../stages/stages.service';
import { StageRun } from './stage-run.entity';
import type { StageRunWithStatus } from './stage-run-rules';
import { StageRunsService } from './stage-runs.service';

export const slotIntervalMs = (stage: Stage): number =>
  stage.slotIntervalMs ?? DEFAULT_SLOT_INTERVAL_MS;

/** The posted timetable's last slot, gaps included; 0 without one. */
function postedEndMs(stage: Stage): number {
  if (!stage.firstStartTime || !stage.startOrder?.length) return 0;
  return (
    stage.firstStartTime.getTime() +
    slotIntervalMs(stage) * (stage.startOrder.length - 1)
  );
}

const slotAlreadyLeft = (entryId: string, stageId: string) =>
  new ConflictException(
    apiError(
      ApiErrorCode.SLOT_ALREADY_LEFT,
      `Entry ${entryId} has left on its slot on ${stageId}`,
    ),
  );

function assertTimetable(stage: Stage): void {
  if (stage.startMode !== StartMode.SLOT_SCHEDULE) {
    throw new ConflictException(
      apiError(
        ApiErrorCode.NOT_TIMETABLE_START,
        `Stage ${stage.id} doesn't start from a timetable`,
        { stage: stage.id },
      ),
    );
  }
}

/** Whether a slot stage's start passing at `at` can belong to this slot. */
function isNearSlot(slot: Date, at: Date, afterMs: number): boolean {
  const offset = at.getTime() - slot.getTime();
  return offset >= -SLOT_PASSING_BEFORE_MS && offset <= afterMs;
}

@Injectable()
export class StartSlotsService {
  private readonly logger = new Logger(StartSlotsService.name);

  constructor(
    @InjectRepository(StageRun)
    private readonly stageRuns: Repository<StageRun>,
    private readonly stageRunsService: StageRunsService,
    private readonly stagesService: StagesService,
    private readonly emitter: EventEmitter2,
    private readonly settings: SettingsService,
  ) {}

  /** Serialises countdowns, so two at once can't take the same slot. */
  private countdownQueue: Promise<unknown> = Promise.resolve();

  /**
   * The Countdown button (`SLOT_MANUAL`): a run whose start time is its
   * slot, server clock, queued behind the stage's latest slot. Refuses a car
   * already queued or on stage, or finished on a counted stage (void first
   * for a re-run); on a shakedown it is the car's next run.
   */
  startCountdown(
    entryId: string,
    stageId: string,
    by: string | null,
  ): Promise<StageRunWithStatus> {
    return this.enqueue(() =>
      this.queueSlot(entryId, stageId, by, false),
    ) as Promise<StageRunWithStatus>;
  }

  /**
   * A pre-start gate's trigger: as the button, but null for a car already
   * queued or on stage, stored and ignored, since a loop reads a car near it
   * many times. Recorded with no device: the server acted.
   */
  triggerCountdown(
    entryId: string,
    stageId: string,
  ): Promise<StageRunWithStatus | null> {
    return this.enqueue(() => this.queueSlot(entryId, stageId, null, true));
  }

  private enqueue<T>(slot: () => Promise<T>): Promise<T> {
    const next = this.countdownQueue.then(slot);
    this.countdownQueue = next.catch(() => undefined);
    return next;
  }

  private async queueSlot(
    entryId: string,
    stageId: string,
    by: string | null,
    ignoreBusy: boolean,
  ): Promise<StageRunWithStatus | null> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    if (stage.status !== StageStatus.ACTIVE) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.STAGE_NOT_ACTIVE,
          `Stage ${stageId} is ${stage.status}; countdowns run only on an active stage`,
          { stage: stageId },
        ),
      );
    }
    if (stage.startMode !== StartMode.SLOT_MANUAL) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.NOT_MANUAL_START,
          `Stage ${stageId} doesn't start by countdown`,
          { stage: stageId },
        ),
      );
    }
    const shakedown = stage.scoring === StageScoring.NONE;
    const busy =
      (await this.stageRunsService.findActive(entryId, stageId)) ??
      (shakedown
        ? null
        : await this.stageRunsService.findDone(entryId, stageId));
    if (busy) {
      if (ignoreBusy) {
        this.logger.log(
          `Entry ${entryId} is already queued, on stage or finished on ${stageId}, ignoring its pre-start detection`,
        );
        return null;
      }
      throw this.alreadyStarting(entryId, stageId);
    }
    const countdownMs = await this.settings.getNumber(
      COUNTDOWN_MS_KEY,
      DEFAULT_COUNTDOWN_MS,
    );
    const gapMs = await this.settings.getNumber(
      MIN_START_GAP_MS_KEY,
      DEFAULT_MIN_START_GAP_MS,
    );
    // Voided slots too: the line was taken at that time either way.
    const latest = await this.stageRuns.findOne({
      where: { stageId, plannedStartTime: Not(IsNull()) },
      order: { plannedStartTime: 'DESC' },
    });
    const slot = new Date(
      Math.max(
        Date.now() + countdownMs,
        (latest?.plannedStartTime?.getTime() ?? 0) + gapMs,
      ),
    );
    const attempt = await this.stageRunsService.nextAttempt(entryId, stageId);
    const run = this.stageRuns.create({
      entryId,
      stageId,
      attempt,
      run: shakedown ? attempt : 1,
      startTime: slot,
      plannedStartTime: slot,
    });
    let saved: StageRun;
    try {
      saved = await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.COUNTDOWN_STARTED,
        null,
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        if (ignoreBusy) return null;
        throw this.alreadyStarting(entryId, stageId);
      }
      throw err;
    }
    await this.stageRunsService.clearDns(entryId, stageId);
    const withStatus = await this.stageRunsService.withStatus(saved);
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /**
   * Activation of a timetable stage turns every slot into a slot run, so
   * from here on it is timed like a countdown. Skips a car that already has
   * a run there: activating twice creates nothing twice.
   */
  async createTimetableRuns(
    stageId: string,
    slots: { entryId: string; slot: Date }[],
  ): Promise<void> {
    const taken = new Set(
      (await this.stageRuns.find({ where: { stageId } })).map(
        (run) => run.entryId,
      ),
    );
    const created = await this.stageRuns.save(
      slots
        .filter(({ entryId }) => !taken.has(entryId))
        .map(({ entryId, slot }) =>
          this.stageRuns.create({
            entryId,
            stageId,
            attempt: 1,
            run: 1,
            startTime: slot,
            plannedStartTime: slot,
          }),
        ),
    );
    for (const run of created) {
      this.emitter.emit(
        'stage-run.updated',
        await this.stageRunsService.withStatus(run),
      );
    }
  }

  /**
   * New slot on a timetable: a car not ready goes after the last slot,
   * never into a gap, until it has left on its slot. A car with no run
   * there (withdrawn at activation, or its run voided) gets one.
   */
  newSlot(
    entryId: string,
    stageId: string,
    by: string | null,
  ): Promise<StageRunWithStatus> {
    return this.enqueue(() => this.moveToNewSlot(entryId, stageId, by));
  }

  /** A crew registered after activation starts after the last slot. */
  @OnEvent('entry.created')
  async slotForLateEntry({
    id,
    status,
  }: {
    id: string;
    status: EntryStatus;
  }): Promise<void> {
    // Registered as withdrawn: no slot. New slot gives it one if it rejoins.
    if (isOutOfEvent(status)) return;
    for (const stage of await this.stagesService.findAll()) {
      if (
        stage.status === StageStatus.ACTIVE &&
        stage.startMode === StartMode.SLOT_SCHEDULE
      ) {
        try {
          await this.newSlot(id, stage.id, null);
        } catch (err) {
          this.logger.error(
            `No slot on ${stage.id} for late entry ${id}`,
            err as Error,
          );
        }
      }
    }
  }

  private async moveToNewSlot(
    entryId: string,
    stageId: string,
    by: string | null,
  ): Promise<StageRunWithStatus> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    if (stage.status !== StageStatus.ACTIVE) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.STAGE_NOT_ACTIVE,
          `Stage ${stageId} is ${stage.status}; slots move only on an active stage`,
          { stage: stageId },
        ),
      );
    }
    assertTimetable(stage);
    const open = await this.stageRunsService.findActive(entryId, stageId);
    if (open?.startPassingAt) throw slotAlreadyLeft(entryId, stageId);
    if (
      (open && !open.plannedStartTime) ||
      (!open && (await this.stageRunsService.findDone(entryId, stageId)))
    ) {
      throw this.alreadyStarting(entryId, stageId);
    }
    const slot = new Date(
      (await this.lastSlotMs(stage)) + slotIntervalMs(stage),
    );
    let saved: StageRun;
    if (open) {
      saved = { ...open, startTime: slot, plannedStartTime: slot };
      await this.stageRuns.manager.transaction(async (manager) => {
        // Conditional: a start passing recorded since the read means the car
        // left, and its slot is its start time now; moving it would time the
        // car from a later slot.
        const { affected } = await manager.update(
          StageRun,
          { id: open.id, startPassingAt: IsNull(), finishTime: IsNull() },
          { startTime: slot, plannedStartTime: slot },
        );
        if (!affected) throw slotAlreadyLeft(entryId, stageId);
        await recordChange(manager, by, {
          action: ChangeAction.SLOT_MOVED,
          entryId,
          stageId,
          subjectId: open.id,
          before: runSnapshot(open),
          after: runSnapshot(saved),
        });
      });
    } else {
      saved = await this.stageRunsService.saveRecorded(
        this.stageRuns.create({
          entryId,
          stageId,
          attempt: await this.stageRunsService.nextAttempt(entryId, stageId),
          run: 1,
          startTime: slot,
          plannedStartTime: slot,
        }),
        by,
        ChangeAction.SLOT_MOVED,
        null,
      );
      await this.stageRunsService.clearDns(entryId, stageId);
    }
    const withStatus = await this.stageRunsService.withStatus(saved);
    this.emitter.emit('stage-run.updated', withStatus);
    this.stagesService.changed(stageId);
    return withStatus;
  }

  /**
   * The timetable's last slot: the latest slot run (voided too, the line
   * was taken then), or the end of the posted list, whose last cars may
   * have withdrawn and left a gap no new slot goes into.
   */
  private async lastSlotMs(stage: Stage): Promise<number> {
    const latest = await this.stageRuns.findOne({
      where: { stageId: stage.id, plannedStartTime: Not(IsNull()) },
      order: { plannedStartTime: 'DESC' },
    });
    return Math.max(
      latest?.plannedStartTime?.getTime() ?? 0,
      postedEndMs(stage),
    );
  }

  /**
   * Delay: every slot not yet reached moves back, never forward. Before
   * activation that is the whole timetable, i.e. the first start; while the
   * stage runs, the slot runs still ahead whose car hasn't left.
   */
  delaySlots(
    stageId: string,
    delayMs: number,
    by: string | null,
  ): Promise<void> {
    return this.enqueue(() => this.delay(stageId, delayMs, by));
  }

  private async delay(
    stageId: string,
    delayMs: number,
    by: string | null,
  ): Promise<void> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    if (stage.status === StageStatus.CLOSED) {
      throw new ConflictException(
        apiError(ApiErrorCode.STAGE_NOT_ACTIVE, `Stage ${stageId} is closed`, {
          stage: stageId,
        }),
      );
    }
    assertTimetable(stage);
    if (!stage.firstStartTime) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.NO_FIRST_START,
          `Stage ${stageId} has no first start to delay`,
          { stage: stageId },
        ),
      );
    }
    const now = Date.now();
    const running = stage.status === StageStatus.ACTIVE;
    const moved = running
      ? await this.stageRuns.find({
          where: {
            stageId,
            voided: false,
            dnf: false,
            finishTime: IsNull(),
            startPassingAt: IsNull(),
            plannedStartTime: MoreThan(new Date(now)),
          },
        })
      : [];
    const delayed: StageRun[] = [];
    await this.stageRuns.manager.transaction(async (manager) => {
      for (const run of moved) {
        const slot = new Date(run.plannedStartTime!.getTime() + delayMs);
        // Conditional: a car that left since the read keeps its slot.
        const { affected } = await manager.update(
          StageRun,
          {
            id: run.id,
            voided: false,
            dnf: false,
            startPassingAt: IsNull(),
            finishTime: IsNull(),
          },
          { startTime: slot, plannedStartTime: slot },
        );
        if (affected) {
          delayed.push({ ...run, startTime: slot, plannedStartTime: slot });
        }
      }
      await recordChange(manager, by, {
        action: ChangeAction.SLOTS_DELAYED,
        entryId: null,
        stageId,
        subjectId: stageId,
        after: { delayMs },
      });
    });
    // shortcut: once running, the first start moves as a whole while the
    // posted end is still ahead, so a withdrawn car's gap slot already passed
    // shows moved on the start list too. Only that display is off, and only
    // for a car that isn't starting.
    if (!running || postedEndMs(stage) > now) {
      await this.stagesService.setFirstStartTime(
        stageId,
        new Date(stage.firstStartTime.getTime() + delayMs),
      );
    }
    for (const run of delayed) {
      this.emitter.emit(
        'stage-run.updated',
        await this.stageRunsService.withStatus(run),
      );
    }
    this.stagesService.changed(stageId);
  }

  /**
   * What changed a timetable since its list was posted, read from the change
   * history: the cars New slot moved, and the Delays added up. A Delay before
   * that is in the posted times already.
   */
  async slotChangesSince(
    stageId: string,
    since: Date,
  ): Promise<{ movedEntryIds: Set<string>; delayMs: number }> {
    const changes = await this.stageRuns.manager.find(ChangeRecord, {
      where: {
        stageId,
        action: In([ChangeAction.SLOT_MOVED, ChangeAction.SLOTS_DELAYED]),
        at: MoreThanOrEqual(since),
      },
    });
    let delayMs = 0;
    const movedEntryIds = new Set<string>();
    for (const change of changes) {
      if (change.action === ChangeAction.SLOTS_DELAYED) {
        delayMs += (change.after as DelaySnapshot).delayMs;
      } else if (change.entryId) {
        movedEntryIds.add(change.entryId);
      }
    }
    return { movedEntryIds, delayMs };
  }

  private alreadyStarting(entryId: string, stageId: string) {
    return new ConflictException(
      apiError(
        ApiErrorCode.ENTRY_ALREADY_STARTING,
        `Entry ${entryId} is already queued, on stage or finished on ${stageId}`,
      ),
    );
  }

  /**
   * Deletes a slot until its car's first start passing; from then on the
   * slot is its start time. Recorded: it was a countdown people saw.
   */
  async cancelCountdown(id: string, by: string | null): Promise<void> {
    const run = await this.stageRunsService.findOneOrFail(id);
    // Conditional: a car that left since the read keeps its run.
    if (
      !run.plannedStartTime ||
      !(await this.stageRunsService.deleteRecorded(
        run,
        by,
        ChangeAction.COUNTDOWN_CANCELLED,
        { startPassingAt: IsNull(), finishTime: IsNull(), voided: false },
      ))
    ) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.COUNTDOWN_NOT_CANCELLABLE,
          `StageRun ${id} has no countdown left to cancel`,
        ),
      );
    }
  }

  /** The marshal ruled a jump start needs no penalty; the mark stays. */
  async dismissJumpStart(
    id: string,
    by: string | null,
  ): Promise<StageRunWithStatus> {
    const run = await this.stageRunsService.findOneOrFail(id);
    const toleranceMs = await this.settings.getNumber(
      JUMP_START_TOLERANCE_MS_KEY,
      DEFAULT_JUMP_START_TOLERANCE_MS,
    );
    if (
      !run.plannedStartTime ||
      !run.startPassingAt ||
      run.startPassingAt.getTime() >=
        run.plannedStartTime.getTime() - toleranceMs
    ) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.NO_JUMP_START,
          `StageRun ${id} has no jump start`,
        ),
      );
    }
    const before = runSnapshot(run);
    run.jumpStartDismissed = true;
    const withStatus = await this.stageRunsService.withStatus(
      await this.stageRunsService.saveRecorded(
        run,
        by,
        ChangeAction.JUMP_START_DISMISSED,
        before,
      ),
    );
    this.emitter.emit('stage-run.updated', withStatus);
    return withStatus;
  }

  /**
   * The non-voided slot run a start passing at `at` belongs to, within slot
   * −10 s to slot + `afterMs`: the car's nearest, or for a light barrier
   * (`entryId` absent) any car's (`docs/event-model.md` "Start slots").
   */
  async findSlotNear(
    stageId: string,
    at: Date,
    afterMs: number,
    entryId?: string,
  ): Promise<StageRun | null> {
    const near = (
      await this.stageRuns.find({
        where: {
          stageId,
          voided: false,
          dnf: false,
          plannedStartTime: Not(IsNull()),
          ...(entryId ? { entryId } : {}),
        },
      })
    ).filter((run) => isNearSlot(run.plannedStartTime!, at, afterMs));
    const slotMs = (run: StageRun) => run.plannedStartTime!.getTime();
    if (!entryId) {
      // A car that stalls leaves closer to the next slot than to its own, so
      // a begun slot still waiting for its passing comes first. The latest
      // one: a no-show must not take the next car's passing, and so on down
      // the queue. Never a jump start, being after its slot.
      const toleranceMs = await this.settings.getNumber(
        JUMP_START_TOLERANCE_MS_KEY,
        DEFAULT_JUMP_START_TOLERANCE_MS,
      );
      const begun = near
        .filter(
          (run) =>
            !run.startPassingAt && slotMs(run) - toleranceMs <= at.getTime(),
        )
        .sort((a, b) => slotMs(b) - slotMs(a))[0];
      if (begun) return begun;
    }
    const distance = (run: StageRun) => Math.abs(at.getTime() - slotMs(run));
    return near.sort((a, b) => distance(a) - distance(b))[0] ?? null;
  }

  /**
   * A start passing on a slot stage sets no time, only the evidence for the
   * jump-start mark. The earliest counts, so a repeat or the car breaking
   * the beam again changes nothing. Null when it is near none of the car's
   * slots, or changed nothing.
   */
  async recordStartPassing(
    entryId: string,
    stageId: string,
    at: Date,
    afterMs = SLOT_PASSING_AFTER_MS,
  ): Promise<StageRunWithStatus | null> {
    const run = await this.findSlotNear(stageId, at, afterMs, entryId);
    if (!run) {
      this.logger.warn(
        `Start passing ${at.toISOString()} for entry ${entryId} on ${stageId} is near none of its slots, ignoring it`,
      );
      return null;
    }
    // Conditional, so two passings processed at once keep the earlier one.
    const { affected } = await this.stageRuns.update(
      { id: run.id, startPassingAt: Or(IsNull(), MoreThan(at)) },
      { startPassingAt: at },
    );
    if (!affected) {
      return null;
    }
    return this.stageRunsService.withStatus({ ...run, startPassingAt: at });
  }

  /**
   * A combined start/finish gate on a slot stage: before slot +
   * `minDurationMs` a passing is the start passing, the first after it the
   * finish. A run without a slot (typed in by hand) goes the gate way.
   */
  async slotStartOrFinish(
    entryId: string,
    stageId: string,
    at: Date,
    minDurationMs: number,
  ): Promise<StageRunWithStatus | null> {
    const open = await this.stageRunsService.findActive(entryId, stageId);
    if (open && !open.plannedStartTime) {
      return this.stageRunsService.startOrFinishRun(
        entryId,
        stageId,
        at,
        minDurationMs,
      );
    }
    if (
      open?.plannedStartTime &&
      at.getTime() >= open.plannedStartTime.getTime() + minDurationMs
    ) {
      return this.stageRunsService.finishRun(entryId, stageId, at);
    }
    return this.recordStartPassing(
      entryId,
      stageId,
      at,
      Math.min(SLOT_PASSING_AFTER_MS, minDurationMs),
    );
  }
}
