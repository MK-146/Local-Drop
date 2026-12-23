// Test profile sets MAX_FILE_SIZE_MB=2.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { request, upload, createRoom } = require('../lib/client');

test('upload, list and download a binary file byte-for-byte', async () => {
  const room = await createRoom();
  const content = crypto.randomBytes(512 * 1024);

  const up = await upload(room.cookie, [{ name: 'photo.jpg', content }]);
  assert.equal(up.status, 200);
  assert.equal(up.json.success, true);
  assert.equal(up.json.files.length, 1);
  const f = up.json.files[0];
  assert.equal(f.name, 'photo.jpg');
  assert.equal(f.size, content.length);
  assert.equal(f.isImage, true);
  assert.equal(f.url, `/api/download/photo.jpg?room=${room.id}`);

  const list = await request('/api/files', { headers: { Cookie: room.cookie } });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.files.map((x) => x.name), ['photo.jpg']);
  assert.equal(list.json.files[0].isPdf, false);

  const down = await request(f.url, { headers: { Cookie: room.cookie } });
  assert.equal(down.status, 200);
  assert.equal(down.headers['content-type'], 'application/octet-stream');
  assert.match(down.headers['content-disposition'], /^attachment; filename\*=UTF-8''photo\.jpg$/);
  assert.equal(Number(down.headers['content-length']), content.length);
  assert.ok(down.raw.equals(content));
});

test('several files in one upload', async () => {
  const room = await createRoom();
  const up = await upload(room.cookie, [
    { name: 'a.txt', content: 'A' },
    { name: 'b.txt', content: 'B' },
    { name: 'c.txt', content: 'C' }
  ]);
  assert.equal(up.status, 200);
  assert.deepEqual(up.json.files.map((f) => f.name).sort(), ['a.txt', 'b.txt', 'c.txt']);
});

test('name collision renames to "name (1).ext"', async () => {
  const room = await createRoom();
  await upload(room.cookie, [{ name: 'report.pdf', content: 'v1' }]);
  const second = await upload(room.cookie, [{ name: 'report.pdf', content: 'v2' }]);
  assert.equal(second.json.files[0].name, 'report (1).pdf');

  const v1 = await request(`/api/download/report.pdf?room=${room.id}`, { headers: { Cookie: room.cookie } });
  assert.equal(v1.text, 'v1', 'original not overwritten');
});

test('UTF-8 filenames survive upload and download', async () => {
  const room = await createRoom();
  const name = 'फोटो 写真.txt';
  const up = await upload(room.cookie, [{ name, content: 'hi' }]);
  assert.equal(up.json.files[0].name, name);
  const down = await request(`/api/download/${encodeURIComponent(name)}?room=${room.id}`, { headers: { Cookie: room.cookie } });
  assert.equal(down.status, 200);
  assert.equal(down.text, 'hi');
});

test('path traversal in upload name is reduced to the base name', async () => {
  const room = await createRoom();
  const up = await upload(room.cookie, [{ name: '../../evil.txt', content: 'x' }]);
  assert.equal(up.status, 200);
  assert.equal(up.json.files[0].name, 'evil.txt');
});

test('download of a missing file is 404; traversal is 400 or 404', async () => {
  const room = await createRoom();
  const missing = await request(`/api/download/nope.txt?room=${room.id}`, { headers: { Cookie: room.cookie } });
  assert.equal(missing.status, 404);
  const trav = await request(`/api/download/..%2F..%2Fsecret?room=${room.id}`, { headers: { Cookie: room.cookie } });
  assert.ok([400, 404].includes(trav.status), `got ${trav.status}`);
});

test('inline preview: HTML is forced to attachment, PNG is inline with sandbox CSP', async () => {
  const room = await createRoom();
  await upload(room.cookie, [
    { name: 'evil.html', content: '<script>alert(1)</script>' },
    { name: 'evil.svg', content: '<svg onload="alert(1)"/>' },
    { name: 'pic.png', content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
  ]);

  for (const name of ['evil.html', 'evil.svg']) {
    const res = await request(`/api/download/${name}?room=${room.id}&inline=true`, { headers: { Cookie: room.cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/octet-stream', name);
    assert.match(res.headers['content-disposition'], /^attachment/, name);
  }

  const png = await request(`/api/download/pic.png?room=${room.id}&inline=true`, { headers: { Cookie: room.cookie } });
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-type'], 'image/png');
  assert.match(png.headers['content-security-policy'], /sandbox/);
});

test('file over MAX_FILE_SIZE_MB is refused with 413', async () => {
  const room = await createRoom();
  const res = await upload(room.cookie, [{ name: 'big.bin', content: Buffer.alloc(3 * 1024 * 1024, 1) }]);
  assert.equal(res.status, 413);
  const list = await request('/api/files', { headers: { Cookie: room.cookie } });
  assert.equal(list.json.files.length, 0, 'partial file removed');
});

test('upload with no files is 400', async () => {
  const room = await createRoom();
  const res = await upload(room.cookie, []);
  assert.equal(res.status, 400);
});

test('delete a file; deleting again is 404', async () => {
  const room = await createRoom();
  await upload(room.cookie, [{ name: 'tmp.txt', content: 'x' }]);
  const del = await request('/api/files/tmp.txt', { method: 'DELETE', headers: { Cookie: room.cookie } });
  assert.equal(del.status, 200);
  assert.equal(del.json.success, true);
  const again = await request('/api/files/tmp.txt', { method: 'DELETE', headers: { Cookie: room.cookie } });
  assert.equal(again.status, 404);
});

test('rooms are isolated: room B cannot list, download or delete room A files', async () => {
  const a = await createRoom();
  const b = await createRoom();
  await upload(a.cookie, [{ name: 'secret.txt', content: 'only A' }]);

  const listB = await request('/api/files', { headers: { Cookie: b.cookie } });
  assert.equal(listB.json.files.length, 0);

  const crossDown = await request(`/api/download/secret.txt?room=${a.id}`, { headers: { Cookie: b.cookie } });
  assert.equal(crossDown.status, 401);

  const ownRoomDown = await request('/api/download/secret.txt', { headers: { Cookie: b.cookie } });
  assert.equal(ownRoomDown.status, 404, 'B looking in its own room finds nothing');

  const crossDel = await request(`/api/files/secret.txt?room=${a.id}`, { method: 'DELETE', headers: { Cookie: b.cookie } });
  assert.equal(crossDel.status, 401);
});

test('open-folder is refused for remote / public-mode clients', async () => {
  const room = await createRoom();
  const res = await request('/api/open-folder', { method: 'POST', headers: { Cookie: room.cookie } });
  assert.equal(res.status, 403);
});
