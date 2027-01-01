// For an agent's "turn is over" hook (Claude Code: Stop): tells a running bridge that nobody works in Chrome any more.
// Quick and silent: without a bridge there is nothing to do.
import { bridgeFetch } from '../src/cdp-bridge.mjs';
import { EXTENSION_PORT } from '../src/extension-upstream.mjs';
await bridgeFetch(EXTENSION_PORT, '127.0.0.1', '/idle', { method: 'POST', signal: AbortSignal.timeout(1500) }).catch(() => {});
process.exit(0);
