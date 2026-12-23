// Minimal black-box client for the LocalDrop protocol.
// Talks to a server only over HTTP and WebSocket: no imports from any server code.
const http = require('node:http');
const https = require('node:https');
const { after } = require('node:test');
const WebSocket = require('ws');

// Close every socket a test file opened, even when a test fails midway,
// so a failing file never hangs the run.
const openClients = new Set();
after(() => Promise.all([...openClients].map((c) => c.close())));

const BASE_URL = (process.env.LOCALDROP_URL || '').replace(/\/+$/, '');
if (!BASE_URL) {
  throw new Error(
    'LOCALDROP_URL is not set. Start a server with the test profile (see tests/contract/README.md) ' +
      'and run: LOCALDROP_URL=http://127.0.0.1:5099 npm test'
  );
}

// Each call gets its own fake client IP (server must run with TRUST_PROXY=1),
// so rate-limit counters of different tests never collide.
let ipCounter = 0;
function freshIp() {
  ipCounter += 1;
  return `198.18.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
}

function request(path, { method = 'GET', headers = {}, body = null, ip = null } = {}) {
  const url = new URL(path, BASE_URL);
  const lib = url.protocol === 'https:' ? https : http;
  const payload =
    body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

  const reqHeaders = { ...headers };
  if (ip) reqHeaders['X-Forwarded-For'] = ip;
  if (payload && !reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
  if (payload) reqHeaders['Content-Length'] = payload.length;

  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (e) {
          // not JSON
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          raw,
          text,
          json,
          cookie: (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; '),
          setCookie: res.headers['set-cookie'] || []
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function multipart(files) {
  const boundary = '----LocalDropContract' + Date.now() + Math.random().toString(16).slice(2);
  const parts = [];
  for (const { name, content } of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n'
      ),
      Buffer.isBuffer(content) ? content : Buffer.from(content),
      Buffer.from('\r\n')
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(parts) };
}

function upload(cookie, files, extraHeaders = {}) {
  const mp = multipart(files);
  return request('/api/upload', {
    method: 'POST',
    headers: { ...extraHeaders, Cookie: cookie, 'Content-Type': mp.contentType },
    body: mp.body
  });
}

async function createRoom(name) {
  const res = await request('/api/rooms', { method: 'POST', body: name ? { name } : {}, ip: freshIp() });
  if (res.status !== 201) {
    throw new Error(`createRoom failed: ${res.status} ${res.text}`);
  }
  return { ...res.json.room, cookie: res.cookie };
}

// Opens a WebSocket and collects every message. Resolves once open (or rejects with the HTTP status).
function connectWs({ room = null, cookie = null, origin = null, ip = null } = {}) {
  const wsBase = BASE_URL.replace(/^http/, 'ws');
  const url = `${wsBase}/${room ? `?room=${encodeURIComponent(room)}` : ''}`;
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (origin) headers.Origin = origin;
  if (ip) headers['X-Forwarded-For'] = ip;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages = [];
    const waiters = [];

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (e) {
        return;
      }
      messages.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });

    const client = {
      ws,
      messages,
      send(event, data) {
        ws.send(JSON.stringify(data === undefined ? { event } : { event, data }));
      },
      // Wait for the next (or an already received, if fromStart) message matching event + predicate
      waitFor(event, predicate = () => true, { timeoutMs = 3000, fromStart = false } = {}) {
        const match = (m) => m.event === event && predicate(m.data || {});
        if (fromStart) {
          const found = messages.find(match);
          if (found) return Promise.resolve(found);
        }
        return new Promise((res, rej) => {
          const w = { match, resolve: res };
          w.timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            rej(new Error(`Timed out waiting for "${event}"`));
          }, timeoutMs);
          waiters.push(w);
        });
      },
      // Wait for the next message whose event is any of `events`
      waitForAny(events, { timeoutMs = 3000 } = {}) {
        return new Promise((res, rej) => {
          const w = { match: (m) => events.includes(m.event), resolve: res };
          w.timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            rej(new Error(`Timed out waiting for any of ${events.join(', ')}`));
          }, timeoutMs);
          waiters.push(w);
        });
      },
      // Resolves true if no matching message arrives within ms
      async expectNone(event, ms = 400) {
        const before = messages.filter((m) => m.event === event).length;
        await new Promise((r) => setTimeout(r, ms));
        return messages.filter((m) => m.event === event).length === before;
      },
      close() {
        openClients.delete(client);
        for (const w of waiters.splice(0)) clearTimeout(w.timer);
        return new Promise((res) => {
          if (ws.readyState === WebSocket.CLOSED) return res();
          ws.once('close', res);
          ws.close();
        });
      }
    };

    openClients.add(client);
    ws.once('close', () => openClients.delete(client));
    ws.once('open', () => resolve(client));
    ws.once('unexpected-response', (req, res) => reject(new Error(`WS rejected: ${res.statusCode}`)));
    ws.once('error', (err) => reject(err));
  });
}

// Connect and authorize with a PIN over WebSocket (the path apps use)
async function joinWithPin(room, { deviceName, deviceType = 'phone', ip = freshIp() } = {}) {
  const client = await connectWs({ room: room.id, ip });
  client.send('auth', { roomId: room.id, pin: room.pin, deviceName, deviceType });
  await client.waitFor('auth_success');
  return client;
}

module.exports = {
  BASE_URL,
  freshIp,
  request,
  multipart,
  upload,
  createRoom,
  connectWs,
  joinWithPin
};
