import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AppController } from '../../app.controller';
import { PasswordLogins } from '../auth/password-logins';
import { DiscoveryModule } from '../discovery/discovery.module';
import { EventFilesController } from '../event-files/event-files.controller';
import { EventFilesService } from '../event-files/event-files.service';
import { UpdatesModule } from '../updates/updates.module';
import { LobbyAuthController } from './lobby-auth.controller';
import { LobbyGuard } from './lobby.guard';

/**
 * What the server boots instead of `AppModule` while no event is open
 * (`startsInLobby`): the dashboard and `/event`, nothing that needs an event
 * database — no TypeORM, MQTT broker or SNTP. Picking an event boots
 * `AppModule` (main.ts). Updates are only here because no event is open, and
 * discovery is because a phone opens a server without a screen by its name.
 */
@Module({
  imports: [EventEmitterModule.forRoot(), DiscoveryModule, UpdatesModule],
  controllers: [AppController, LobbyAuthController, EventFilesController],
  providers: [
    EventFilesService,
    PasswordLogins,
    { provide: APP_GUARD, useClass: LobbyGuard },
  ],
})
export class LobbyModule {}
