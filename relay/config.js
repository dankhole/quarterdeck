import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';

// Only fixed, operator-facing messages use this type. Never attach input values or filesystem errors.
export class RelayStartupError extends Error {}

export function assertPhoneOrigin(value) {
  const url = typeof value === 'string' && URL.canParse(value) && new URL(value);
  if (!url || url.protocol !== 'https:' || url.origin !== value || url.hostname.includes('*')) {
    throw new RelayStartupError('phoneOrigin must be one exact HTTPS origin without credentials, path, wildcard or trailing slash.');
  }
}

function listenHost(value, allowPrivate) {
  if (value === 'localhost' || value === undefined) return '127.0.0.1';
  if (value === '::1' || (isIP(value) === 4 && value.startsWith('127.'))) return value;
  // Preserve explicitly bound private proxy links for existing environment-based deployments.
  if (allowPrivate && ((isIP(value) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value)) ||
      (isIP(value) === 6 && /^f[cd][0-9a-f]{2}:/i.test(value)))) return value;
  throw new RelayStartupError(allowPrivate ? 'HOST must be a loopback or private IP address.' : 'host must be a loopback address.');
}

export function readConfig(args, env = process.env) {
  let config;
  if (!args.length) {
    config = { phoneOrigin: env.PHONE_ORIGIN, host: env.HOST || undefined, port: Number(env.PORT ?? 8080) };
  } else {
    if (args.length !== 2 || args[0] !== '--config' || !args[1]) throw new RelayStartupError('Usage: node start.js --config <file.json>');
    const cwd = ['relay:start', 'start'].includes(env.npm_lifecycle_event) ? env.INIT_CWD : undefined;
    try {
      config = JSON.parse(readFileSync(resolve(cwd || process.cwd(), args[1]), 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new RelayStartupError('Cannot read the relay config. Check the file path and JSON syntax.');
    }
    if (!config || typeof config !== 'object' || Array.isArray(config) ||
        Object.keys(config).some(key => !['phoneOrigin', 'host', 'port'].includes(key))) {
      throw new RelayStartupError('Expected a JSON object containing phoneOrigin and optionally host and port.');
    }
  }
  assertPhoneOrigin(config.phoneOrigin);
  const host = listenHost(config.host, !args.length);
  const port = config.port === undefined ? 8080 : config.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RelayStartupError('port must be an integer between 1 and 65535.');
  return { phoneOrigin: config.phoneOrigin, host, port };
}
