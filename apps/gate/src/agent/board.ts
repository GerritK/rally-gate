import { GateBoard } from '@rally-gate/shared';
import { readFileSync } from 'fs';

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
