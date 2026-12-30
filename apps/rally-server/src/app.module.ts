import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { buildDatabaseConfig } from './config/database.config';
import { AuthModule } from './modules/auth/auth.module';
import { ChangesModule } from './modules/changes/changes.module';
import { BrokerModule } from './modules/broker/broker.module';
import { ClassificationModule } from './modules/classification/classification.module';
import { DiscoveryModule } from './modules/discovery/discovery.module';
import { EventFilesModule } from './modules/event-files/event-files.module';
import { DetectionsModule } from './modules/detections/detections.module';
import { GatesModule } from './modules/gates/gates.module';
import { LiveModule } from './modules/live/live.module';
import { NtpModule } from './modules/ntp/ntp.module';
import { PenaltiesModule } from './modules/penalties/penalties.module';
import { RallyInfoModule } from './modules/rally-info/rally-info.module';
import { SettingsModule } from './modules/settings/settings.module';
import { StageRunsModule } from './modules/stage-runs/stage-runs.module';
import { StagesModule } from './modules/stages/stages.module';
import { StartOrderModule } from './modules/start-order/start-order.module';
import { EntriesModule } from './modules/entries/entries.module';

@Module({
  imports: [
    EventEmitterModule.forRoot({ maxListeners: 100 }),
    // Async, so the config is read when this module boots, not when main.ts
    // imports it to choose between it and the lobby.
    TypeOrmModule.forRootAsync({ useFactory: buildDatabaseConfig }),
    // First, so its guard answers 401 before RallyLockGuard answers 409.
    AuthModule,
    BrokerModule,
    NtpModule,
    DiscoveryModule,
    GatesModule,
    EntriesModule,
    PenaltiesModule,
    RallyInfoModule,
    SettingsModule,
    StagesModule,
    StageRunsModule,
    DetectionsModule,
    LiveModule,
    ClassificationModule,
    StartOrderModule,
    EventFilesModule,
    ChangesModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
