import { VERSION } from '@rally-gate/shared';
import { readFileSync, writeFileSync } from 'fs';
import { readSystemLevel } from '../agent/board';
import { openUpdate } from './update-package';

// Run as root by deploy/rally-gate-update, from the version that runs now:
// verify-cli.js <update> <package.tar.gz to write>. Prints the version,
// without the v.
const [, , input, output] = process.argv;
try {
  const { version, data } = openUpdate(readFileSync(input), {
    version: VERSION,
    systemLevel: readSystemLevel() ?? 0,
  });
  writeFileSync(output, data);
  console.log(version.replace(/^v/, ''));
} catch (err) {
  console.error(`update refused: ${(err as Error).message}`);
  process.exit(1);
}
