import { join } from 'node:path';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import {
  eventsDir,
  resolveEventFile,
} from '../modules/event-files/event-files';

export function buildDatabaseConfig(): TypeOrmModuleOptions {
  const dir = eventsDir();
  // Never null here: an empty folder boots the lobby (`startsInLobby`).
  const file = dir && resolveEventFile(dir);
  return {
    type: 'better-sqlite3',
    database:
      dir && file
        ? join(dir, file)
        : (process.env.DB_PATH ?? 'rally-gate.sqlite'),
    autoLoadEntities: true,
    synchronize: true,
  };
}
