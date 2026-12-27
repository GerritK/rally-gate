import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Private } from '../auth/auth.guard';
import { UpdatesService } from './updates.service';

/** Organiser only, the reads too. */
@Private()
@Controller('update')
export class UpdatesController {
  constructor(private readonly updates: UpdatesService) {}

  @Get()
  state() {
    return this.updates.state();
  }

  /** Apart from the state: it waits for GitHub. */
  @Get('available')
  async available() {
    return { update: await this.updates.findUpdate() };
  }

  /** Both end in a restart; the client polls `GET /update`. */
  @Post()
  @HttpCode(202)
  start() {
    this.updates.start();
  }

  @Post('back')
  @HttpCode(202)
  back() {
    this.updates.back();
  }
}
