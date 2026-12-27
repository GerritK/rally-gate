import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Stage } from '../stages/stage.entity';
import { GateAssignment } from './gate-assignment.entity';
import { GateAssignmentsController } from './gate-assignments.controller';
import { GateAssignmentsService } from './gate-assignments.service';
import { GatePairingController } from './gate-pairing.controller';
import { GatePairingService } from './gate-pairing.service';
import { GateUpdatesController } from './gate-updates.controller';
import { GateUpdatesService } from './gate-updates.service';
import { Gate } from './gate.entity';
import { GatesController } from './gates.controller';
import { GatesService } from './gates.service';

@Module({
  imports: [TypeOrmModule.forFeature([Gate, GateAssignment, Stage])],
  controllers: [
    GatesController,
    GateAssignmentsController,
    GatePairingController,
    GateUpdatesController,
  ],
  providers: [
    GatesService,
    GateAssignmentsService,
    GatePairingService,
    GateUpdatesService,
  ],
  exports: [
    GatesService,
    GateAssignmentsService,
    GatePairingService,
    GateUpdatesService,
  ],
})
export class GatesModule {}
