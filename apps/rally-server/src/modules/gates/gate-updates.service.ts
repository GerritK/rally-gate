import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ApiErrorCode,
  GATE_UPDATE_REFUSALS,
  GATE_UPDATE_TIMEOUT_MS,
  gateConfigUrl,
  GateUpdateError,
  GateUpdateOffer,
  gateUpdateOffer,
  GateUpdateRefusal,
  GateUpdates,
  GateUpdateState,
  gateUpdateVerdict,
  HEARTBEAT_ONLINE_THRESHOLD_MS,
} from '@rally-gate/shared';
import { apiError } from '../../common/api-error';
import { GateAssignmentsService } from './gate-assignments.service';
import { gateFilesDir, readGateManifest, readGateUpdate } from './gate-files';
import { GatePairingService } from './gate-pairing.service';
import { Gate } from './gate.entity';
import { GatesService } from './gates.service';

/**
 * Brings the gates to this server's version (docs/updates.md "Gates: how an
 * update gets there"): one at a time, the first failure stops the rest. In
 * memory: after a restart or an event switch the heartbeats tell which gates made it.
 */
@Injectable()
export class GateUpdatesService implements OnModuleDestroy {
  private readonly logger = new Logger(GateUpdatesService.name);
  private running = false;
  private gates: GateUpdateState[] = [];
  private readonly closing = new AbortController();

  constructor(
    private readonly gatesService: GatesService,
    private readonly gateAssignments: GateAssignmentsService,
    private readonly pairing: GatePairingService,
    private readonly emitter: EventEmitter2,
  ) {}

  /** The next event knows nothing of this run, and could activate a stage. */
  onModuleDestroy() {
    this.closing.abort();
  }

  state(): GateUpdates {
    return {
      offer: this.offer(),
      running: this.running,
      gates: this.gates,
    };
  }

  /** The gate being updated right now; the ones waiting for it are free. */
  updatingGateId(): string | null {
    return (
      this.gates.find(({ status }) =>
        ['sending', 'restarting'].includes(status),
      )?.gateId ?? null
    );
  }

  /** Every online gate that can take this server's version. */
  async start(now = Date.now()): Promise<GateUpdates> {
    if (this.running) return this.state();
    this.running = true;
    let gates: Gate[] = [];
    try {
      if (await this.gateAssignments.hasActiveStage()) {
        throw new ConflictException(
          apiError(
            ApiErrorCode.CLOSE_STAGE_BEFORE_UPDATE,
            'A stage is active — close it before updating the gates',
          ),
        );
      }
      const offer = this.offer();
      if (offer) {
        gates = (await this.gatesService.findAll()).filter(
          (gate) =>
            gate.address &&
            gate.lastHeartbeatAt &&
            now - gate.lastHeartbeatAt.getTime() <
              HEARTBEAT_ONLINE_THRESHOLD_MS &&
            gateUpdateVerdict(gate, offer) === 'update',
        );
        void this.run(gates, offer);
      }
    } finally {
      if (gates.length === 0) this.running = false;
    }
    return this.state();
  }

  /** The same body as a file, for "Update from file" on the gate's own page. */
  async file(gateId: string): Promise<{ name: string; data: Buffer }> {
    const board = (await this.gatesService.findOne(gateId))?.board;
    const offer = this.offer();
    const data = board && readGateUpdate(gateFilesDir(), board);
    if (!offer || !data) {
      throw new NotFoundException(
        apiError(
          ApiErrorCode.NO_UPDATE_FILE,
          `This server has no update for gate ${gateId}`,
        ),
      );
    }
    return {
      name: `rally-gate-${offer.version.replace(/^v/, '')}-${board}-update.rgu`,
      data,
    };
  }

  private offer(): GateUpdateOffer | null {
    const manifest = readGateManifest(gateFilesDir());
    return manifest && gateUpdateOffer(manifest);
  }

  private async run(gates: Gate[], offer: GateUpdateOffer): Promise<void> {
    if (gates.length === 0) return;
    this.gates = gates.map(({ id }) => ({ gateId: id, status: 'waiting' }));
    this.changed();
    let failed = false;
    for (const gate of gates) {
      if (failed) {
        this.set(gate.id, 'skipped');
        continue;
      }
      this.set(gate.id, 'sending');
      const error = await this.update(gate, offer).catch(
        (err: unknown): GateUpdateError => {
          this.logger.error(`Update of gate ${gate.id}: ${String(err)}`);
          return 'unexpected';
        },
      );
      if (error) {
        failed = true;
        this.logger.warn(`Gate ${gate.id} not updated: ${error}`);
      }
      this.set(gate.id, error ? 'failed' : 'updated', error ?? undefined);
    }
    this.running = false;
    this.changed();
  }

  /** Null once the gate reports the new version. */
  private async update(
    gate: Gate,
    offer: GateUpdateOffer,
  ): Promise<GateUpdateError | null> {
    const deadline = AbortSignal.any([
      AbortSignal.timeout(GATE_UPDATE_TIMEOUT_MS),
      this.closing.signal,
    ]);
    const body = readGateUpdate(gateFilesDir(), gate.board!);
    if (!body) return 'invalid';
    // After this gate reads as updating, so an activation is either refused
    // for it or seen here.
    if (await this.gateAssignments.hasActiveStage()) return 'stageActive';

    let onHeartbeat: (heard: Gate) => void = () => undefined;
    const reported = new Promise<null>((resolve) => {
      onHeartbeat = (heard) => {
        if (heard.id === gate.id && heard.version === offer.version) {
          resolve(null);
        }
      };
    });
    const timedOut = new Promise<GateUpdateError>((resolve) =>
      deadline.addEventListener('abort', () => resolve('timeout')),
    );
    this.emitter.on('gate.heartbeat', onHeartbeat);
    try {
      const refused = await this.send(gate, body, deadline);
      if (refused) return refused;
      this.set(gate.id, 'restarting');
      return await Promise.race([reported, timedOut]);
    } finally {
      this.emitter.off('gate.heartbeat', onHeartbeat);
    }
  }

  private async send(
    gate: Gate,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<GateUpdateError | null> {
    const pass = this.pairing.configPass(gate.id);
    let res: Response;
    try {
      res = await fetch(
        `${gateConfigUrl(gate.address!)}api/update${pass ? `?t=${pass}` : ''}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array(body),
          signal,
        },
      );
    } catch {
      return signal.aborted ? 'timeout' : 'unreachable';
    }
    const answer = (await res.json().catch(() => null)) as {
      started?: boolean;
      error?: string;
    } | null;
    if (res.ok && answer?.started) return null;
    const { error } = answer ?? {};
    return error && error in GATE_UPDATE_REFUSALS
      ? (error as GateUpdateRefusal)
      : 'unexpected';
  }

  private set(
    gateId: string,
    status: GateUpdateState['status'],
    error?: GateUpdateError,
  ): void {
    this.gates = this.gates.map((g) =>
      g.gateId === gateId ? { gateId, status, error } : g,
    );
    this.changed();
  }

  private changed(): void {
    this.emitter.emit('gate.updates-changed', this.state());
  }
}
