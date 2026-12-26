import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { readConfig } from './config.js';
import { npmCommand } from './install.js';

const origin = 'https://phone.example';
const localWs = fileURLToPath(new URL('.', import.meta.resolve('ws/package.json')));
const run = promisify(execFile);

async function copyRuntime(artifact) {
  await mkdir(artifact);
  for (const file of ['package.json', 'package-lock.json', 'start.js', 'config.js', 'install.js', 'relay.js']) {
    await copyFile(join(import.meta.dirname, file), join(artifact, file));
  }
}

test('environment startup defaults to loopback and permits explicit private proxy links', () => {
  const env = { PHONE_ORIGIN: origin };
  assert.deepEqual(readConfig([], env), { phoneOrigin: origin, host: '127.0.0.1', port: 8080 });
  assert.equal(readConfig([], { ...env, PORT: '8044', HOST: '10.0.0.5' }).port, 8044);
  for (const host of ['::1', '127.0.0.2', '172.20.0.12', '192.168.3.4', 'fd01::1']) {
    assert.equal(readConfig([], { ...env, HOST: host }).host, host);
  }
  for (const host of ['0.0.0.0', '::', '8.8.8.8', '172.32.0.5', 'fd::1', 'public.example']) {
    assert.throws(() => readConfig([], { ...env, HOST: host }), /HOST/);
  }
});

test('explicit config is strict and never inherits ambient bind settings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const args = ['--config', file], env = { PHONE_ORIGIN: 'https://elsewhere.invalid', HOST: '10.0.0.1', PORT: '23' };
  await writeFile(file, JSON.stringify({ phoneOrigin: origin }));
  assert.deepEqual(readConfig(args, env), { phoneOrigin: origin, host: '127.0.0.1', port: 8080 });
  for (const fields of [{ phoneOrigin: 'https://*.example' }, { phoneOrigin: origin + '/' }, { host: '0.0.0.0' },
    { host: '10.0.0.1' }, { host: null }, { port: 0 }, { port: '8080' }, { port: null }, { port: 65536 }, { extra: 42 }]) {
    await writeFile(file, JSON.stringify({ phoneOrigin: origin, ...fields }));
    assert.throws(() => readConfig(args, env));
  }
  assert.throws(() => readConfig(['--config'], env), /Usage/);
});

test('cold standalone entry installs only relay dependencies; repeated npm start leaves the first relay running', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quarterdeck relay test '));
  const artifact = join(dir, 'standalone relay');
  let child, closed;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      if (closed) await closed;
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  await copyRuntime(artifact);
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const config = 'my relay config.json';
  await writeFile(join(dir, config), JSON.stringify({ phoneOrigin: origin, port }));

  const env = { ...process.env, npm_config_fetch_retries: '0', npm_config_prefer_offline: 'true' };
  delete env.INIT_CWD;
  delete env.npm_lifecycle_event;
  delete env.npm_execpath; // Direct node invocation must also locate npm without a parent npm process.
  const options = { cwd: dir, env, timeout: 65_000 };
  child = spawn(process.execPath, [join(artifact, 'start.js'), '--config', config], options);
  closed = once(child, 'close');
  let output = '', ready = false;
  child.stderr.on('data', chunk => { output += chunk; });
  for await (const line of createInterface({ input: child.stdout })) {
    output += line + '\n';
    if (line === 'Relay ready.') { ready = true; break; }
  }
  assert.ok(ready, output);
  const lock = JSON.parse(await readFile(join(artifact, 'package-lock.json'), 'utf8'));
  const installed = JSON.parse(await readFile(join(artifact, 'node_modules/ws/package.json'), 'utf8'));
  assert.equal(installed.version, lock.packages['node_modules/ws'].version);
  assert.ok(!(await readdir(dir)).includes('node_modules'));

  const [npm, ...npmArgs] = npmCommand();
  await assert.rejects(promisify(execFile)(npm, [...npmArgs, '--prefix', artifact, 'start', '--', '--config', config], options), err => {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /already in use/);
    assert.doesNotMatch(err.stdout, /Installing locked/);
    return true;
  });
  const probe = new WebSocket(`ws://127.0.0.1:${port}/v1/ready`, { origin, handshakeTimeout: 3000 });
  const [, [code]] = await Promise.all([once(probe, 'open'), once(probe, 'close')]);
  assert.equal(code, 1000);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'private-relay-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifact = join(dir, 'relay');
  await copyRuntime(artifact);
  // No test launcher should become a long-lived server, even if it unexpectedly passes validation.
  const reserved = createServer().listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  t.after(() => new Promise(resolve => reserved.close(resolve)));
  const cli = join(artifact, 'start.js'), installer = join(dir, 'npm-cli.js');
  const options = { cwd: dir, timeout: 20_000, env: { ...process.env, PHONE_ORIGIN: origin, HOST: '127.0.0.1',
    PORT: String(reserved.address().port), npm_execpath: installer } };
  const launch = () => run(process.execPath, [cli], options).catch(err => err);
  return { dir, artifact, installer, cli, launch, options };
}

