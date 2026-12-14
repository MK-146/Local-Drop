const test = require('node:test');
const assert = require('node:assert/strict');
const { request, createRoom } = require('../lib/client');

function post(room, body) {
  return request('/api/clipboard', { method: 'POST', headers: { Cookie: room.cookie }, body });
}

test('add, list (newest first), delete one, clear all', async () => {
  const room = await createRoom();

  const first = await post(room, { text: 'first', sender: 'PC' });
  assert.equal(first.status, 200);
  assert.match(first.json.item.id, /^clip_/);
  assert.equal(first.json.item.text, 'first');
  assert.equal(first.json.item.sender, 'PC');
  assert.equal(typeof first.json.item.timestamp, 'number');

  await post(room, { text: '  second  ' });
  const list = await request('/api/clipboard', { headers: { Cookie: room.cookie } });
  assert.deepEqual(list.json.clipboard.map((i) => i.text), ['second', 'first'], 'trimmed, newest first');

  const del = await request(`/api/clipboard/${first.json.item.id}`, { method: 'DELETE', headers: { Cookie: room.cookie } });
  assert.equal(del.status, 200);
  const missing = await request(`/api/clipboard/${first.json.item.id}`, { method: 'DELETE', headers: { Cookie: room.cookie } });
  assert.equal(missing.status, 404);

  const clear = await request('/api/clipboard', { method: 'DELETE', headers: { Cookie: room.cookie } });
  assert.equal(clear.status, 200);
  const empty = await request('/api/clipboard', { headers: { Cookie: room.cookie } });
  assert.equal(empty.json.clipboard.length, 0);
});

test('empty or missing text is 400', async () => {
  const room = await createRoom();
  assert.equal((await post(room, { text: '   ' })).status, 400);
  assert.equal((await post(room, {})).status, 400);
  assert.equal((await post(room, { text: 42 })).status, 400);
});

test('text is capped at 20000 chars and history at 50 items', async () => {
  const room = await createRoom();
  const long = await post(room, { text: 'x'.repeat(25000) });
  assert.equal(long.json.item.text.length, 20000);

  for (let i = 0; i < 55; i++) await post(room, { text: `n${i}` });
  const list = await request('/api/clipboard', { headers: { Cookie: room.cookie } });
  assert.equal(list.json.clipboard.length, 50);
  assert.equal(list.json.clipboard[0].text, 'n54');
});

test('clipboard is isolated per room', async () => {
  const a = await createRoom();
  const b = await createRoom();
  await post(a, { text: 'only in A' });
  const listB = await request('/api/clipboard', { headers: { Cookie: b.cookie } });
  assert.equal(listB.json.clipboard.length, 0);
});
