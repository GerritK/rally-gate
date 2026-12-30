import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  NotFoundException,
  Query,
} from '@nestjs/common';
import { ApiErrorCode, isOutOfEvent, RallyStatus } from '@rally-gate/shared';
import { CurrentPrincipal, Requires, Public } from '../auth/auth.guard';
import { assertMay, deviceOf, type Principal } from '../auth/auth.service';
import { apiError } from '../../common/api-error';
import { EntriesService } from '../entries/entries.service';
import {
  CorrectStageRunDto,
  CreateStageRunDto,
  DnsDto,
  StartCountdownDto,
} from './dto';
import { DelaySlotsDto, NewSlotDto } from '../stages/dto';
import { RunCorrectionsService } from './run-corrections.service';
import { StageRunsService } from './stage-runs.service';
import { StartSlotsService } from './start-slots.service';
import { LockedWhen } from '../rally-info/rally-lock';

@Controller('stage-runs')
export class StageRunsController {
  constructor(
    private readonly stageRunsService: StageRunsService,
    private readonly startSlotsService: StartSlotsService,
    private readonly runCorrectionsService: RunCorrectionsService,
    private readonly entriesService: EntriesService,
  ) {}

  /** Every attempt, voided ones included; `?stageId=` narrows to one stage. */
  @Public()
  @Get()
  findAll(@Query('stageId') stageId?: string) {
    return this.stageRunsService.findAll(stageId);
  }

  /** All splits of every attempt on a stage, so a page needs one request. */
  @Public()
  @Get('splits')
  findSplitsForStage(@Query('stageId') stageId: string) {
    return this.stageRunsService.findSplitsForStage(stageId);
  }

  /** DNS rows, of one stage or all; the public start list shows them. */
  @Public()
  @Get('dns')
  findDns(@Query('stageId') stageId?: string) {
    return this.stageRunsService.findDns(stageId);
  }

