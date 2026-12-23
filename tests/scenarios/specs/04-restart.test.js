// Closing and reopening the app must not force every phone to pair again,
// and must not bring back access that was revoked.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { startServer, request, upload, pair, tempDir, lanIp } = require('../lib/server');

const skip = lanIp() ? false : 'no LAN address on this machine';
const persisted = (dir) => ({ dir, env: { PIN: '', STATE_FILE: path.join(dir, 'state.json') } });
const pinOf = async (s) => (await request(`${s.local}/api/info`)).json.room.pin;

test('PIN, files and paired phones survive a restart', { skip }, async () => {
  const dir = tempDir();
  let s = await startServer(persisted(dir));
  const pin = await pinOf(s);
  const cookie = await pair(s.lan, pin);
  await upload(s.lan, 'keep.txt', 'x', { Cookie: cookie });
  await s.stop();

  s = await startServer(persisted(dir));
  assert.equal(await pinOf(s), pin);
  const files = await request(`${s.lan}/api/files`, { headers: { Cookie: cookie } });
  assert.equal(files.status, 200, 'phone still paired');
  assert.deepEqual(files.json.files.map((f) => f.name), ['keep.txt']);
});

test('a phone locked out by a new PIN stays locked out after a restart', { skip }, async () => {
  const dir = tempDir();
  let s = await startServer(persisted(dir));
  const oldPin = await pinOf(s);
  const cookie = await pair(s.lan, oldPin);
  const newPin = (await request(`${s.local}/api/auth/regenerate-pin`, { method: 'POST' })).json.pin;
  await s.stop();

  s = await startServer(persisted(dir));
  assert.equal(await pinOf(s), newPin);
  assert.equal((await request(`${s.lan}/api/files`, { headers: { Cookie: cookie } })).status, 401);
});

test('a damaged state file does not stop the app from starting', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'state.json'), '{"pin": 12');
  const s = await startServer(persisted(dir));
  assert.match(await pinOf(s), /^\d{6}$/);
});
