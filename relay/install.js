import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, join } from 'node:path';
import { RelayStartupError } from './config.js';

const require = createRequire(import.meta.url);
const busy = 'Relay installation is locked. Retry after installation finishes. If interrupted, verify no installer is running before removing .relay-install.lock.';
const invalidTree = 'Local relay dependencies are incomplete or do not match the lockfile. Run npm ci --omit=dev --ignore-scripts in the relay directory.';
const linkedTree = 'Refusing linked relay dependencies. Use a separate relay directory with its own npm installation.';
const installFailed = 'Relay dependency installation failed. Run npm ci --omit=dev --ignore-scripts in the relay directory and retry.';
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function inspectTree(dir) {
  // Check before descending, including on Windows where a package directory may be a junction.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new RelayStartupError(linkedTree);
    if (entry.isDirectory()) inspectTree(join(dir, entry.name));
    else if (!entry.isFile()) throw new RelayStartupError(invalidTree);
  }
}

function loadLocalWs(modules, version) {
  const wsDir = join(modules, 'ws');
  try {
    for (const dir of [modules, wsDir]) {
      const info = stat(dir);
      if (info?.isSymbolicLink()) throw new RelayStartupError(linkedTree);
      if (!info?.isDirectory()) throw new RelayStartupError(invalidTree);
    }
    inspectTree(wsDir);
    const pkg = JSON.parse(readFileSync(join(wsDir, 'package.json'), 'utf8'));
    if (pkg.name !== 'ws' || pkg.version !== version) throw new RelayStartupError(invalidTree);
    // Absolute entry: never accept a parent package via the Node module search path.
    const ws = require(join(wsDir, 'index.js'));
    if (typeof ws.WebSocketServer !== 'function' || typeof ws.WebSocket !== 'function') throw new RelayStartupError(invalidTree);
    return ws;
  } catch (err) {
    if (err instanceof RelayStartupError) throw err;
    throw new RelayStartupError(invalidTree);
  }
}

function lockedVersion(dir) {
  try {
    const pkg = path => JSON.parse(readFileSync(join(dir, path), 'utf8'));
    const locked = pkg('package-lock.json').packages['node_modules/ws'];
    if (locked?.integrity && locked.version === pkg('package.json').dependencies.ws) return locked.version;
  } catch { /* Do not expose filesystem or JSON errors. */ }
  throw new RelayStartupError('Invalid relay dependency lock. Restore the matching package.json and package-lock.json.');
}

export function npmCommand() {
  const cli = process.env.npm_execpath;
  if (cli && basename(cli) === 'npm-cli.js' && existsSync(cli)) return [process.execPath, cli];
  if (process.platform !== 'win32') return ['npm'];
  // npm.cmd cannot be directly spawned. Invoke its bundled JS entry with Node, without a shell.
  const dirs = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)];
  for (const dir of dirs) {
    const candidate = join(dir.replace(/^"|"$/g, ''), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(candidate)) return [process.execPath, candidate];
  }
  throw new RelayStartupError('Cannot locate npm. Run npm start -- --config <file.json> or preinstall relay dependencies.');
}

async function install(dir, signal) {
  const [command, ...args] = npmCommand();
  console.info('Installing locked relay dependencies only.');
  await new Promise((resolve, reject) => {
    const child = spawn(command, [...args, 'ci', '--prefix', dir, '--workspaces=false', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--logs-max=0'], {
      cwd: dir, stdio: 'ignore',
    });
    let failed = false;
    const cancel = () => child.kill();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    // 'error' can precede exit (notably when aborting). Only 'close' means it is safe to release ownership.
    child.on('error', () => { failed = true; });
    child.once('close', code => {
      signal.removeEventListener('abort', cancel);
      if (!failed && code === 0 && !signal.aborted) resolve();
      else reject(new RelayStartupError(installFailed));
    });
  });
}

export async function ensureRelayDependencies(dir, signal) {
  const version = lockedVersion(dir);
  const modules = join(dir, 'node_modules'), lock = join(dir, '.relay-install.lock');
  // Once node_modules exists, never mutate it automatically (including partial or linked trees).
  // Check lock *after* observing the directory: an in-progress npm ci may have just created it.
  if (stat(modules)) {
    if (stat(lock)) throw new RelayStartupError(busy);
    return loadLocalWs(modules, version);
  }
  try { mkdirSync(lock); } catch (err) {
    if (err.code === 'EEXIST') throw new RelayStartupError(busy);
    throw new RelayStartupError('Cannot lock the relay directory. Preinstall relay dependencies in a writable directory.');
  }
  try {
    // Another launcher may have installed and released the lock since our initial check.
    if (!stat(modules)) await install(dir, signal);
    return loadLocalWs(modules, version);
  } finally {
    rmdirSync(lock); // Never steal another installer's lock or auto-remove a stale one.
  }
}
