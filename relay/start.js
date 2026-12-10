import { createRelay } from './relay.js';

try {
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  const relay = createRelay(process.env.PHONE_ORIGIN);
  relay.server.once('error', () => { console.error('Relay listener failed.'); process.exitCode = 1; void relay.close(); });
  relay.server.listen(port, process.env.HOST || '127.0.0.1', () => console.info('Relay ready.'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void relay.close());
} catch {
  console.error('Invalid relay configuration.');
  process.exitCode = 1;
}
