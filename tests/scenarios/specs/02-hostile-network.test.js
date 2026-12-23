// The PC trusts itself without a PIN. That trust must not leak to web pages open in
// its browser, nor to strangers on the same Wi-Fi.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const WebSocket = require('ws');
const { startServer, request, upload, pair, lanIp } = require('../lib/server');

const skipNoLan = lanIp() ? false : 'no LAN address on this machine';

function wsRejected(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let got = false;
    ws.on('message', () => { got = true; });
    ws.once('open', () => setTimeout(() => { ws.close(); resolve(!got); }, 400));
    ws.once('error', () => resolve(true));
  });
}

test('the host PC itself needs no PIN', async () => {
  const s = await startServer();
  assert.equal((await request(`${s.local}/api/files`)).status, 200);
  assert.equal((await request(`http://localhost:${s.port}/api/files`)).status, 200);
});

test('a web page on another site cannot use the host trust (CSRF)', async () => {
  const s = await startServer();
  const evil = { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' };
  const up = await upload(s.local, 'malware.exe', 'x', evil);
  assert.ok([401, 403].includes(up.status), `upload got ${up.status}`);
  assert.equal(fs.readdirSync(s.received).length, 0);
  for (const p of ['/api/auth/regenerate-pin', '/api/open-folder']) {
    const r = await request(`${s.local}${p}`, { method: 'POST', headers: evil });
    assert.ok([401, 403].includes(r.status), `${p} got ${r.status}`);
  }
  // <img src="http://localhost:5050/api/download/..."> sends no Origin, only Sec-Fetch-Site
  assert.equal((await request(`${s.local}/api/files`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 401);
  // Another dev server on this PC is "same-site" with localhost
  assert.equal((await request(`${s.local}/api/files`, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 401);
});

test('DNS rebinding: a foreign host name pointing at 127.0.0.1 gets nothing', async () => {
  const s = await startServer();
  const host = `evil.example:${s.port}`;
  assert.equal((await request(`${s.local}/api/files`, { headers: { Host: host } })).status, 401);
  assert.equal((await request(`${s.local}/api/info`, { headers: { Host: host } })).status, 401);
  assert.ok(await wsRejected(`ws://127.0.0.1:${s.port}/`, { Host: host, Origin: `http://${host}` }), 'socket got room events');
});

test('someone on the Wi-Fi without the PIN can do nothing', { skip: skipNoLan }, async () => {
  const s = await startServer();
  for (const [method, p] of [['GET', '/api/files'], ['GET', '/api/info'], ['GET', '/api/clipboard'], ['POST', '/api/auth/regenerate-pin'], ['POST', '/api/open-folder']]) {
    assert.equal((await request(`${s.lan}${p}`, { method })).status, 401, p);
  }
  assert.equal((await upload(s.lan, 'x.txt', 'x')).status, 401);
  const room = await request(`${s.lan}/api/rooms`, { method: 'POST', body: {} });
  assert.equal(room.status, 401, 'a private room would let a stranger fill this PC\'s disk');
});

test('a paired phone can use files, clipboard and private rooms, but not open folders on the PC', { skip: skipNoLan }, async () => {
  const s = await startServer();
  const cookie = await pair(s.lan);
  assert.equal((await upload(s.lan, 'x.txt', 'x', { Cookie: cookie })).status, 200);
  assert.equal((await request(`${s.lan}/api/files`, { headers: { Cookie: cookie } })).json.files.length, 1);
  assert.equal((await request(`${s.lan}/api/rooms`, { method: 'POST', body: {}, headers: { Cookie: cookie } })).status, 201);
  assert.equal((await request(`${s.lan}/api/open-folder`, { method: 'POST', headers: { Cookie: cookie } })).status, 403);
});
