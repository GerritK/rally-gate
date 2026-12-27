import { Column, Entity, PrimaryGeneratedColumn, Unique } from 'typeorm';

@Entity()
@Unique(['stageRunId', 'gateId'])
export class StageSplit {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  stageRunId: string;

  @Column()
  gateId: string;

  @Column()
  splitIndex: number;

  /** The split time is this minus the run's start, never stored: a corrected
   *  start would leave it wrong. */
  @Column({ type: Date })
  timestamp: Date;
}
