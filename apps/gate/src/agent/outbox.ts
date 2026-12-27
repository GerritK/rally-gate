import type { DetectionEvent } from '@rally-gate/shared';
import { randomUUID } from 'crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'fs';
import { join } from 'path';
import { log } from './log';

/** The gate's two clocks: the one it can be wrong about, and the one that
 *  never jumps but means something only within one boot. */
export interface ClockReading {
  wallMs: number;
  monoMs: number;
  bootId: string;
}

export interface StoredDetection {
  event: DetectionEvent;
  /** The monotonic clock at the passing. */
  monoMs: number;
  bootId: string;
  /** Whether the clock was known to be right at the passing. */
  synced: boolean;
}

/** Slewing moves both clocks alike, so any real gap between them is a step. */
export const CLOCK_STEP_MS = 100;

function readBootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    // Off Linux every start counts as a boot of its own.
    return randomUUID();
  }
}

const bootId = readBootId();

export function readClock(): ClockReading {
  return {
    wallMs: Date.now(),
    // CLOCK_MONOTONIC on Linux: it carries on across an agent restart.
    monoMs: Number(process.hrtime.bigint()) / 1e6,
    bootId,
  };
}

/**
 * The detection as it goes out. Its time moves along with a clock that was
 * set after the passing. Recorded with the clock not set and the gate
 * rebooted since, its time is lost: sent as now and flagged `timeUnknown`,
 * like the ESP32 firmware (`resolveDetectionTime` in gate_core.h).
 */
export function resolveDetection(
  { event, monoMs, bootId, synced }: StoredDetection,
  now: ClockReading,
): DetectionEvent {
  if (bootId === now.bootId) {
    const passedMs = now.wallMs - (now.monoMs - monoMs);
    const stepMs = passedMs - Date.parse(event.timestampGate);
    return Math.abs(stepMs) < CLOCK_STEP_MS
      ? event
      : { ...event, timestampGate: new Date(passedMs).toISOString() };
  }
  if (synced) return event;
  return {
    ...event,
    timestampGate: new Date(now.wallMs).toISOString(),
    metadata: { ...event.metadata, timeUnknown: true },
  };
}

/**
 * Every detection the server hasn't acknowledged, one file each, so an agent
 * restart or a power cut loses none.
 */
export class Outbox {
  private readonly waiting = new Map<string, StoredDetection>();

  constructor(
    private readonly dir: string,
    gateId: string,
  ) {
    let files: string[] = [];
    try {
      mkdirSync(dir, { recursive: true });
      files = readdirSync(dir).sort();
    } catch (err) {
      log.error(`cannot read ${dir}: ${(err as Error).message}`);
    }
    for (const file of files) {
      const eventId = file.replace(/\.json$/, '');
      try {
        const stored = JSON.parse(
          readFileSync(join(dir, file), 'utf8'),
        ) as StoredDetection;
        // The broker drops the connection of a gate publishing under another
        // id, which would block every detection behind this one.
        if (stored.event.gateId !== gateId) {
          log.warn(
            `deleted detection ${eventId}, recorded under Gate ID ${stored.event.gateId}`,
          );
          this.remove(eventId);
          continue;
        }
        this.waiting.set(eventId, stored);
      } catch (err) {
        // Cut off by a power loss while it was written.
        log.warn(
          `deleted unreadable detection ${eventId}: ${(err as Error).message}`,
        );
        this.remove(eventId);
      }
    }
    if (this.waiting.size > 0) {
      log.info(`${this.waiting.size} detections from before are waiting`);
    }
  }

  add(stored: StoredDetection): void {
    const { eventId } = stored.event;
    this.waiting.set(eventId, stored);
    try {
      const fd = openSync(this.path(eventId), 'w');
      try {
        writeSync(fd, JSON.stringify(stored));
        // Without it a power cut takes the last seconds with it.
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      // A full or broken card: still sent, just not kept across a restart.
      log.error(
        `cannot store detection ${eventId}, a restart would lose it: ${(err as Error).message}`,
      );
    }
  }

  all(): StoredDetection[] {
    return [...this.waiting.values()];
  }

  remove(eventId: string): void {
    this.waiting.delete(eventId);
    try {
      rmSync(this.path(eventId), { force: true });
    } catch (err) {
      // Sent again after a restart, which the server ignores.
      log.warn(`cannot delete detection ${eventId}: ${(err as Error).message}`);
    }
  }

  private path(eventId: string): string {
    return join(this.dir, `${eventId}.json`);
  }
}
