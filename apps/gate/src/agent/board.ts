import { GateBoard } from '@rally-gate/shared';
import { readFileSync } from 'fs';
import { SYSTEM_LEVEL_FILE } from '../paths';

/** Docker hides this file, so a container on a Pi has no board either. */
export function readBoard(
  modelPath = '/proc/device-tree/model',
): GateBoard | undefined {
  try {
    return readFileSync(modelPath, 'utf8').startsWith('Raspberry Pi')
      ? 'pi'
      : undefined;
  } catch {
    return undefined;
  }
}

/** Read afresh: the installer writes it after it has started the services. */
export function readSystemLevel(path = SYSTEM_LEVEL_FILE): number | undefined {
  try {
    const level = Number(readFileSync(path, 'utf8'));
    return Number.isInteger(level) ? level : undefined;
  } catch {
    return undefined;
  }
}
