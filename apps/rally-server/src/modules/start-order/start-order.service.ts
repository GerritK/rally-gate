import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  ApiErrorCode,
  isOutOfEvent,
  START_ORDER_DIRECTION_KEY,
  START_ORDER_GROUPING_KEY,
  START_ORDER_KEY_KEY,
  StageScoring,
  StageStatus,
  StartOrder,
  StartOrderDirection,
  StartOrderGrouping,
  StartOrderKey,
  StartMode,
} from '@rally-gate/shared';
import { apiError } from '../../common/api-error';
import { ClassificationService } from '../classification/classification.service';
import { SettingsService } from '../settings/settings.service';
import { Stage } from '../stages/stage.entity';
import {
  assertHasFirstStart,
  countsInOverall,
  StagesService,
} from '../stages/stages.service';
import { StageRunsService } from '../stage-runs/stage-runs.service';
import {
  slotIntervalMs,
  StartSlotsService,
} from '../stage-runs/start-slots.service';
import { Entry } from '../entries/entry.entity';
import {
  compareClassNames,
  crewOf,
  EntriesService,
} from '../entries/entries.service';

interface Group {
  classId: string | null;
  name: string | null;
  entries: Entry[];
}

/** See "Start order" in `docs/event-model.md`. */
@Injectable()
export class StartOrderService {
  private readonly logger = new Logger(StartOrderService.name);

  constructor(
    private readonly stagesService: StagesService,
    private readonly entriesService: EntriesService,
    private readonly classificationService: ClassificationService,
    private readonly settingsService: SettingsService,
    private readonly stageRunsService: StageRunsService,
    private readonly startSlotsService: StartSlotsService,
  ) {}

