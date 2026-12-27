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
import { EventsModule } from './modules/events/events.module';
import { GatesModule } from './modules/gates/gates.module';
import { LiveModule } from './modules/live/live.module';
import { NtpModule } from './modules/ntp/ntp.module';
import { PenaltiesModule } from './modules/penalties/penalties.module';
import { RallyInfoModule } from './modules/rally-info/rally-info.module';
import { SettingsModule } from './modules/settings/settings.module';
import { StageRunsModule } from './modules/stage-runs/stage-runs.module';
import { StagesModule } from './modules/stages/stages.module';
import { StartOrderModule } from './modules/start-order/start-order.module';
import { updatesInEvent } from './modules/event-files/event-files';
import { UpdatesModule } from './modules/updates/updates.module';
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
    EventsModule,
    LiveModule,
    ClassificationModule,
    StartOrderModule,
    EventFilesModule,
    ChangesModule,
    ...(updatesInEvent() ? [UpdatesModule] : []),
  ],
  controllers: [AppController],
})
export class AppModule {}
