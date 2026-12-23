const test = require('node:test');
const assert = require('node:assert/strict');
const { request } = require('../lib/client');

test('GET /health reports ok and public mode (test profile)', async () => {
  const res = await request('/health');
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'ok');
  assert.equal(res.json.mode, 'public', 'contract tests expect the server in the test profile (PUBLIC_MODE=true)');
  assert.equal(typeof res.json.uptimeSec, 'number');
  assert.equal(typeof res.json.activeRooms, 'number');
});

test('GET /api/bootstrap without auth is not authorized and has no default room', async () => {
  const res = await request('/api/bootstrap');
  assert.equal(res.status, 200);
  assert.equal(res.json.publicMode, true);
  assert.equal(res.json.isAuthorized, false);
  assert.equal(res.json.currentRoomId, null);
  assert.equal(res.json.defaultRoomId, null);
  assert.equal(typeof res.json.limits.maxFileSizeBytes, 'number');
});

test('security headers are present on every response', async () => {
  for (const path of ['/health', '/api/bootstrap', '/']) {
    const res = await request(path);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', path);
    assert.equal(res.headers['x-frame-options'], 'DENY', path);
    assert.equal(res.headers['referrer-policy'], 'no-referrer', path);
    assert.ok(res.headers['content-security-policy'], `${path} has CSP`);
  }
});

test('room endpoints refuse requests without auth (401 + needAuth)', async () => {
  const paths = ['/api/info', '/api/files', '/api/clipboard', '/api/download/x.txt'];
  for (const path of paths) {
    const res = await request(path);
    assert.equal(res.status, 401, path);
  }
  const files = await request('/api/files');
  assert.equal(files.json.needAuth, true);
});

test('web UI is served at / and /r/:roomId', async () => {
  const root = await request('/');
  assert.equal(root.status, 200);
  assert.match(root.headers['content-type'], /text\/html/);
  const shared = await request('/r/abcdef');
  assert.equal(shared.status, 200);
  assert.match(shared.headers['content-type'], /text\/html/);
});

test('malformed JSON body gives 400 JSON error', async () => {
  const res = await request('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json'
  });
  assert.equal(res.status, 400);
  assert.ok(res.json && res.json.error);
});
