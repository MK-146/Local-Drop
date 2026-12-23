// Big files and many devices at once.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const { startServer, request, upload, partHead, partTail, multipartType, sleep } = require('../lib/server');

const MB = 1024 * 1024;
const BIG = Number(process.env.SCENARIO_BIG_MB || 1024) * MB;

function memoryMb(pid) {
  if (process.platform === 'win32') {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`]).toString();
    return Number(out.trim()) / MB;
  }
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString()) / 1024;
}

test(`a ${BIG / MB} MB file arrives intact and the server stays small in memory`, { timeout: 300000 }, async () => {
  const s = await startServer();
  const chunk = crypto.randomBytes(MB);
  const sent = crypto.createHash('sha256');
  const head = partHead('big.mkv');
  let peak = 0;
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${s.local}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': multipartType, 'Content-Length': head.length + BIG + partTail.length }
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.write(head);
    let left = BIG / MB;
    const pump = () => {
      while (left > 0) {
        left -= 1;
        chunk.writeUInt32LE(left, 0);
        const copy = Buffer.from(chunk);
        sent.update(copy);
        if (left === Math.floor(BIG / MB / 2)) peak = Math.max(peak, memoryMb(s.pid));
        if (!req.write(copy)) return req.once('drain', pump);
      }
      req.end(partTail);
    };
    pump();
  });
  assert.equal(status, 200);

  const got = crypto.createHash('sha256');
  let bytes = 0;
  await new Promise((resolve, reject) => {
    http.get(`${s.local}/api/download/big.mkv`, (res) => {
      res.on('data', (d) => { got.update(d); bytes += d.length; });
      res.on('end', resolve);
      res.on('error', reject);
    });
  });
  peak = Math.max(peak, memoryMb(s.pid));
  assert.equal(bytes, BIG);
  assert.equal(got.digest('hex'), sent.digest('hex'));
  assert.ok(peak < 200, `memory reached ${Math.round(peak)} MB`);
});

test('30 devices connected: every one hears about a new file', async () => {
  const s = await startServer();
  const sockets = await Promise.all(Array.from({ length: 30 }, () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/`);
    ws.events = [];
    ws.on('message', (m) => ws.events.push(JSON.parse(m.toString())));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  })));
  await sleep(300);
  await upload(s.local, 'group.jpg', 'x');
  await sleep(500);
  assert.equal(sockets.filter((w) => w.events.some((e) => e.event === 'files_received')).length, 30);
  sockets.forEach((w) => w.terminate());
  await sleep(500);
  assert.equal((await request(`${s.local}/api/info`)).json.activeClients, 0);
});

test('garbage on the socket and the port does not take the server down', async () => {
  const s = await startServer();
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/`);
  await new Promise((r) => ws.once('open', r));
  for (const m of ['', 'not json', '[]', 'null', '{"event":5}', '{"event":"auth","data":[]}', '{"event":"set_device","data":{"deviceName":{},"deviceType":"' + 'x'.repeat(5000) + '"}}']) ws.send(m);
  ws.send(Buffer.from([0, 1, 2]));
  await sleep(200);
  const info = await request(`${s.local}/api/info`);
  assert.equal(info.status, 200);
  assert.ok(info.json.devices.every((d) => d.type.length <= 40));
  ws.terminate();
  const { connect } = require('node:net');
  const raw = connect(s.port, '127.0.0.1');
  raw.on('error', () => {});
  raw.end('\x16\x03\x01garbage\r\n\r\n');
  await sleep(200);
  assert.equal((await request(`${s.local}/health`)).status, 200);
});

test('web UI is never served from a stale browser cache after an update', async () => {
  const s = await startServer();
  for (const p of ['/', '/app.js', '/style.css']) {
    assert.match((await request(`${s.local}${p}`)).headers['cache-control'] || '', /no-cache/, p);
  }
  assert.match((await request(`${s.local}/api/info`)).headers['cache-control'] || '', /no-store/);
});
