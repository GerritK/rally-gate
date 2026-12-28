/**
 * `npm run reset-admin`: forgets the organiser password and prints a new
 * setup QR code. Works under a running server, which reads the file on every
 * login. On a Pi: `rally-gate-reset-admin` (deploy/install-server-pi.sh).
 */
import {
  ensureSetupToken,
  organiserFile,
  setupInstructions,
} from './modules/auth/organiser';

void setupInstructions(ensureSetupToken(true)).then((text) => {
  console.log(text);
  console.log(`(${organiserFile()})`);
});
