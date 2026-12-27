import {
  ChronyState,
  detectionTopicFor,
  heartbeatTopicFor,
  DetectionEvent,
  GateHeartbeat,
  VERSION,
} from '@rally-gate/shared';
import mqtt, { ErrorWithReasonCode, MqttClient } from 'mqtt';
import { ulid } from 'ulid';
import { GATE_KEY_PATH, OUTBOX_DIR } from '../paths';
import { readBoard, readSystemLevel } from './board';
import { config } from './config';
import { gatePassword, loadGateKey } from './gate-key';
import { log } from './log';
import { CLOCK_STEP_MS, Outbox, readClock, resolveDetection } from './outbox';

/** From a heartbeat to the detections behind it: the server must have stored
 *  the gate's clock offset before it times them. */
const AFTER_HEARTBEAT_MS = 1000;

/** The gate's MQTT link to rally-server: heartbeats and detections out. */
export class Uplink {
  private readonly client: MqttClient;
  private readonly board = readBoard();
  private readonly outbox = new Outbox(OUTBOX_DIR, config.gateId);
  /** Published and not acknowledged; mqtt.js resends these on a reconnect. */
  private readonly inFlight = new Set<string>();
  /** Held until the server has a heartbeat with the clock as it is now. */
  private held = true;
  private release?: NodeJS.Timeout;
  private synced = false;
  /** Wall minus monotonic clock at the last heartbeat: moves on a step. */
  private clockBaseMs = NaN;
  private heartbeatDue: () => void = () => undefined;

  /**
   * `clientId`/`clean` are load-bearing, not boilerplate. Detections are
   * published at QoS 1 (see `flush`), and mqtt.js only replays in-flight
   * QoS>0 messages across a reconnect when the session is persistent — with
   * the default `clean: true` it discards its outgoing store instead, and the
   * detection would wait in the outbox until the agent restarts.
   *
   * Using GATE_ID as the client id also makes a duplicated GATE_ID visible:
   * MQTT kicks the older connection when a second client claims the same id,
   * so the gates flap instead of quietly merging into one `Gate` row (see
   * "Gate discovery & heartbeat" in docs/architecture.md).
   *
   * `queueQoSZero: false` because mqtt.js otherwise buffers heartbeats while
   * offline and flushes them all on connect: each carries a stale `sentAt`, so
   * the server measures the outage as clock offset and corrects detections by it.
   */
  constructor() {
    const key = loadGateKey(GATE_KEY_PATH);
    let sendKey = false;
    this.client = mqtt.connect(`mqtt://${config.mqttHost}:${config.mqttPort}`, {
      clientId: config.gateId,
      clean: false,
      // Notices a dead Wi-Fi link within about 20 s, not mqtt.js's 90.
      keepalive: 15,
      queueQoSZero: false,
      username: config.gateId,
      password: gatePassword(key, config.gateId, false),
      // Without it mqtt.js gives up for good on a refused login, and a gate
      // waiting for approval must keep trying.
      reconnectOnConnackError: true,
    });
    // A token is valid for a minute and only once: a fresh one every attempt.
    this.client.on('reconnect', () => {
      this.client.options.password = gatePassword(key, config.gateId, sendKey);
    });
    this.client.on('connect', () => {
      sendKey = false;
      this.client.options.reconnectPeriod = 1000;
      this.heartbeatDue();
    });
    this.client.on('close', () => this.hold());
    this.client.on('error', (err) => {
      // 4: pairing is open and the server doesn't know this key yet.
      if (err instanceof ErrorWithReasonCode) {
        sendKey = err.code === 4;
        // Refused retries every 5 s, not every second: nothing changes faster
        // than the organiser clicks.
        this.client.options.reconnectPeriod = 5000;
        if (sendKey) {
          log.info("pairing is open on the server, sending this gate's key");
        } else {
          log.warn(
            `server refused this gate (${GATE_KEY_PATH}): waiting for the organiser to approve it under Hardware → Pair gates`,
          );
        }
        return;
      }
      // Message only: this repeats every reconnect, and the stack is always the same DNS/socket frames.
      // A failed dual-stack connect is an AggregateError with an empty message; its code is the useful part.
      const code = (err as NodeJS.ErrnoException).code;
      log.error(`mqtt error: ${err.message || code || err.name}`);
    });
  }

