import {
  RallyStatus,
  StageScoring,
  StageStatus,
  StartMode,
} from '@rally-gate/shared';
import { FindOperator } from 'typeorm';
import { RallyInfoService } from '../rally-info/rally-info.service';
import { StagesService } from './stages.service';

type StageRow = {
  id: string;
  status: StageStatus;
  stageNumber?: number;
  name?: string;
  scoring?: StageScoring;
  startMode?: StartMode;
  startOrder?: string[] | null;
  firstStartTime?: Date | null;
  slotIntervalMs?: number | null;
};

function makeService(
  initialStages: StageRow[],
  rally: RallyStatus = RallyStatus.RUNNING,
  updatingGateId: string | null = null,
) {
  const state: StageRow[] = initialStages.map((s) => ({ ...s }));
  const stages = {
    findOneBy: jest.fn(
      (
        where: Omit<Partial<StageRow>, 'id'> & {
          id?: string | FindOperator<string>;
        },
      ) => {
        const found = state.find((s) => {
          if ('id' in where && !(where.id instanceof FindOperator)) {
            return s.id === where.id;
          }
          if (
            where.stageNumber !== undefined &&
            s.stageNumber !== where.stageNumber
          ) {
            return false;
          }
          if (where.id instanceof FindOperator) {
            return s.id !== where.id.value;
          }
          return where.stageNumber !== undefined;
        });
        return Promise.resolve(found ? { ...found } : null);
      },
    ),
    save: jest.fn((s: StageRow) => {
      const idx = state.findIndex((row) => row.id === s.id);
      if (idx === -1) state.push({ ...s });
      else state[idx] = { ...s };
      return Promise.resolve({ ...s });
    }),
    delete: jest.fn((id: string) => {
      const idx = state.findIndex((row) => row.id === id);
      if (idx !== -1) state.splice(idx, 1);
      return Promise.resolve(undefined);
    }),
    // Closing's transaction: no runs or entries here, `close-stage.spec.ts`
    // has those against real sqlite.
    manager: {
      transaction: <T>(work: (manager: unknown) => Promise<T>) =>
        work({
          save: (_target: unknown, s: StageRow) => stages.save(s),
          find: () => Promise.resolve([]),
        }),
    },
  };
  const gateAssignmentsService = {
    deactivateForStage: jest.fn().mockResolvedValue(undefined),
    findByStage: jest.fn().mockResolvedValue([{ gateId: 'G1' }]),
    activateForStage: jest.fn().mockResolvedValue({ deactivatedStageIds: [] }),
    removeForStage: jest.fn().mockResolvedValue(undefined),
  };
  const emitter = {
    emit: jest.fn(),
    emitAsync: jest.fn().mockResolvedValue([]),
  };
  return {
    service: new StagesService(
      stages as never,
      gateAssignmentsService as never,
      emitter as never,
      new RallyInfoService(
        { findOneBy: () => Promise.resolve({ status: rally }) } as never,
        {} as never,
      ),
      { updatingGateId: () => updatingGateId } as never,
    ),
    gateAssignmentsService,
    emitter,
    state,
  };
}

