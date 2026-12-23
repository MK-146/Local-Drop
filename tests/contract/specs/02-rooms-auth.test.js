const test = require('node:test');
const assert = require('node:assert/strict');
const { request, createRoom, connectWs, joinWithPin, freshIp } = require('../lib/client');

test('POST /api/rooms creates a room with id, name, 6-digit PIN and an HttpOnly session cookie', async () => {
  const res = await request('/api/rooms', { method: 'POST', body: { name: 'Family Trip' }, ip: freshIp() });
  assert.equal(res.status, 201);
  assert.equal(res.json.success, true);
  assert.match(res.json.room.id, /^[a-z0-9_-]{3,24}$/);
  assert.equal(res.json.room.name, 'Family Trip');
  assert.match(res.json.room.pin, /^\d{6}$/);

  const cookie = res.setCookie.find((c) => c.startsWith('localdrop_session='));
  assert.ok(cookie, 'session cookie set');
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
});

test('two rooms get different ids', async () => {
  const a = await createRoom();
  const b = await createRoom();
  assert.notEqual(a.id, b.id);
});

test('room creator cookie authorizes the room and bootstrap reports it', async () => {
  const room = await createRoom();
  const boot = await request('/api/bootstrap', { headers: { Cookie: room.cookie } });
  assert.equal(boot.json.isAuthorized, true);
  assert.equal(boot.json.currentRoomId, room.id);

  const info = await request('/api/info', { headers: { Cookie: room.cookie } });
  assert.equal(info.status, 200);
  assert.equal(info.json.room.id, room.id);
  assert.equal(info.json.room.pin, room.pin);
  assert.ok(info.json.pairUrl.includes(`#pin=${room.pin}`), 'PIN travels in the URL fragment');
  assert.ok(!info.json.plainUrl.includes(room.pin), 'plain URL has no PIN');
  assert.match(info.json.qrCodeDataUrl, /^data:image\/png;base64,/);
});

test('POST /api/auth/verify: correct PIN gives cookie, wrong PIN 401, bad room id 400', async () => {
  const room = await createRoom();
  const ip = freshIp();

  const ok = await request('/api/auth/verify', { method: 'POST', ip, body: { roomId: room.id, pin: room.pin } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.success, true);
  assert.equal(ok.json.roomId, room.id);
  assert.ok(ok.cookie.includes('localdrop_session='));

  const files = await request('/api/files', { headers: { Cookie: ok.cookie } });
  assert.equal(files.status, 200);

  const wrong = await request('/api/auth/verify', {
    method: 'POST',
    ip: freshIp(),
    body: { roomId: room.id, pin: room.pin === '111111' ? '222222' : '111111' }
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.success, false);

  const unknownRoom = await request('/api/auth/verify', {
    method: 'POST',
    ip: freshIp(),
    body: { roomId: 'nosuchroom', pin: '123456' }
  });
  assert.equal(unknownRoom.status, 401, 'unknown room looks the same as wrong PIN');

  const badId = await request('/api/auth/verify', { method: 'POST', ip: freshIp(), body: { roomId: '../etc', pin: '123456' } });
  assert.equal(badId.status, 400);
});

test('room id in verify is case-insensitive', async () => {
  const room = await createRoom();
  const res = await request('/api/auth/verify', {
    method: 'POST',
    ip: freshIp(),
    body: { roomId: room.id.toUpperCase(), pin: room.pin }
  });
  assert.equal(res.status, 200);
});

test('a cookie for room A does not open room B', async () => {
  const a = await createRoom();
  const b = await createRoom();
  const cross = await request(`/api/files?room=${b.id}`, { headers: { Cookie: a.cookie } });
  assert.equal(cross.status, 401);
});

test('X-Session-PIN header authorizes a non-browser client', async () => {
  const room = await createRoom();
  const res = await request(`/api/files?room=${room.id}`, {
    headers: { 'X-Session-PIN': room.pin },
    ip: freshIp()
  });
  assert.equal(res.status, 200);

  const viaHeaderRoom = await request('/api/files', {
    headers: { 'X-Session-PIN': room.pin, 'X-Room-Id': room.id },
    ip: freshIp()
  });
  assert.equal(viaHeaderRoom.status, 200);
});

test('POST /api/auth/logout clears the cookie', async () => {
  const res = await request('/api/auth/logout', { method: 'POST' });
  assert.equal(res.status, 200);
  const cleared = res.setCookie.find((c) => c.startsWith('localdrop_session='));
  assert.ok(cleared);
  assert.match(cleared, /Max-Age=0/i);
});

test('regenerate PIN: new PIN, old cookies stop working, sockets get pin_changed', async () => {
  const room = await createRoom();

  const second = await request('/api/auth/verify', { method: 'POST', ip: freshIp(), body: { roomId: room.id, pin: room.pin } });
  assert.equal(second.status, 200);

  const phone = await joinWithPin(room, { deviceName: 'Phone' });

  const regen = await request('/api/auth/regenerate-pin', { method: 'POST', headers: { Cookie: second.cookie } });
  assert.equal(regen.status, 200);
  assert.match(regen.json.pin, /^\d{6}$/);
  assert.notEqual(regen.json.pin, room.pin);

  await phone.waitFor('pin_changed', (d) => d.roomId === room.id, { fromStart: true });

  const oldCreator = await request('/api/files', { headers: { Cookie: room.cookie } });
  assert.equal(oldCreator.status, 401, 'creator cookie invalidated');

  const fresh = await request('/api/files', { headers: { Cookie: regen.cookie } });
  assert.equal(fresh.status, 200, 'caller gets a fresh cookie');

  const oldPin = await request('/api/auth/verify', { method: 'POST', ip: freshIp(), body: { roomId: room.id, pin: room.pin } });
  assert.equal(oldPin.status, 401);

  await phone.close();
});

test('WebSocket with a valid cookie is authorized on connect', async () => {
  const room = await createRoom();
  const client = await connectWs({ room: room.id, cookie: room.cookie });
  const devices = await client.waitFor('room_devices', (d) => d.count === 1, { fromStart: true });
  assert.equal(devices.data.devices.length, 1);
  await client.close();
});