  /** A heartbeat is needed now: on every connect, and before a detection
   *  goes out on a clock that was set since the last one. */
  onHeartbeatDue(listener: () => void): void {
    this.heartbeatDue = listener;
  }

  /** Refused, e.g. since this gate's clock is too far off for its token. */
  onRefused(listener: () => void): void {
    this.client.on('error', (err) => {
      if (err instanceof ErrorWithReasonCode && err.code !== 4) listener();
    });
  }

  /** Every (re)connect, including the first. */
  onConnect(listener: () => void): void {
    this.client.on('connect', () => {
      log.info(`connected to broker at ${config.mqttHost}:${config.mqttPort}`);
      listener();
    });
  }

  /** Fires on every closed attempt too, so a listener must be idempotent. */
  onDisconnect(listener: () => void): void {
    this.client.on('close', listener);
  }

  publishHeartbeat(chrony?: ChronyState): void {
    // Unreadable counts as synced, as on the dashboard: no claim it isn't.
    this.synced = chrony?.ntpSynced !== false;
    if (!this.client.connected) return;
    // Deliberately QoS 0: a heartbeat is a liveness ping that repeats every
    // HEARTBEAT_INTERVAL_MS, so a missed one is self-healing and queueing it
    // for redelivery would only report staleness as freshness.
    const heartbeat: GateHeartbeat = {
      capabilities: config.adapter,
      version: VERSION,
      board: this.board,
      systemLevel: readSystemLevel(),
      ...chrony,
      // Stamped here rather than anywhere upstream: the server subtracts this
      // from arrival time to estimate this gate's clock offset, so it has to be
      // read as late as possible before the packet goes out.
      sentAt: new Date().toISOString(),
    };
    this.client.publish(
      heartbeatTopicFor(config.gateId),
      JSON.stringify(heartbeat),
    );
    const { wallMs, monoMs } = readClock();
    this.clockBaseMs = wallMs - monoMs;
    this.release ??= setTimeout(() => {
      this.release = undefined;
      this.held = false;
      this.flush();
    }, AFTER_HEARTBEAT_MS);
  }

  publishDetection(
    transponderId: string | undefined,
    timestamp: Date,
    metadata?: Record<string, unknown>,
  ): void {
    const event: DetectionEvent = {
      eventId: ulid(),
      gateId: config.gateId,
      transponderId,
      timestampGate: timestamp.toISOString(),
      source: config.adapter,
      metadata,
    };
    const now = readClock();
    this.outbox.add({
      event,
      monoMs: now.monoMs - (now.wallMs - timestamp.getTime()),
      bootId: now.bootId,
      synced: this.synced,
    });
    log.info(
      `detection ${transponderId ? `for transponder ${transponderId}` : 'without transponder'} at ${event.timestampGate}`,
    );
    this.flush();
  }

  private hold(): void {
    this.held = true;
    clearTimeout(this.release);
    this.release = undefined;
  }

  /**
   * QoS 1: a lost detection is a driver with no time, and at-least-once is
   * safe because the server pipeline is idempotent — DetectionEventRecord is
   * keyed on the gate-generated `eventId`, and startRun/finishRun/recordSplit
   * all ignore repeats (stage-runs.service.ts).
   */
  private flush(): void {
    if (this.held || !this.client.connected) return;
    const now = readClock();
    // The clock was set since the last heartbeat, maybe while its detections
    // were held: the server would correct them by the old offset.
    if (Math.abs(now.wallMs - now.monoMs - this.clockBaseMs) >= CLOCK_STEP_MS) {
      this.hold();
      this.heartbeatDue();
      return;
    }
    for (const stored of this.outbox.all()) {
      const { eventId } = stored.event;
      if (this.inFlight.has(eventId)) continue;
      this.inFlight.add(eventId);
      this.client.publish(
        detectionTopicFor(config.gateId),
        JSON.stringify(resolveDetection(stored, now)),
        { qos: 1 },
        (err) => {
          this.inFlight.delete(eventId);
          if (!err) this.outbox.remove(eventId);
        },
      );
    }
  }

  end(): void {
    this.client.end();
  }
}