describe('StagesService.create', () => {
  it('rejects a duplicate id instead of overwriting the existing stage', async () => {
    const { service } = makeService([
      {
        id: 'SS1',
        status: StageStatus.ACTIVE,
        stageNumber: 1,
        name: 'Stage 1',
      },
    ]);

    await expect(
      service.create({
        id: 'SS1',
        name: 'Different name',
        stageNumber: 2,
        status: StageStatus.NOT_STARTED,
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it('rejects a stage number already used by another stage', async () => {
    const { service } = makeService([
      {
        id: 'SS1',
        status: StageStatus.NOT_STARTED,
        stageNumber: 1,
        name: 'Stage 1',
      },
    ]);

    await expect(
      service.create({
        id: 'SS2',
        name: 'Stage 2',
        stageNumber: 1,
        status: StageStatus.NOT_STARTED,
      }),
    ).rejects.toThrow(/stage number 1/i);
  });
});

describe('StagesService.update', () => {
  it('404s instead of silently creating a new stage', async () => {
    const { service } = makeService([]);

    await expect(
      service.update('SS1', {
        name: 'Stage 1',
        stageNumber: 1,
        status: StageStatus.NOT_STARTED,
      }),
    ).rejects.toThrow(/not found/i);
  });

  it('rejects a stage number clash with a different stage', async () => {
    const { service } = makeService([
      {
        id: 'SS1',
        status: StageStatus.NOT_STARTED,
        stageNumber: 1,
        name: 'Stage 1',
      },
      {
        id: 'SS2',
        status: StageStatus.NOT_STARTED,
        stageNumber: 2,
        name: 'Stage 2',
      },
    ]);

    await expect(
      service.update('SS2', {
        name: 'Stage 2',
        stageNumber: 1,
        status: StageStatus.NOT_STARTED,
      }),
    ).rejects.toThrow(/stage number 1/i);
  });

  it('allows saving a stage with its own unchanged stage number', async () => {
    const { service } = makeService([
      {
        id: 'SS1',
        status: StageStatus.NOT_STARTED,
        stageNumber: 1,
        name: 'Stage 1',
      },
    ]);

    const result = await service.update('SS1', {
      name: 'Renamed',
      stageNumber: 1,
      status: StageStatus.NOT_STARTED,
    });

    expect(result.name).toBe('Renamed');
  });

  it.each([StageStatus.ACTIVE, StageStatus.CLOSED])(
    'refuses to edit a %s stage',
    async (status) => {
      const { service, state } = makeService([
        { id: 'SS1', status, stageNumber: 1, name: 'Stage 1' },
      ]);

      await expect(
        service.update('SS1', {
          name: 'Renamed',
          stageNumber: 1,
          status,
        }),
      ).rejects.toThrow(/NOT_STARTED/i);
      expect(state[0].name).toBe('Stage 1');
    },
  );
});

describe('StagesService.remove', () => {
  it('deletes a NOT_STARTED stage and its gate assignments', async () => {
    const { service, gateAssignmentsService, state } = makeService([
      { id: 'SS1', status: StageStatus.NOT_STARTED },
    ]);

    await service.remove('SS1');

    expect(gateAssignmentsService.removeForStage).toHaveBeenCalledWith('SS1');
    expect(state).toHaveLength(0);
  });

  it('refuses to delete a stage that has already started', async () => {
    const { service, gateAssignmentsService, state } = makeService([
      { id: 'SS1', status: StageStatus.ACTIVE },
    ]);

    await expect(service.remove('SS1')).rejects.toThrow(/NOT_STARTED/i);
    expect(gateAssignmentsService.removeForStage).not.toHaveBeenCalled();
    expect(state).toHaveLength(1);
  });

  it('404s for a missing stage', async () => {
    const { service } = makeService([]);

    await expect(service.remove('GHOST')).rejects.toThrow(/not found/i);
  });
});

describe('StagesService.close', () => {
  it('deactivates the stage gates before marking it closed', async () => {
    const { service, gateAssignmentsService } = makeService([
      { id: 'SS1', status: StageStatus.NOT_STARTED },
    ]);

    const result = await service.close('SS1');

    expect(gateAssignmentsService.deactivateForStage).toHaveBeenCalledWith(
      'SS1',
    );
    expect(result.status).toBe(StageStatus.CLOSED);
  });

  it('announces the gates of a stage that ran, so their passings are discarded', async () => {
    const { service, emitter } = makeService([
      { id: 'SS1', status: StageStatus.ACTIVE },
    ]);

    await service.close('SS1');

    expect(emitter.emitAsync).toHaveBeenCalledWith('stage.closed', {
      stageId: 'SS1',
      gateIds: ['G1'],
    });
  });

  it('leaves passings alone for a stage that never ran', async () => {
    const { service, emitter } = makeService([
      { id: 'SS1', status: StageStatus.NOT_STARTED },
    ]);

    await service.close('SS1');

    expect(emitter.emitAsync).not.toHaveBeenCalledWith(
      'stage.closed',
      expect.anything(),
    );
  });
});

describe('StagesService.activate', () => {
  it('delegates to GateAssignmentsService for a non-closed stage', async () => {
    const { service, gateAssignmentsService } = makeService([
      { id: 'SS1', status: StageStatus.NOT_STARTED },
    ]);

    const result = await service.activate('SS1', false);

    expect(gateAssignmentsService.activateForStage).toHaveBeenCalledWith(
      'SS1',
      false,
    );
    expect(result.status).toBe(StageStatus.ACTIVE);
  });

  it('refuses to reactivate a closed stage', async () => {
    const { service, gateAssignmentsService } = makeService([
      { id: 'SS1', status: StageStatus.CLOSED },
    ]);

    await expect(service.activate('SS1', false)).rejects.toThrow(/closed/i);
    expect(gateAssignmentsService.activateForStage).not.toHaveBeenCalled();
  });

  it('refuses a counted stage before the rally starts, so it never starts unnoticed', async () => {
    const { service, gateAssignmentsService } = makeService(
      [
        {
          id: 'SS1',
          status: StageStatus.NOT_STARTED,
          scoring: StageScoring.OVERALL,
        },
      ],
      RallyStatus.SETUP,
    );

    await expect(service.activate('SS1', false)).rejects.toMatchObject({
      response: { code: 'startRallyFirst' },
    });
    expect(gateAssignmentsService.activateForStage).not.toHaveBeenCalled();
  });

  it('runs a shakedown before the rally starts', async () => {
    const { service } = makeService(
      [
        {
          id: 'SD',
          status: StageStatus.NOT_STARTED,
          scoring: StageScoring.NONE,
        },
      ],
      RallyStatus.SETUP,
    );

    await expect(service.activate('SD', false)).resolves.toMatchObject({
      status: StageStatus.ACTIVE,
    });
  });

  it('activates nothing once the rally is closed', async () => {
    const { service } = makeService(
      [
        {
          id: 'SD',
          status: StageStatus.NOT_STARTED,
          scoring: StageScoring.NONE,
        },
      ],
      RallyStatus.CLOSED,
    );

    await expect(service.activate('SD', false)).rejects.toMatchObject({
      response: { code: 'lockedWhileClosed' },
    });
  });

  it('closes a bumped stage when forced, not just deactivates it', async () => {
    const { service, gateAssignmentsService, state } = makeService([
      { id: 'SS1', status: StageStatus.NOT_STARTED },
      { id: 'SS2', status: StageStatus.ACTIVE },
    ]);
    gateAssignmentsService.activateForStage.mockResolvedValue({
      assignments: [],
      deactivatedStageIds: ['SS2'],
    });

    await service.activate('SS1', true);

    expect(gateAssignmentsService.deactivateForStage).toHaveBeenCalledWith(
      'SS2',
    );
    expect(state).toMatchObject([
      { id: 'SS1', status: StageStatus.ACTIVE },
      { id: 'SS2', status: StageStatus.CLOSED },
    ]);
  });
});

describe('timetable stages', () => {
  const first = new Date('2026-11-07T10:00:00.000Z');
  const base = {
    id: 'SS1',
    status: StageStatus.NOT_STARTED,
    stageNumber: 1,
    name: 'Stage 1',
    startMode: StartMode.SLOT_SCHEDULE,
    firstStartTime: first,
    slotIntervalMs: 60_000,
  };

  it('refuses a timetable on a shakedown, either way round', async () => {
    const { service } = makeService([base]);
    await expect(
      service.create({
        id: 'SD',
        name: 'Shakedown',
        stageNumber: 2,
        scoring: StageScoring.NONE,
        startMode: StartMode.SLOT_SCHEDULE,
      }),
    ).rejects.toMatchObject({ response: { code: 'slotsOnShakedown' } });
    await expect(
      service.update('SS1', {
        name: 'Stage 1',
        stageNumber: 1,
        scoring: StageScoring.NONE,
      }),
    ).rejects.toMatchObject({ response: { code: 'slotsOnShakedown' } });
  });

  it('locks first start and interval while the list is frozen', async () => {
    const { service } = makeService([{ ...base, startOrder: ['v1'] }]);
    const edit = { name: 'Renamed', stageNumber: 1 };
    await expect(
      service.update('SS1', {
        ...edit,
        firstStartTime: '2026-11-07T10:05:00.000Z',
      }),
    ).rejects.toMatchObject({ response: { code: 'timetableFrozen' } });
    await expect(
      service.update('SS1', { ...edit, slotIntervalMs: 30_000 }),
    ).rejects.toMatchObject({ response: { code: 'timetableFrozen' } });
    // The unchanged values, as the edit page sends them back, are fine.
    await expect(
      service.update('SS1', {
        ...edit,
        firstStartTime: first.toISOString(),
        slotIntervalMs: 60_000,
      }),
    ).resolves.toBeDefined();
  });

  it('refuses to activate a timetable without a first start', async () => {
    const { service, gateAssignmentsService } = makeService([
      { ...base, firstStartTime: null },
    ]);
    await expect(service.activate('SS1', false)).rejects.toMatchObject({
      response: { code: 'noFirstStart' },
    });
    expect(gateAssignmentsService.activateForStage).not.toHaveBeenCalled();
  });
});

describe('StagesService.activate while a gate updates', () => {
  const stage: StageRow = { id: 'SS1', status: StageStatus.NOT_STARTED };

  it('is refused for a stage that uses the gate', async () => {
    const { service, gateAssignmentsService, state } = makeService(
      [stage],
      RallyStatus.RUNNING,
      'G1',
    );
    await expect(service.activate('SS1', true)).rejects.toMatchObject({
      response: { code: 'gateUpdating', params: { gate: 'G1' } },
    });
    expect(gateAssignmentsService.activateForStage).not.toHaveBeenCalled();
    expect(state[0].status).toBe(StageStatus.NOT_STARTED);
  });

  it('is allowed for any other stage', async () => {
    const { service } = makeService([stage], RallyStatus.RUNNING, 'G2');
    await expect(service.activate('SS1', false)).resolves.toMatchObject({
      status: StageStatus.ACTIVE,
    });
  });
});
