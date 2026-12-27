import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AccessRole,
  LIVE_PING_MS,
  type LiveEventType,
} from '@rally-gate/shared';
import type { Principal } from '../auth/auth.service';
import { LiveController } from './live.controller';

function received(principal: Principal | null): LiveEventType[] {
  const emitter = new EventEmitter2();
  const types: LiveEventType[] = [];
  const subscription = new LiveController(emitter)
    .stream(principal)
    .subscribe((e) => types.push(e.type as LiveEventType));
  for (const event of [
    'detection.created',
    'stage-run.updated',
    'stage-run.split',
    'gate.heartbeat',
    'detection.pending-changed',
    'detection.awaiting-changed',
    'rally.updated',
    'entry.changed',
    'penalty.changed',
  ]) {
    emitter.emit(event, {});
  }
  subscription.unsubscribe();
  return types;
}

describe('LiveController', () => {
  it('sends anonymous visitors only what the public page shows', () => {
    expect(received(null)).toEqual([
      'stage-run',
      'stage-run-split',
      'rally',
      'entry',
      'penalty',
    ]);
  });

  it('sends a login everything', () => {
    const marshal: Principal = {
      role: AccessRole.STAGE_MARSHAL,
      device: null,
      invitation: null,
    };
    expect(received(marshal)).toHaveLength(9);
  });

  it('pings while nothing happens, so a dead connection is noticed', () => {
    jest.useFakeTimers();
    const types: (string | undefined)[] = [];
    const subscription = new LiveController(new EventEmitter2())
      .stream(null)
      .subscribe((e) => types.push(e.type));
    jest.advanceTimersByTime(2 * LIVE_PING_MS);
    subscription.unsubscribe();
    jest.useRealTimers();
    expect(types).toEqual(['ping', 'ping']);
  });
});
