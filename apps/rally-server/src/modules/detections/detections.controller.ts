import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { AssignEntryDto, RecentDetectionsQueryDto } from './dto';
import { DetectionsService } from './detections.service';
import { RallyStatus } from '@rally-gate/shared';
import { CurrentPrincipal, Requires } from '../auth/auth.guard';
import { assertMay, deviceOf, type Principal } from '../auth/auth.service';
import { LockedWhen } from '../rally-info/rally-lock';

@Controller('detections')
export class DetectionsController {
  constructor(private readonly detectionsService: DetectionsService) {}

  @Get()
  findRecent(@Query() query: RecentDetectionsQueryDto) {
    return this.detectionsService.findRecent(query.gateId);
  }

  /**
   * Detections stored but never turned into timing, because rule application
   * failed. A non-empty list means passings are missing from the results —
   * the dashboard surfaces the count so it isn't only visible in the logs.
   */
  @Get('pending')
  findPending() {
    return this.detectionsService.findPending();
  }

  /** Retry now rather than waiting for the periodic sweep. */
  @Requires('retryPending')
  @Post('pending/retry')
  async retryPending() {
    return { recovered: await this.detectionsService.reprocessPending() };
  }

  /** Passings a gate saw but couldn't identify, e.g. a light barrier. */
  @Get('awaiting-entry')
  findAwaitingEntry() {
    return this.detectionsService.findAwaitingEntry();
  }

  /** Entry ids waiting at the start of the stage, from its pre-start gates. */
  @Get('at-start')
  findAtStart(@Query('stageId') stageId: string) {
    return this.detectionsService.entriesAtStart(stageId);
  }

  @LockedWhen(RallyStatus.CLOSED)
  @Requires('assignPassing')
  @Post(':eventId/assign')
  async assign(
    @Param('eventId') eventId: string,
    @Body() body: AssignEntryDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(
      principal,
      'assignPassing',
      await this.detectionsService.stageIdOfAwaiting(eventId),
    );
    return this.detectionsService.assignEntry(
      eventId,
      body.entryId,
      deviceOf(principal),
    );
  }

  @Requires('assignPassing')
  @Post(':eventId/dismiss')
  async dismiss(
    @Param('eventId') eventId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(
      principal,
      'assignPassing',
      await this.detectionsService.stageIdOfAwaiting(eventId),
    );
    return this.detectionsService.dismissAwaiting(eventId, deviceOf(principal));
  }
}