  /** DNS on the stage: only without a counting run, never for a car out of
   *  the event or on a shakedown. Deletes an untouched slot run. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('correctRun')
  @Post('dns')
  async markDns(
    @Body() body: DnsDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'correctRun', body.stageId);
    await this.assertInEvent(body.entryId);
    await this.runCorrectionsService.markDns(
      body.entryId,
      body.stageId,
      deviceOf(principal),
    );
  }

  /** Until the stage closes. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('correctRun')
  @Post('dns/undo')
  async undoDns(
    @Body() body: DnsDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'correctRun', body.stageId);
    await this.runCorrectionsService.undoDns(
      body.entryId,
      body.stageId,
      deviceOf(principal),
    );
  }

  /** Start now, or a time entered by hand. 409 for a car out of the event:
   *  a gate's passing wouldn't time it either (`DetectionsService.applyRules`). */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('timeRun')
  @Post()
  async create(
    @Body() body: CreateStageRunDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'timeRun', body.stageId);
    await this.assertInEvent(body.entryId);
    return this.runCorrectionsService.createManual(body, deviceOf(principal));
  }

  private assertInEvent(entryId: string): Promise<void> {
    return assertInEvent(this.entriesService, entryId);
  }

  /** The Countdown button on a `SLOT_MANUAL` stage: queues the car's slot. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('timeRun')
  @Post('countdown')
  async startCountdown(
    @Body() body: StartCountdownDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'timeRun', body.stageId);
    await this.assertInEvent(body.entryId);
    return this.startSlotsService.startCountdown(
      body.entryId,
      body.stageId,
      deviceOf(principal),
    );
  }

  /** Until the car's first start passing; 409 after. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('timeRun')
  @Post(':id/cancel-countdown')
  async cancelCountdown(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'timeRun', await this.stageRunsService.stageIdOf(id));
    return this.startSlotsService.cancelCountdown(id, deviceOf(principal));
  }

  /** No penalty for this jump start; the mark stays. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('penalties')
  @Post(':id/dismiss-jump-start')
  dismissJumpStart(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.startSlotsService.dismissJumpStart(id, deviceOf(principal));
  }

  @LockedWhen(RallyStatus.CLOSED)
  @Requires('correctRun')
  @Patch(':id')
  async correct(
    @Param('id') id: string,
    @Body() body: CorrectStageRunDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(
      principal,
      'correctRun',
      await this.stageRunsService.stageIdOf(id),
    );
    return this.runCorrectionsService.correctRun(id, body, deviceOf(principal));
  }

  /** Hand-timed finish, server-stamped. 409 if finished, voided or closed. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('timeRun')
  @Post(':id/finish')
  async finishNow(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'timeRun', await this.stageRunsService.stageIdOf(id));
    return this.runCorrectionsService.finishNow(id, deviceOf(principal));
  }

  /**
   * Strikes out an attempt (red flag). Keeps the row as evidence, drops it
   * from results, and frees the entry so the start gate can open a re-run
   * on its next pass — see "StageRun" in `docs/event-model.md`.
   */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('voidRun')
  @Post(':id/void')
  void(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.runCorrectionsService.voidRun(id, deviceOf(principal));
  }

  /**
   * Reverses a void. 409s with `{ blockingAttempt }` if another attempt
   * already counts for that stage — an entry has at most one non-voided
   * attempt, so that one has to be voided first.
   */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('voidRun')
  @Post(':id/unvoid')
  unvoid(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.runCorrectionsService.unvoidRun(id, deviceOf(principal));
  }

  /** DNF on the stage, at once; 409 on a finished, voided or closed run. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('correctRun')
  @Post(':id/dnf')
  async markDnf(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(
      principal,
      'correctRun',
      await this.stageRunsService.stageIdOf(id),
    );
    return this.runCorrectionsService.markDnf(id, deviceOf(principal));
  }

  /** Undoes a DNF until the stage closes. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('correctRun')
  @Post(':id/dnf/undo')
  async undoDnf(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(
      principal,
      'correctRun',
      await this.stageRunsService.stageIdOf(id),
    );
    return this.runCorrectionsService.undoDnf(id, deviceOf(principal));
  }

  @LockedWhen(RallyStatus.CLOSED)
  @Requires('voidRun')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.runCorrectionsService.remove(id, deviceOf(principal));
  }
}

async function assertInEvent(
  entriesService: EntriesService,
  entryId: string,
): Promise<void> {
  const entry = await entriesService.findOne(entryId);
  if (!entry) {
    throw new NotFoundException(
      apiError(ApiErrorCode.ENTRY_NOT_FOUND, `Entry ${entryId} not found`),
    );
  }
  if (isOutOfEvent(entry.status)) {
    throw new ConflictException(
      apiError(
        ApiErrorCode.ENTRY_OUT_OF_EVENT,
        `#${entry.startNumber} is ${entry.status.toLowerCase()} and can't start`,
        { startNumber: entry.startNumber },
      ),
    );
  }
}

/** Timetable stages (`SLOT_SCHEDULE`): Delay and New slot. */
@Controller('stages/:id/timetable')
export class TimetableController {
  constructor(
    private readonly startSlotsService: StartSlotsService,
    private readonly entriesService: EntriesService,
  ) {}

  /** Every slot not yet reached moves back; before activation, all of them. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('timeRun')
  @Post('delay')
  async delay(
    @Param('id') stageId: string,
    @Body() body: DelaySlotsDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'timeRun', stageId);
    await this.startSlotsService.delaySlots(
      stageId,
      body.delayMs,
      deviceOf(principal),
    );
  }

  /** After the last slot; 409 once the car has left on its slot. */
  @LockedWhen(RallyStatus.CLOSED)
  @Requires('timeRun')
  @Post('new-slot')
  async newSlot(
    @Param('id') stageId: string,
    @Body() body: NewSlotDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    assertMay(principal, 'timeRun', stageId);
    await assertInEvent(this.entriesService, body.entryId);
    return this.startSlotsService.newSlot(
      body.entryId,
      stageId,
      deviceOf(principal),
    );
  }
}
