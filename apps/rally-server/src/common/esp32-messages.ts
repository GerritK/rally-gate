import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What the ESP32 firmware publishes; its own tests produce the same lines. */
export function esp32Messages(kind: 'detections' | 'heartbeat') {
  const file = '../../../../firmware/esp32-gate/test/mqtt-messages.txt';
  return readFileSync(join(__dirname, file), 'utf8')
    .split(/\r?\n/)
    .map((line) => /^(\S+) (.+)$/.exec(line))
    .filter((match) => match?.[1].endsWith(`/${kind}`))
    .map((match) => ({
      topic: match![1],
      payload: Buffer.from(match![2]),
    }));
}