  async getStartOrder(stageId: string): Promise<StartOrder> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    const entries = await this.entriesService.findAll();
    // A frozen list is the one posted and keeps every car it was posted
    // with, so positions don't shift; Live timing shows one that has since
    // withdrawn as out. Anything still computed leaves such a car out.
    const eligible = entries.filter((v) => !isOutOfEvent(v.status));
    const ids = stage.startOrder ?? (await this.compute(stage, eligible));
    const ordered = withLateEntries(ids, entries);
    const slots = await this.slotTimes(stage, ordered);
    const changed =
      slots && stage.startOrderFrozenAt
        ? await this.startSlotsService.slotChangesSince(
            stageId,
            stage.startOrderFrozenAt,
          )
        : null;
    return {
      stageId,
      frozen: stage.startOrder !== null,
      frozenAt: stage.startOrderFrozenAt?.toISOString() ?? null,
      // ponytail: a frozen list reports today's grouping, not the one it was
      // frozen with. Only the presentation is off if the setting changed
      // since; store it alongside the snapshot if that ever matters.
      grouped: (await this.grouping()) === StartOrderGrouping.MAIN_CLASS,
      starters: ordered.map((entry, index) => ({
        position: index + 1,
        entryId: entry.id,
        startNumber: entry.startNumber,
        ...crewOf(entry),
        mainClassName: mainClassOf(entry)?.name ?? null,
        slotTime: slots?.get(entry.id)?.toISOString() ?? null,
        slotMoved: !!changed?.movedEntryIds.has(entry.id),
      })),
      delayMs: changed?.delayMs ?? 0,
    };
  }

  /**
   * A timetable's slots, frozen lists only: a car's slot run once the stage
   * runs (New slot and Delay move those), else first start + interval ×
   * (position − 1). A withdrawn car keeps its slot, so nobody moves up.
   */
  private async slotTimes(
    stage: Stage,
    ordered: Entry[],
  ): Promise<Map<string, Date> | null> {
    if (
      stage.startMode !== StartMode.SLOT_SCHEDULE ||
      !stage.startOrder ||
      !stage.firstStartTime
    ) {
      return null;
    }
    const first = stage.firstStartTime.getTime();
    const slots = new Map(
      ordered.map((entry, index) => [
        entry.id,
        new Date(first + slotIntervalMs(stage) * index),
      ]),
    );
    if (stage.status !== StageStatus.NOT_STARTED) {
      const runs = await this.stageRunsService.findByStage(stage.id);
      for (const run of runs) {
        if (!run.voided && run.plannedStartTime) {
          slots.set(run.entryId, run.plannedStartTime);
        }
      }
    }
    return slots;
  }

  /**
   * Publishing the list: from here on it is the one posted, whatever later
   * corrections do to the times. Already frozen is a no-op, not a conflict.
   */
  async freeze(stageId: string): Promise<StartOrder> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    if (!stage.startOrder) {
      assertHasFirstStart(stage);
      await this.snapshot(stage);
    }
    return this.getStartOrder(stageId);
  }

  /**
   * Only before activation: once a stage runs, its list is what starts are
   * measured against, so a wrongly posted list has to be fixed before then.
   */
  async unfreeze(stageId: string): Promise<StartOrder> {
    const stage = await this.stagesService.findOneOrFail(stageId);
    if (stage.status !== StageStatus.NOT_STARTED) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.START_ORDER_FROZEN,
          `Stage ${stageId} is ${stage.status}; its start order stays frozen`,
          { stage: stageId },
        ),
      );
    }
    await this.stagesService.setStartOrder(stageId, null);
    return this.getStartOrder(stageId);
  }

  /**
   * A list frozen by hand beforehand is kept as published. A timetable
   * stage's slots become slot runs here, from the list as frozen; a car
   * already out of the event gets none and leaves its gap.
   */
  @OnEvent('stage.activated')
  async freezeOnActivation(stage: Stage): Promise<void> {
    try {
      if (!stage.startOrder) {
        await this.snapshot(stage);
      }
      if (stage.startMode !== StartMode.SLOT_SCHEDULE) {
        return;
      }
      const frozen = await this.stagesService.findOneOrFail(stage.id);
      const entries = await this.entriesService.findAll();
      const ordered = withLateEntries(frozen.startOrder ?? [], entries);
      const slots =
        (await this.slotTimes(frozen, ordered)) ?? new Map<string, Date>();
      await this.startSlotsService.createTimetableRuns(
        stage.id,
        ordered
          .filter((entry) => !isOutOfEvent(entry.status))
          .map((entry) => ({ entryId: entry.id, slot: slots.get(entry.id)! })),
      );
    } catch (err) {
      // The emitter swallows handler errors. The list then stays computed
      // live, which the response shows as `frozen: false`; a timetable's
      // missing slots show as an empty start card.
      this.logger.error(`Freezing the start order of ${stage.id} failed`, err);
    }
  }

  private async snapshot(stage: Stage): Promise<void> {
    const entries = (await this.entriesService.findAll()).filter(
      (v) => !isOutOfEvent(v.status),
    );
    await this.stagesService.setStartOrder(
      stage.id,
      await this.compute(stage, entries),
    );
  }

  private async compute(stage: Stage, entries: Entry[]): Promise<string[]> {
    const grouping = await this.grouping();
    const key = await this.setting(
      START_ORDER_KEY_KEY,
      StartOrderKey,
      StartOrderKey.START_NUMBER,
    );
    const direction = await this.setting(
      START_ORDER_DIRECTION_KEY,
      StartOrderDirection,
      StartOrderDirection.FASTEST_FIRST,
    );
    const sign = direction === StartOrderDirection.FASTEST_FIRST ? 1 : -1;

    const groups =
      grouping === StartOrderGrouping.NONE
        ? [{ classId: null, name: null, entries }]
        : groupByMainClass(entries);

    const ids: string[] = [];
    for (const group of groups) {
      const times = await this.timesFor(key, stage, group.classId);
      const sorted = [...group.entries].sort((a, b) => {
        const ta = times.get(a.id);
        const tb = times.get(b.id);
        if (ta !== undefined && tb !== undefined && ta !== tb) {
          return (ta - tb) * sign;
        }
        // No time goes last whatever the direction; ties by start number.
        if ((ta === undefined) !== (tb === undefined)) {
          return ta === undefined ? 1 : -1;
        }
        return a.startNumber - b.startNumber;
      });
      ids.push(...sorted.map((entry) => entry.id));
    }
    return ids;
  }

  /**
   * Overall time comes from the group's own class ranking: notionals depend
   * on the ranking, and the list has to agree with the class results. Until
   * a counted stage has closed there is no overall, so the latest closed
   * qualifying stage before this one orders it instead.
   */
  private async timesFor(
    key: StartOrderKey,
    stage: Stage,
    classId: string | null,
  ): Promise<Map<string, number>> {
    const stages = await this.stagesService.findAll();
    const before = stages.filter(
      (s) =>
        s.status === StageStatus.CLOSED && s.stageNumber < stage.stageNumber,
    );
    let placings: { entryId: string; durationMs: number }[] = [];
    if (key === StartOrderKey.OVERALL_TIME) {
      const qualifying = before
        .filter((s) => s.scoring === StageScoring.QUALIFYING)
        .at(-1);
      placings =
        qualifying && !stages.some(countsInOverall)
          ? await this.classificationService.getStageClassification(
              qualifying.id,
            )
          : await this.classificationService.getOverallClassification(
              classId ? [classId] : [],
            );
    } else if (key === StartOrderKey.LAST_STAGE_TIME) {
      const previous = before
        .filter((s) => s.scoring === StageScoring.OVERALL)
        .at(-1);
      if (previous) {
        placings = await this.classificationService.getStageClassification(
          previous.id,
        );
      }
    }
    return new Map(placings.map((e) => [e.entryId, e.durationMs]));
  }

  private grouping(): Promise<StartOrderGrouping> {
    return this.setting(
      START_ORDER_GROUPING_KEY,
      StartOrderGrouping,
      StartOrderGrouping.MAIN_CLASS,
    );
  }

  /** An unset or unknown value falls back to the default. */
  private async setting<T extends string>(
    key: string,
    values: Record<string, T>,
    defaultValue: T,
  ): Promise<T> {
    const value = await this.settingsService.get(key);
    return Object.values(values).find((v) => v === value) ?? defaultValue;
  }
}

/** The list's entries, then any eligible crew registered after it was frozen. */
function withLateEntries(ids: string[], entries: Entry[]): Entry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const listed = new Set(ids);
  return [
    ...ids.flatMap((id) => byId.get(id) ?? []),
    // `findAll` is already by start number.
    ...entries.filter(
      (entry) => !listed.has(entry.id) && !isOutOfEvent(entry.status),
    ),
  ];
}

/** The server allows several main classes per entry; the first by name counts. */
function mainClassOf(entry: Entry) {
  return entry.classes
    .filter((c) => c.main)
    .sort((a, b) => compareClassNames(a.name, b.name))[0];
}

/** Main classes alphabetically, entries without one last. */
function groupByMainClass(entries: Entry[]): Group[] {
  const groups = new Map<string | null, Group>();
  for (const entry of entries) {
    const mainClass = mainClassOf(entry);
    const classId = mainClass?.id ?? null;
    const group = groups.get(classId) ?? {
      classId,
      name: mainClass?.name ?? null,
      entries: [],
    };
    group.entries.push(entry);
    groups.set(classId, group);
  }
  return [...groups.values()].sort((a, b) =>
    a.name === null
      ? 1
      : b.name === null
        ? -1
        : compareClassNames(a.name, b.name),
  );
}
