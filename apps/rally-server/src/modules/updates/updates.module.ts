import { Module } from '@nestjs/common';
import { UpdatesController } from './updates.controller';
import { UpdatesService } from './updates.service';

/** Needs no event database, only the launcher (`deploy/standalone/start.js`). */
@Module({
  controllers: [UpdatesController],
  providers: [UpdatesService],
})
export class UpdatesModule {}