async function waitForFile(path) {
  const end = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error('Test installer did not reach its checkpoint.');
    await delay(20);
  }
}

test('simultaneous cold launches serialize installation and never forward npm output', async t => {
  const { artifact, installer, launch } = await fixture(t);
  // Hold the installer at a known point; no network/timing assumptions about npm ci.
  await writeFile(installer, `
    const fs = require('node:fs');
    fs.appendFileSync('attempts', 'begin\\n');
    console.error('fixture-sensitive-npm-diagnostic');
    console.log('fixture-sensitive-npm-diagnostic');
    const timer = setInterval(() => {
      if (!fs.existsSync('continue')) return;
      clearInterval(timer);
      fs.cpSync(${JSON.stringify(localWs)}, 'node_modules/ws', { recursive: true });
    }, 20);
  `);
  const launches = [launch(), launch()];
  try {
    await waitForFile(join(artifact, 'attempts'));
    assert.match((await Promise.race(launches)).stderr, /installation is locked/i);
    // Once npm has created node_modules, a warm-path reader must still honor the active lock.
    await mkdir(join(artifact, 'node_modules'));
    assert.match((await launch()).stderr, /installation is locked/i);
  } finally {
    await writeFile(join(artifact, 'continue'), '');
    await Promise.all(launches);
  }
  const results = await Promise.all(launches);
  assert.ok(results.some(result => /already in use/.test(result.stderr)));
  for (const result of results) assert.doesNotMatch(result.stdout + result.stderr, /fixture-sensitive/);
  assert.equal(await readFile(join(artifact, 'attempts'), 'utf8'), 'begin\n');
  assert.ok(!existsSync(join(artifact, '.relay-install.lock')));
});

test('cold install failure is redacted and a pre-existing lock is never reclaimed', async t => {
  const { dir, artifact, installer, launch } = await fixture(t);
  await writeFile(installer, `console.error('fixture-secret', process.cwd()); process.exitCode = 9;`);
  const failed = await launch();
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /dependency installation failed/);
  assert.ok(!(failed.stderr + failed.stdout).includes(dir));
  assert.doesNotMatch(failed.stderr + failed.stdout, /fixture-secret/);
  await mkdir(join(artifact, '.relay-install.lock'));
  const stale = await launch();
  assert.match(stale.stderr, /installation is locked/i);
  assert.ok(existsSync(join(artifact, '.relay-install.lock')));
  assert.doesNotMatch(stale.stdout, /Installing locked/);
});

test('rejects linked or partial local ws without using a parent package or changing dependencies', async t => {
  const { dir, artifact, launch } = await fixture(t);
  const ws = join(artifact, 'node_modules/ws');
  await cp(localWs, join(dir, 'node_modules/ws'), { recursive: true });
  await mkdir(join(artifact, 'node_modules'));
  await symlink(join(dir, 'node_modules/ws'), ws, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = await launch();
  assert.equal(linked.code, 1);
  assert.match(linked.stderr, /Refusing linked/);
  assert.doesNotMatch(linked.stdout, /Installing locked/);
  await rm(ws);
  await cp(localWs, ws, { recursive: true });
  await rm(join(ws, 'lib/websocket-server.js'));
  const partial = await launch();
  assert.equal(partial.code, 1);
  assert.match(partial.stderr, /incomplete/);
  assert.ok(!partial.stderr.includes(dir));
  assert.doesNotMatch(partial.stdout, /Installing locked/);
  assert.ok(!existsSync(join(ws, 'lib/websocket-server.js')));
  await writeFile(join(artifact, 'package-lock.json'), 'fixture-secret');
  const badLock = await launch();
  assert.match(badLock.stderr, /Invalid relay dependency lock/);
  assert.ok(!badLock.stderr.includes(dir));
  assert.doesNotMatch(badLock.stderr, /fixture-secret/);
});

test('SIGTERM keeps the bootstrap lock until an interrupted installer actually exits', { skip: process.platform === 'win32' }, async t => {
  const { artifact, installer, launch, cli, options } = await fixture(t);
  await writeFile(installer, `
    const fs = require('node:fs');
    process.on('SIGTERM', () => fs.writeFileSync('terminating', ''));
    fs.writeFileSync('started', '');
    const timer = setInterval(() => { if (fs.existsSync('continue')) clearInterval(timer); }, 20);
  `);
  const child = spawn(process.execPath, [cli], options), closed = once(child, 'close');
  try {
    await waitForFile(join(artifact, 'started'));
    child.kill('SIGTERM');
    await waitForFile(join(artifact, 'terminating'));
    assert.match((await launch()).stderr, /installation is locked/i);
  } finally {
    await writeFile(join(artifact, 'continue'), '');
    await closed;
  }
  assert.ok(!existsSync(join(artifact, '.relay-install.lock')));
});
