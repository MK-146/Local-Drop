// Names that are fine on a phone or a Mac but not on Windows, and the other way round.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, request, upload } = require('../lib/server');

const CASES = [
  'Screenshot 10:45:12.png',
  'what?.txt',
  'a<b>|c*.txt',
  'CON.txt',
  'aux',
  'trailing dot.',
  '.gitignore',
  '_rooms',
  '100% done & ready #1.pdf',
  "it's me.jpg",
  '👨‍👩‍👧 family.jpg',
  'résumé.pdf',
  'archive.tar.gz',
  'x'.repeat(300) + '.jpg',
  'फ'.repeat(120) + '.jpg',
  'no-extension'
];

for (const name of CASES) {
  test(`"${name.length > 40 ? name.slice(0, 20) + `… (${name.length} chars)` : name}" uploads, lists, downloads and deletes`, async () => {
    const s = await startServer();
    const up = await upload(s.local, name, 'hello');
    assert.equal(up.status, 200, up.text);
    const stored = up.json.files[0];
    const list = (await request(`${s.local}/api/files`)).json.files;
    assert.deepEqual(list.map((f) => f.name), [stored.name]);
    const down = await request(`${s.local}${list[0].url}`);
    assert.equal(down.status, 200);
    assert.equal(down.text, 'hello');
    const ext = name.length > 40 ? '.jpg' : '';
    assert.ok(stored.name.endsWith(ext));
    assert.equal((await request(`${s.local}/api/files/${encodeURIComponent(stored.name)}`, { method: 'DELETE' })).status, 200);
    assert.equal((await request(`${s.local}/api/files`)).json.files.length, 0);
  });
}

test('text-direction tricks cannot disguise an .exe as a picture', async () => {
  const s = await startServer();
  const up = await upload(s.local, 'photo\u202Egpj.exe', 'x');
  assert.equal(up.status, 200);
  assert.ok(!up.json.files[0].name.includes('\u202E'));
});

test('broken URL escapes and odd names never crash the server', async () => {
  const s = await startServer();
  for (const p of ['%', '%zz', '%00', '..%5c..%5cwindows%5cwin.ini', 'CON', 'x.txt:hidden', '%F0%28%8C%28']) {
    const r = await request(`${s.local}/api/download/${p}`);
    assert.ok(r.status >= 400 && r.status < 500, `${p} got ${r.status}`);
  }
  assert.equal((await request(`${s.local}/health`)).status, 200);
});
