import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StagesModule } from '../stages/stages.module';
import { EntriesModule } from '../entries/entries.module';
import { SettingsModule } from '../settings/settings.module';
import { DidNotStart } from './did-not-start.entity';
import { StageRun } from './stage-run.entity';
import {
  StageRunsController,
  TimetableController,
} from './stage-runs.controller';
import { RunCorrectionsService } from './run-corrections.service';
import { StageRunsService } from './stage-runs.service';
import { StartSlotsService } from './start-slots.service';
import { StageSplit } from './stage-split.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([StageRun, StageSplit, DidNotStart]),
    StagesModule,
    EntriesModule,
    SettingsModule,
  ],
  controllers: [StageRunsController, TimetableController],
  providers: [StageRunsService, StartSlotsService, RunCorrectionsService],
  exports: [StageRunsService, StartSlotsService],
})
export class StageRunsModule {}
