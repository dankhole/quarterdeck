import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createRelay } from './relay.js';

const origin = 'https://phone.example', room = 'a0123456789bcdef'.repeat(2);
const desktop = `/v1/desktop/${room}`, phone = `/v1/phone/${room}`;
async function setup(t, limits) {
  const relay = createRelay(origin, limits);
  t.after(() => relay.close());
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const base = `127.0.0.1:${relay.server.address().port}`;
  async function open(path, options) {
    const ws = new WebSocket(`ws://${base}${path}`, options);
    await once(ws, 'open');
    return ws;
  }
  return { base, open, pair: async () => [await open(desktop), await open(phone, { origin })] };
}

test('requires canonical configured HTTPS origin', () => {
  for (const bad of [undefined, 'http://phone.example', origin + '/', origin + '?x', 'https://user@phone.example']) assert.throws(() => createRelay(bad));
});

test('strict routing, origin and role admission; no HTTP content', async t => {
  const { open, base } = await setup(t);
  const res = await fetch(`http://${base}/app.js`);
  assert.equal(res.status, 404);
  assert.equal(await res.text(), '');
  const denied = (path, opts) => assert.rejects(open(path, opts), /403/);
  await denied(phone, { origin });
  await denied(desktop, { origin });
  for (const path of [desktop + '?x', desktop + '/', desktop.slice(0, -1), desktop.toUpperCase(), desktop.replace(room, room.toUpperCase())]) await denied(path);
  await open(desktop);
  await denied(desktop);
  for (const value of [undefined, 'null', origin + '.evil', origin + '/', 'http://phone.example']) await denied(phone, { origin: value });
  await denied(phone, { headers: { Origin: [origin, origin] } });
  await open(phone, { origin });
  await denied(phone, { origin });
});

test('readiness is a bounded, origin-checked upgrade without an application session', async t => {
  const { base, open } = await setup(t, { roomsMax: 0 });
  assert.equal((await fetch(`http://${base}/v1/ready`)).status, 404);
  for (const path of ['/v1/ready/', '/v1/ready?x', '/v1/READY', '/v1/ready/secret']) {
    await assert.rejects(open(path, { origin }), /403/);
  }
  for (const options of [{}, { origin: 'null' }, { origin: origin + '.evil' },
    { headers: { Origin: [origin, origin] } }, { origin, headers: { 'Sec-WebSocket-Protocol': 'custom' } }]) {
    await assert.rejects(open('/v1/ready', options), /403/);
  }
  // No room capacity, no pairing ID or payload needed. Upgrade and close normally without sending data.
  const probe = new WebSocket(`ws://${base}/v1/ready`, { origin });
  const messages = t.mock.fn();
  probe.on('message', messages);
  const [, [code, reason]] = await Promise.all([once(probe, 'open'), once(probe, 'close')]);
  assert.equal(code, 1000);
  assert.equal(reason.length, 0);
  assert.equal(messages.mock.callCount(), 0);
});

test('readiness counts against TCP admission even when it creates no room', async t => {
  const { open } = await setup(t, { attempts: 1 });
  await open('/v1/ready', { origin });
  await assert.rejects(open('/v1/ready', { origin }), /socket hang up|ECONNRESET/);
});

test('forwards opaque binary in both directions, without replaying early data', async t => {
  const { open } = await setup(t);
  const d = await open(desktop);
  d.send(Buffer.from('early')); d.ping(); await once(d, 'pong');
  const p = await open(phone, { origin });
  for (const [from, to, data] of [[d, p, Buffer.alloc(256 * 1024, 255)], [p, d, Buffer.alloc(1)]]) {
    const next = once(to, 'message');
    from.send(data);
    const [got, binary] = await next;
    assert.ok(binary); assert.deepEqual(got, data);
  }
});

for (const cause of ['phone disconnect', 'desktop disconnect', 'text', 'oversize', 'rate', 'byte rate']) {
  test(`tears down both endpoints on ${cause} and releases room`, async t => {
    const { pair } = await setup(t, { messages: 2, bytes: 1024 });
    const [d, p] = await pair();
    const closed = Promise.all([once(d, 'close'), once(p, 'close')]);
    if (cause === 'phone disconnect') p.close();
    if (cause === 'desktop disconnect') d.terminate();
    if (cause === 'text') d.send('hello');
    if (cause === 'oversize') p.send(Buffer.alloc(256 * 1024 + 1));
    if (cause === 'rate') for (let i = 0; i < 3; i++) p.send(Buffer.alloc(0));
    if (cause === 'byte rate') p.send(Buffer.alloc(1025));
    await closed;
    await pair();
  });
}

test('ends room rather than enqueueing data on a backed-up websocket', async t => {
  const { pair } = await setup(t);
  const [d, p] = await pair();
  const closed = Promise.all([once(d, 'close'), once(p, 'close')]);
  t.mock.getter(WebSocket.prototype, 'bufferedAmount', () => 256 * 1024);
  p.send(Buffer.alloc(1));
  await closed;
});

for (const kind of ['pong', 'ping']) test(`does not write ${kind} when its control header exceeds remaining capacity`, async t => {
  const { pair } = await setup(t, { heartbeat: kind === 'ping' ? 100 : 30_000 });
  const [d, p] = await pair();
  const size = kind === 'pong' ? 125 : 0;
  t.mock.getter(WebSocket.prototype, 'bufferedAmount', () => 256 * 1024 - size - 1);
  const writes = t.mock.method(WebSocket.prototype, kind);
  const options = { signal: AbortSignal.timeout(2000) };
  const closed = Promise.all([once(d, 'close', options), once(p, 'close', options)]);
  if (kind === 'pong') p.ping(Buffer.alloc(size));
  await closed;
  assert.equal(writes.mock.callCount(), 0);
});

test('only answers budgeted pings, echoing the payload', async t => {
  const { pair } = await setup(t, { messages: 1 });
  const [d, p] = await pair();
  const writes = t.mock.method(WebSocket.prototype, 'pong');
  const data = Buffer.from([0, 0xff]);
  const reply = once(p, 'pong');
  p.ping(data);
  assert.deepEqual((await reply)[0], data);
  const options = { signal: AbortSignal.timeout(2000) };
  const closed = Promise.all([once(d, 'close', options), once(p, 'close', options)]);
  p.ping(data);
  await closed;
  assert.equal(writes.mock.callCount(), 1);
});

test('expires unpaired desktop', async t => {
  const { open } = await setup(t, { heartbeat: 40, wait: 40 });
  const d = await open(desktop);
  await once(d, 'close');
  await assert.rejects(open(phone, { origin }), /403/);
});

test('caps rooms', async t => {
  const { open } = await setup(t, { roomsMax: 1 });
  await open(desktop);
  await assert.rejects(open(desktop.replace(room, '0'.repeat(32))), /403/);
});

for (const cap of ['connections', 'perIp']) test(`caps ${cap}`, async t => {
  const { open, pair } = await setup(t, { [cap]: 2 });
  await pair();
  await assert.rejects(open(desktop), /socket hang up|ECONNRESET/);
});

test('connection attempts remain limited after rejection', async t => {
  const { open } = await setup(t, { attempts: 1 });
  await assert.rejects(open(phone, { origin }), /403/);
  await assert.rejects(open(desktop), /socket hang up|ECONNRESET/);
});

test('heartbeat ends both sides when one peer does not answer', async t => {
  const { open } = await setup(t, { heartbeat: 60 });
  const d = await open(desktop, { autoPong: false });
  const p = await open(phone, { origin });
  await Promise.all([once(d, 'close'), once(p, 'close')]);
});
