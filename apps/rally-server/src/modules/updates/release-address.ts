/**
 * Constants on purpose, like `RELEASE_PUBLIC_KEYS`: no setting or environment
 * variable may point a server in the field at other releases.
 * `scripts/test-update.js` replaces both in a copy of the packaged bundle.
 */
export const LATEST_RELEASE_URL =
  'https://api.github.com/repos/GerritK/rally-gate/releases/latest';
export const RELEASES_URL = 'https://github.com/GerritK/rally-gate/releases';
