import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GatesModule } from '../gates/gates.module';
import { StagesModule } from '../stages/stages.module';
import { EntriesModule } from '../entries/entries.module';
import { StageRunsModule } from '../stage-runs/stage-runs.module';
import { DetectionEventRecord } from './detection-event.entity';
import { DetectionsController } from './detections.controller';
import { DetectionsService } from './detections.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([DetectionEventRecord]),
    GatesModule,
    EntriesModule,
    StageRunsModule,
    StagesModule,
  ],
  controllers: [DetectionsController],
  providers: [DetectionsService],
})
export class DetectionsModule {}
