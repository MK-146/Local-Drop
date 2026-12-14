// PIN brute-force protection. The test profile sets PIN_RATE_LIMIT_MAX=3.
// Every way of presenting a PIN must share ONE counter per (client IP, room).
const test = require('node:test');
const assert = require('node:assert/strict');
const { request, createRoom, connectWs, freshIp } = require('../lib/client');

const MAX = Number(process.env.LOCALDROP_PIN_LIMIT || 3);

function wrongPin(room) {
  return room.pin === '999999' ? '999998' : '999999';
}

async function wsAuth(room, pin, ip) {
  const client = await connectWs({ room: room.id, ip });
  client.send('auth', { roomId: room.id, pin });
  const reply = await client.waitForAny(['auth_success', 'auth_failed']);
  await client.close();
  return reply;
}

test('verify endpoint locks out after MAX wrong PINs, even for the right PIN, with Retry-After', async () => {
  const room = await createRoom();
  const ip = freshIp();
  for (let i = 0; i < MAX; i++) {
    const res = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: wrongPin(room) } });
    assert.equal(res.status, 401);
  }
  const locked = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: room.pin } });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers['retry-after']) > 0, 'Retry-After header');

  const otherIp = await request('/api/auth/verify', { method: 'POST', ip: freshIp(), body: { roomId: room.id, pin: room.pin } });
  assert.equal(otherIp.status, 200, 'lockout is per client IP');
});

test('X-Session-PIN header is rate limited', async () => {
  const room = await createRoom();
  const ip = freshIp();
  for (let i = 0; i < MAX; i++) {
    const res = await request(`/api/files?room=${room.id}`, { ip, headers: { 'X-Session-PIN': wrongPin(room) } });
    assert.equal(res.status, 401);
  }
  const locked = await request(`/api/files?room=${room.id}`, { ip, headers: { 'X-Session-PIN': room.pin } });
  assert.equal(locked.status, 429);
});

test('WebSocket auth with PIN is rate limited', async () => {
  const room = await createRoom();
  const ip = freshIp();
  for (let i = 0; i < MAX; i++) {
    const reply = await wsAuth(room, wrongPin(room), ip);
    assert.equal(reply.event, 'auth_failed');
  }
  const locked = await wsAuth(room, room.pin, ip);
  assert.equal(locked.event, 'auth_failed');
  assert.equal(locked.data.rateLimited, true);
  assert.ok(locked.data.retryAfterSec > 0);
});

test('header, WebSocket and verify share one counter', async () => {
  const room = await createRoom();
  const ip = freshIp();
  assert.ok(MAX >= 3, 'test needs PIN limit >= 3');

  await request(`/api/files?room=${room.id}`, { ip, headers: { 'X-Session-PIN': wrongPin(room) } });
  await wsAuth(room, wrongPin(room), ip);
  for (let i = 2; i < MAX; i++) {
    await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: wrongPin(room) } });
  }

  const locked = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: room.pin } });
  assert.equal(locked.status, 429);
});

test('a correct PIN before lockout resets the counter', async () => {
  const room = await createRoom();
  const ip = freshIp();
  for (let i = 0; i < MAX - 1; i++) {
    await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: wrongPin(room) } });
  }
  const ok = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: room.pin } });
  assert.equal(ok.status, 200);
  for (let i = 0; i < MAX - 1; i++) {
    const res = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: wrongPin(room) } });
    assert.equal(res.status, 401, 'counter started again from zero');
  }
});

test('WebSocket auth without PIN (no cookie) fails but does not count as a guess', async () => {
  const room = await createRoom();
  const ip = freshIp();
  for (let i = 0; i < MAX + 1; i++) {
    const client = await connectWs({ room: room.id, ip });
    client.send('auth', { roomId: room.id });
    const reply = await client.waitFor('auth_failed');
    assert.notEqual(reply.data.rateLimited, true);
    await client.close();
  }
  const ok = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: room.pin } });
  assert.equal(ok.status, 200);
});
