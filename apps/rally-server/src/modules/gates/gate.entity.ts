import type { GateBoard } from '@rally-gate/shared';
import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity()
export class Gate {
  @PrimaryColumn()
  id: string;

  @Column({ default: '' })
  name: string;

  @Column({ type: Date, nullable: true })
  lastHeartbeatAt?: Date;

  @Column({ nullable: true })
  capabilities?: string;

  @Column({ nullable: true })
  version?: string;

  @Column({ type: 'varchar', nullable: true })
  board?: GateBoard;

  /** A Pi only: whether an update brings all it needs, or the installer has to run. */
  @Column({ type: 'int', nullable: true })
  systemLevel?: number;

  /**
   * Where this gate's MQTT connection comes from — observed, not reported,
   * since a gate with Wi-Fi, Ethernet and a hotspot can't tell which of its
   * addresses the rally network reaches. The dashboard links gate-config here.
   */
  @Column({ nullable: true })
  address?: string;

  /**
   * Latest measured difference between this gate's clock and the server's,
   * from the `sentAt` in its heartbeat: `arrivedAt - sentAt`. **Positive
   * means the gate's clock is behind the server's**, so adding it to a
   * gate timestamp brings that timestamp onto server time.
   *
   * A one-way measurement, so it's really `offset + transit latency` and
   * can't distinguish the two — which is why it is only *applied* past a
   * threshold (`GatesService.clockCorrectionMsFor`). Null until a heartbeat
   * carrying `sentAt` arrives.
   */
  @Column({ type: 'int', nullable: true })
  clockOffsetMs?: number | null;

  /**
   * The gate's NTP sync, as reported in its heartbeat: synchronised or not,
   * and the RMS of its recent (round-trip) offsets, ms. Null when the gate
   * can't report it — unknown, not unsynced.
   */
  @Column({ type: 'boolean', nullable: true })
  ntpSynced?: boolean | null;

  @Column({ type: 'float', nullable: true })
  ntpOffsetMs?: number | null;
}
