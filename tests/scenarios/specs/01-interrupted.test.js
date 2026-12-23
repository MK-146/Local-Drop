// Phones leave Wi-Fi, laptops sleep, apps get killed in the middle of a transfer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, request, upload, openPartialUpload, sleep, until } = require('../lib/server');

const MB = 1024 * 1024;
const names = async (s) => (await request(`${s.local}/api/files`)).json.files.map((f) => f.name);
const onDisk = (s) => fs.readdirSync(s.received).filter((n) => n !== '_rooms');

test('a file still being uploaded is not listed or downloadable', async () => {
  const s = await startServer();
  const req = await openPartialUpload(s.local, 'movie.mp4', 20 * MB, 9 * MB);
  await sleep(400);
  assert.deepEqual(await names(s), []);
  assert.equal((await request(`${s.local}/api/download/movie.mp4`)).status, 404);
  req.destroy();
});

test('connection lost mid-upload leaves nothing behind', async () => {
  const s = await startServer();
  const req = await openPartialUpload(s.local, 'movie.mp4', 20 * MB, 9 * MB);
  await sleep(300);
  req.destroy();
  await until(() => onDisk(s).length === 0);
  assert.deepEqual(onDisk(s), []);
  assert.deepEqual(await names(s), []);
});

test('server killed mid-upload: broken leftovers never show up and get cleaned', async () => {
  const s = await startServer();
  await openPartialUpload(s.local, 'movie.mp4', 20 * MB, 9 * MB);
  await sleep(300);
  await s.stop();
  // Pretend the crash was long ago, so it cannot be an upload that is still running
  for (const n of onDisk(s)) {
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    fs.utimesSync(path.join(s.received, n), old, old);
  }
  const again = await startServer({ dir: s.dir });
  assert.deepEqual(await names(again), []);
  assert.deepEqual(onDisk(again), []);
});

test('20 uploads of the same name at once all survive with their own content', async () => {
  const s = await startServer();
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => upload(s.local, 'IMG_0001.jpg', `photo-${i}`)));
  assert.ok(res.every((r) => r.status === 200));
  const list = await names(s);
  assert.equal(new Set(list).size, 20);
  const bodies = await Promise.all(list.map(async (n) => (await request(`${s.local}/api/download/${encodeURIComponent(n)}`)).text));
  assert.equal(new Set(bodies).size, 20);
});

test('a download that was cut off can be resumed with Range', async () => {
  const s = await startServer();
  const content = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
  await upload(s.local, 'data.bin', content);
  const url = `${s.local}/api/download/data.bin`;

  const full = await request(url);
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.ok(full.headers.etag);

  const rest = await request(url, { headers: { Range: 'bytes=1000-', 'If-Range': full.headers.etag } });
  assert.equal(rest.status, 206);
  assert.equal(rest.headers['content-range'], 'bytes 1000-4999/5000');
  assert.ok(rest.raw.equals(content.subarray(1000)));

  // iPhone Safari asks for the first two bytes before it plays any video
  const probe = await request(url, { headers: { Range: 'bytes=0-1' } });
  assert.equal(probe.status, 206);
  assert.equal(probe.headers['content-range'], 'bytes 0-1/5000');
  assert.equal(probe.raw.length, 2);

  const tail = await request(url, { headers: { Range: 'bytes=-500' } });
  assert.equal(tail.status, 206);
  assert.ok(tail.raw.equals(content.subarray(4500)));

  assert.equal((await request(url, { headers: { Range: 'bytes=9999-' } })).status, 416);
  const changed = await request(url, { headers: { Range: 'bytes=1000-', 'If-Range': '"other"' } });
  assert.equal(changed.status, 200, 'file changed since: send all of it');
  assert.equal(changed.raw.length, 5000);
});
