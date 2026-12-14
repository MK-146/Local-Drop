// Several devices in one room: presence, live events, isolation between rooms.
const test = require('node:test');
const assert = require('node:assert/strict');
const { request, upload, createRoom, connectWs, joinWithPin, freshIp, BASE_URL } = require('../lib/client');

test('WebSocket from a foreign Origin is refused with 403; same origin and no origin are allowed', async () => {
  const room = await createRoom();
  await assert.rejects(
    connectWs({ room: room.id, cookie: room.cookie, origin: 'https://evil.example' }),
    /WS rejected: 403/
  );
  const same = await connectWs({ room: room.id, cookie: room.cookie, origin: new URL(BASE_URL).origin });
  await same.close();
  const none = await connectWs({ room: room.id });
  await none.close();
});

test('unauthorized socket receives no room events', async () => {
  const room = await createRoom();
  const stranger = await connectWs({ room: room.id, ip: freshIp() });
  await upload(room.cookie, [{ name: 'x.txt', content: 'x' }]);
  assert.ok(await stranger.expectNone('files_received'), 'no files_received for unauthorized socket');
  await stranger.close();
});

test('three devices join one room and all see each other', async () => {
  const room = await createRoom();
  const pc = await joinWithPin(room, { deviceName: 'Office PC', deviceType: 'desktop' });
  const phone1 = await joinWithPin(room, { deviceName: 'Pixel', deviceType: 'phone' });
  const phone2 = await joinWithPin(room, { deviceName: 'iPhone', deviceType: 'phone' });

  for (const client of [pc, phone1, phone2]) {
    const msg = await client.waitFor('room_devices', (d) => d.count === 3, { fromStart: true });
    const names = msg.data.devices.map((d) => d.name).sort();
    assert.deepEqual(names, ['Office PC', 'Pixel', 'iPhone'].sort());
    for (const d of msg.data.devices) {
      assert.equal(typeof d.id, 'string');
      assert.ok(['phone', 'desktop', 'other'].includes(d.type));
      assert.equal(typeof d.joinedAt, 'number');
    }
    await client.waitFor('client_count', (d) => d.count === 3, { fromStart: true });
  }

  const info = await request('/api/info', { headers: { Cookie: room.cookie } });
  assert.equal(info.json.activeClients, 3);
  assert.equal(info.json.devices.length, 3);

  await Promise.all([pc.close(), phone1.close(), phone2.close()]);
});

test('a device leaving updates everyone else', async () => {
  const room = await createRoom();
  const a = await joinWithPin(room, { deviceName: 'A' });
  const b = await joinWithPin(room, { deviceName: 'B' });
  const c = await joinWithPin(room, { deviceName: 'C' });
  await a.waitFor('room_devices', (d) => d.count === 3, { fromStart: true });

  await c.close();
  const after = await a.waitFor('room_devices', (d) => d.count === 2, { fromStart: true });
  assert.deepEqual(after.data.devices.map((d) => d.name).sort(), ['A', 'B']);
  await b.waitFor('room_devices', (d) => d.count === 2, { fromStart: true });

  await Promise.all([a.close(), b.close()]);
});

test('set_device renames a device for everyone', async () => {
  const room = await createRoom();
  const a = await joinWithPin(room, { deviceName: 'Old name' });
  const b = await joinWithPin(room, { deviceName: 'Watcher' });
  a.send('set_device', { deviceName: 'New name', deviceType: 'desktop' });
  const msg = await b.waitFor('room_devices', (d) => d.devices.some((x) => x.name === 'New name'));
  assert.equal(msg.data.devices.find((x) => x.name === 'New name').type, 'desktop');
  await Promise.all([a.close(), b.close()]);
});

test('upload, delete and clipboard events reach every device in the room and no one outside', async () => {
  const room = await createRoom();
  const other = await createRoom();
  const devices = [
    await joinWithPin(room, { deviceName: 'D1' }),
    await joinWithPin(room, { deviceName: 'D2' }),
    await joinWithPin(room, { deviceName: 'D3' })
  ];
  const outsider = await joinWithPin(other, { deviceName: 'Outsider' });

  const up = await upload(room.cookie, [{ name: 'shared.txt', content: 'hello all' }]);
  assert.equal(up.status, 200);
  for (const d of devices) {
    const msg = await d.waitFor('files_received', (x) => x.files.some((f) => f.name === 'shared.txt'), { fromStart: true });
    assert.equal(typeof msg.timestamp, 'number');
  }

  await request('/api/clipboard', { method: 'POST', headers: { Cookie: room.cookie }, body: { text: 'link', sender: 'D1' } });
  for (const d of devices) {
    await d.waitFor('clipboard_update', (x) => x.item.text === 'link', { fromStart: true });
  }

  await request('/api/files/shared.txt', { method: 'DELETE', headers: { Cookie: room.cookie } });
  for (const d of devices) {
    await d.waitFor('file_deleted', (x) => x.name === 'shared.txt', { fromStart: true });
  }

  await request('/api/clipboard', { method: 'DELETE', headers: { Cookie: room.cookie } });
  for (const d of devices) {
    await d.waitFor('clipboard_cleared', () => true, { fromStart: true });
  }

  for (const ev of ['files_received', 'clipboard_update', 'file_deleted', 'clipboard_cleared']) {
    assert.ok(!outsider.messages.some((m) => m.event === ev), `outsider got ${ev}`);
  }

  await Promise.all([...devices, outsider].map((d) => d.close()));
});

test('re-sending auth for another room moves the device', async () => {
  const roomA = await createRoom();
  const roomB = await createRoom();
  const watcherA = await joinWithPin(roomA, { deviceName: 'WatcherA' });
  const mover = await joinWithPin(roomA, { deviceName: 'Mover' });
  await watcherA.waitFor('room_devices', (d) => d.count === 2, { fromStart: true });

  // Register waiters before sending: the server may answer in any order
  const watcherSeesLeave = watcherA.waitFor('room_devices', (d) => d.count === 1 && d.devices[0].name === 'WatcherA');
  const moved = mover.waitFor('auth_success', (d) => d.roomId === roomB.id);
  mover.send('auth', { roomId: roomB.id, pin: roomB.pin, deviceName: 'Mover' });
  await moved;
  await watcherSeesLeave;

  const up = await upload(roomB.cookie, [{ name: 'b.txt', content: 'b' }]);
  assert.equal(up.status, 200);
  await mover.waitFor('files_received', (x) => x.files.some((f) => f.name === 'b.txt'), { fromStart: true });
  assert.ok(!watcherA.messages.some((m) => m.event === 'files_received'), 'old room does not get room B events');

  await Promise.all([watcherA.close(), mover.close()]);
});

test('ping gets pong', async () => {
  const client = await connectWs({});
  client.send('ping');
  await client.waitFor('pong');
  await client.close();
});

// Agreed in protocol/planned.md, not implemented yet.
test.todo('send a file to one device: only target and sender receive files_received');
test.todo('send clipboard to one device: other devices do not see it in GET /api/clipboard');
test.todo('auth_success includes the socket deviceId');
