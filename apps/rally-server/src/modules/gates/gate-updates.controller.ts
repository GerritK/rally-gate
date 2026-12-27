import { Controller, Get, Param, Post, StreamableFile } from '@nestjs/common';
import type { GateUpdates } from '@rally-gate/shared';
import { Private } from '../auth/auth.guard';
import { GateUpdatesService } from './gate-updates.service';

@Controller('gate-updates')
export class GateUpdatesController {
  constructor(private readonly updates: GateUpdatesService) {}

  @Get()
  state(): GateUpdates {
    return this.updates.state();
  }

  /** 409 while a stage is active. While one runs already, its state. */
  @Post()
  start(): Promise<GateUpdates> {
    return this.updates.start();
  }

  /** A link, so the browser downloads it. */
  @Get(':gateId/file')
  @Private()
  async file(@Param('gateId') gateId: string): Promise<StreamableFile> {
    const { name, data } = await this.updates.file(gateId);
    return new StreamableFile(data, {
      disposition: `attachment; filename="${name}"`,
    });
  }
}
