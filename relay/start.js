import { readConfig, RelayStartupError } from './config.js';
import { ensureRelayDependencies } from './install.js';
import { createRelay } from './relay.js';

const stop = new AbortController();
let relay;
function shutdown() {
  if (stop.signal.aborted) return;
  stop.abort();
  if (relay) void relay.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  const { phoneOrigin, host, port } = readConfig(process.argv.slice(2));
  const ws = await ensureRelayDependencies(import.meta.dirname, stop.signal);
  if (!stop.signal.aborted) {
    relay = createRelay(phoneOrigin, {}, ws);
    relay.server.once('error', err => {
      console.error(err.code === 'EADDRINUSE'
        ? `Relay port ${port} is already in use. Choose another port or stop your existing listener yourself.`
        : 'Relay listener failed. Check bind address and port permissions.');
      process.exitCode = 1;
      shutdown();
    });
    relay.server.listen(port, host, () => console.info('Relay ready.'));
  }
} catch (err) {
  if (!stop.signal.aborted) {
    console.error(err instanceof RelayStartupError ? err.message : 'Relay startup failed. Check the relay files and permissions.');
    process.exitCode = 1;
  }
}
