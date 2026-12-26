import http from 'node:http';
import { createRequire } from 'node:module';
import { assertPhoneOrigin } from './config.js';

const require = createRequire(import.meta.url);

const KiB = 1024;
const payload = 256 * KiB;
const minute = 60_000;
const emptyPing = Buffer.alloc(0);

// Fixed-window budgets allocate only per admitted peer/address, never per message.
function budget(period) {
  let end = 0, count = 0, bytes = 0;
  return (now, size, maxCount, maxBytes = Infinity) => {
    if (now >= end) { end = now + period; count = bytes = 0; }
    return ++count <= maxCount && (bytes += size) <= maxBytes;
  };
}

// Library callers use their installed ws. The launcher passes its verified, directory-local module.
export function createRelay(phoneOrigin, limits = {}, { WebSocketServer, WebSocket } = require('ws')) {
  assertPhoneOrigin(phoneOrigin);
  const {
    connections = 256, perIp = 32, attempts = 120, roomsMax = 128,
    messages = 128, bytes = 4 * 1024 * KiB, heartbeat = 30_000, wait = 120_000,
  } = limits;
  const rooms = new Map(), addresses = new Map(), sockets = new Set();
  const admitConnection = budget(minute), admitTraffic = budget(1000);
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, autoPong: false,
    maxPayload: payload, maxFragments: 128, maxBufferedChunks: 1024, closeTimeout: 1000 });
  const server = http.createServer({ maxHeaderSize: 8192 }, (_req, res) => {
    res.writeHead(404, { Connection: 'close' }).end();
  });
  server.maxConnections = connections;
  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('connection', (socket) => {
    const now = performance.now(), ip = socket.remoteAddress;
    if (!admitConnection(now, 0, 4096)) return socket.destroy();
    let state = addresses.get(ip);
    if (!state) {
      if (addresses.size >= 1024) return socket.destroy();
      state = { active: 0, last: now, admit: budget(minute) };
      addresses.set(ip, state);
    }
    state.last = now;
    if (!state.admit(now, 0, attempts) || state.active >= perIp) return socket.destroy();
    state.active++;
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), 5000);
    socket.once('close', () => { clearTimeout(deadline); sockets.delete(socket); state.active--; });
    socket.once('relay:upgraded', () => clearTimeout(deadline));
  });

  function end(room) {
    if (rooms.get(room.id) !== room) return;
    rooms.delete(room.id);
    room.desktop.ws.terminate();
    room.phone?.ws.terminate();
  }

  function sendControl(room, peer, kind, data) {
    // Server control frames are unmasked and have a two-byte header.
    const size = 2 + data.length;
    if (!peer.allowed(size) || peer.ws.readyState !== WebSocket.OPEN || peer.ws.bufferedAmount + size > payload) {
      end(room);
      return false;
    }
    peer.ws[kind](data, false, err => { if (err) end(room); });
    return true;
  }

  server.on('upgrade', (req, socket, head) => {
    if (socket.destroyed || !sockets.has(socket)) return socket.destroy();
    const deny = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (req.headers['sec-websocket-version'] !== '13' || req.headers['sec-websocket-protocol'] !== undefined) return deny();
    const origins = req.headersDistinct.origin ?? [];
    const exactPhoneOrigin = origins.length === 1 && origins[0] === phoneOrigin;
    if (req.url === '/v1/ready') {
      if (!exactPhoneOrigin) return deny();
      return wss.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => ws.terminate());
        ws.close(1000); // The upgrade itself is the answer; never allocate or join a room.
      });
    }
    const route = /^\/v1\/(desktop|phone)\/([0-9a-f]{32})$/.exec(req.url);
    if (!route) return deny();
    const [, role, id] = route;
    if (role === 'desktop' ? origins.length !== 0 : !exactPhoneOrigin) return deny();
    let room = rooms.get(id);
    if (role === 'desktop' ? room || rooms.size >= roomsMax : !room || room.phone || room.desktop.ws.readyState !== WebSocket.OPEN) return deny();
    wss.handleUpgrade(req, socket, head, (ws) => {
      socket.emit('relay:upgraded');
      const spend = budget(1000);
      const allowed = size => {
        const now = performance.now();
        return spend(now, size, messages, bytes) && admitTraffic(now, size, 8192, 64 * 1024 * KiB);
      };
      const peer = { ws, alive: true, allowed };
      if (role === 'desktop') {
        room = { id, desktop: peer, created: performance.now() };
        rooms.set(id, room);
      } else room.phone = peer;
      ws.on('error', () => end(room));
      ws.on('close', () => end(room));
      ws.on('ping', data => sendControl(room, peer, 'pong', data));
      ws.on('pong', data => { if (!allowed(2 + data.length)) end(room); else peer.alive = true; });
      ws.on('message', (data, binary) => {
        if (rooms.get(id) !== room) return;
        if (!binary || !allowed(data.length)) return end(room);
        const dest = (role === 'desktop' ? room.phone : room.desktop)?.ws;
        if (!dest) return; // Never retain a pre-pairing frame.
        if (dest.readyState !== WebSocket.OPEN || dest.bufferedAmount + data.length > payload) return end(room);
        dest.send(data, { binary: true, compress: false }, err => { if (err) end(room); });
      });
    });
  });

  const timer = setInterval(() => {
    const now = performance.now();
    for (const [ip, state] of addresses) if (!state.active && now - state.last >= minute) addresses.delete(ip);
    for (const room of rooms.values()) {
      if (!room.phone && now - room.created >= wait) { end(room); continue; }
      for (const peer of [room.desktop, room.phone]) {
        if (!peer) continue;
        if (!peer.alive) { end(room); break; }
        if (!sendControl(room, peer, 'ping', emptyPing)) break;
        peer.alive = false;
      }
    }
  }, heartbeat).unref();
  return { server, close() {
    clearInterval(timer);
    for (const room of rooms.values()) end(room);
    for (const socket of sockets) socket.destroy();
    wss.close();
    return new Promise(resolve => server.close(resolve));
  } };
}
