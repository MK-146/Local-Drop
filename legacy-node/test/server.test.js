const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const WebSocket = require('ws');

function startServerWithEnv(envOverrides) {
  // Clear module cache so config/env changes apply cleanly per test suite
  const srcFiles = ['config.js', 'security.js', 'rooms.js', 'storage.js', 'ws.js', 'routes.js'];
  for (const file of srcFiles) {
    delete require.cache[require.resolve(path.join(__dirname, '..', 'src', file))];
  }
  delete require.cache[require.resolve(path.join(__dirname, '..', 'server.js'))];

  const savedEnv = { ...process.env };
  Object.assign(process.env, envOverrides);

  const { createApp } = require('../server');
  const instance = createApp();

  return new Promise((resolve) => {
    instance.server.listen(0, '127.0.0.1', () => {
      const addr = instance.server.address();
      resolve({
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        ...instance,
        stop: () =>
          new Promise((done) => {
            instance.shutdown();
            process.env = savedEnv;
            done();
          })
      });
    });
  });
}

function request(baseUrl, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload =
      body === null
        ? null
        : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

    const reqHeaders = { ...headers };
    if (payload && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload && !reqHeaders['Content-Length']) {
      reqHeaders['Content-Length'] = payload.length;
    }

    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (e) {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          raw,
          text,
          json,
          cookie: (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ')
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function buildMultipart(filename, contentBuffer) {
  const boundary = '----LocalDropTestBoundary' + Date.now();
  const header = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    boundary,
    body: Buffer.concat([header, contentBuffer, footer])
  };
}

test('Public Multi-Room Mode: Security, Isolation, Rate Limit, XSS, and Quotas', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localdrop-public-'));
  const srv = await startServerWithEnv({
    PUBLIC_MODE: 'true',
    LOCAL_DEV_TRUST: 'true', // should be forced false in PUBLIC_MODE
    TRUST_PROXY: '1',
    RECEIVED_DIR: tmpDir,
    MAX_FILE_SIZE_MB: '2',
    MAX_TOTAL_STORAGE_MB: '5',
    PIN_RATE_LIMIT_MAX: '3',
    PIN_RATE_LIMIT_WINDOW_MS: '60000'
  });

  t.after(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Health & bootstrap in public mode (127.0.0.1 must NOT auto-authorize!)
  const health = await request(srv.baseUrl, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.mode, 'public');

  const unauthedFiles = await request(srv.baseUrl, '/api/files');
  assert.equal(unauthedFiles.status, 401);

  // 2. Create two isolated rooms (Room A & Room B)
  const roomARes = await request(srv.baseUrl, '/api/rooms', { method: 'POST', body: {} });
  assert.equal(roomARes.status, 201);
  assert.ok(roomARes.cookie.includes('localdrop_session='));
  const roomA = roomARes.json.room;
  const cookieA = roomARes.cookie;

  const roomBRes = await request(srv.baseUrl, '/api/rooms', { method: 'POST', body: {} });
  assert.equal(roomBRes.status, 201);
  const roomB = roomBRes.json.room;
  const cookieB = roomBRes.cookie;
  assert.notEqual(roomA.id, roomB.id);

  // 3. Upload a file to Room A (and verify Room B cannot see or download it)
  const sampleContent = Buffer.from('Secret Room A payload 12345');
  const mpA = buildMultipart('secretA.txt', sampleContent);
  const uploadA = await request(srv.baseUrl, '/api/upload', {
    method: 'POST',
    headers: {
      Cookie: cookieA,
      'Content-Type': `multipart/form-data; boundary=${mpA.boundary}`
    },
    body: mpA.body
  });
  assert.equal(uploadA.status, 200);
  assert.equal(uploadA.json.files[0].name, 'secretA.txt');

  const filesA = await request(srv.baseUrl, '/api/files', { headers: { Cookie: cookieA } });
  assert.equal(filesA.json.files.length, 1);

  const filesB = await request(srv.baseUrl, '/api/files', { headers: { Cookie: cookieB } });
  assert.equal(filesB.json.files.length, 0);

  // Room B trying to download Room A's file directly with ?room=roomA must fail 401!
  const crossDownload = await request(srv.baseUrl, `/api/download/secretA.txt?room=${roomA.id}`, {
    headers: { Cookie: cookieB }
  });
  assert.equal(crossDownload.status, 401);

  // Room A downloads its own file intact
  const ownDownload = await request(srv.baseUrl, `/api/download/secretA.txt?room=${roomA.id}`, {
    headers: { Cookie: cookieA }
  });
  assert.equal(ownDownload.status, 200);
  assert.equal(ownDownload.raw.toString('utf8'), 'Secret Room A payload 12345');

  // 4. Stored XSS Protection: upload HTML file and request ?inline=true
  const xssHtml = Buffer.from('<script>alert("xss")</script>');
  const mpXss = buildMultipart('evil.html', xssHtml);
  await request(srv.baseUrl, '/api/upload', {
    method: 'POST',
    headers: {
      Cookie: cookieA,
      'Content-Type': `multipart/form-data; boundary=${mpXss.boundary}`
    },
    body: mpXss.body
  });

  const inlineHtmlRes = await request(srv.baseUrl, `/api/download/evil.html?room=${roomA.id}&inline=true`, {
    headers: { Cookie: cookieA }
  });
  assert.equal(inlineHtmlRes.status, 200);
  assert.equal(inlineHtmlRes.headers['x-content-type-options'], 'nosniff');
  assert.ok((inlineHtmlRes.headers['content-disposition'] || '').startsWith('attachment'));
  assert.equal(inlineHtmlRes.headers['content-type'], 'application/octet-stream');

  // Safe image inline preview works with sandbox CSP
  const mpPng = buildMultipart('pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await request(srv.baseUrl, '/api/upload', {
    method: 'POST',
    headers: {
      Cookie: cookieA,
      'Content-Type': `multipart/form-data; boundary=${mpPng.boundary}`
    },
    body: mpPng.body
  });
  const inlinePngRes = await request(srv.baseUrl, `/api/download/pic.png?room=${roomA.id}&inline=true`, {
    headers: { Cookie: cookieA }
  });
  assert.equal(inlinePngRes.status, 200);
  assert.equal(inlinePngRes.headers['content-type'], 'image/png');
  assert.ok((inlinePngRes.headers['content-security-policy'] || '').includes('sandbox'));

  // 5. Enforce file size limit (MAX_FILE_SIZE_MB = 2)
  const bigBuf = Buffer.alloc(3 * 1024 * 1024, 0x61);
  const mpBig = buildMultipart('too_big.bin', bigBuf);
  const bigRes = await request(srv.baseUrl, '/api/upload', {
    method: 'POST',
    headers: {
      Cookie: cookieA,
      'Content-Type': `multipart/form-data; boundary=${mpBig.boundary}`
    },
    body: mpBig.body
  });
  assert.equal(bigRes.status, 413);

  // 6. Rate limit brute-force PIN verification
  for (let i = 0; i < 3; i++) {
    const bad = await request(srv.baseUrl, '/api/auth/verify', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.99' },
      body: { roomId: roomA.id, pin: '000000' }
    });
    assert.equal(bad.status, 401);
  }
  const lockedOut = await request(srv.baseUrl, '/api/auth/verify', {
    method: 'POST',
    headers: { 'X-Forwarded-For': '203.0.113.99' },
    body: { roomId: roomA.id, pin: roomA.pin }
  });
  assert.equal(lockedOut.status, 429);

  // 7. Phone-to-Phone pairing in Room A & PIN regeneration invalidating old cookie
  const phone2Auth = await request(srv.baseUrl, '/api/auth/verify', {
    method: 'POST',
    headers: { 'X-Forwarded-For': '203.0.113.50' },
    body: { roomId: roomA.id, pin: roomA.pin }
  });
  assert.equal(phone2Auth.status, 200);
  const phone2Cookie = phone2Auth.cookie;

  // Phone 2 regenerates PIN -> Phone 1's old cookieA becomes invalid!
  const regen = await request(srv.baseUrl, '/api/auth/regenerate-pin', {
    method: 'POST',
    headers: { Cookie: phone2Cookie }
  });
  assert.equal(regen.status, 200);
  const newPhone2Cookie = regen.cookie;

  const oldCookieCheck = await request(srv.baseUrl, '/api/files', { headers: { Cookie: cookieA } });
  assert.equal(oldCookieCheck.status, 401);

  const newCookieCheck = await request(srv.baseUrl, '/api/files', { headers: { Cookie: newPhone2Cookie } });
  assert.equal(newCookieCheck.status, 200);

  // 8. Clipboard isolation & deletion
  const clipAdd = await request(srv.baseUrl, '/api/clipboard', {
    method: 'POST',
    headers: { Cookie: newPhone2Cookie },
    body: { text: 'Phone-to-Phone snippet', sender: 'Android Phone #1' }
  });
  assert.equal(clipAdd.status, 200);

  const clipB = await request(srv.baseUrl, '/api/clipboard', { headers: { Cookie: cookieB } });
  assert.equal(clipB.json.clipboard.length, 0);

  const clipDel = await request(srv.baseUrl, `/api/clipboard/${clipAdd.json.item.id}`, {
    method: 'DELETE',
    headers: { Cookie: newPhone2Cookie }
  });
  assert.equal(clipDel.status, 200);

  // 9. WebSocket Origin validation & room-scoped broadcast
  // 9a. Cross-origin WebSocket connection must be rejected (403)
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const evilWs = new WebSocket(`ws://127.0.0.1:${srv.port}/?room=${roomA.id}`, {
          headers: {
            Cookie: newPhone2Cookie,
            Origin: 'https://evil-site.com'
          }
        });
        evilWs.once('open', () => {
          evilWs.close();
          resolve('opened');
        });
        evilWs.once('unexpected-response', (req, res) => {
          reject(new Error(`Rejected:${res.statusCode}`));
        });
        evilWs.once('error', reject);
      }),
    /Rejected:403/
  );

  // 9b. Same-origin WebSocket connection succeeds & updates room devices
  const ws1 = new WebSocket(`ws://127.0.0.1:${srv.port}/?room=${roomA.id}`, {
    headers: {
      Cookie: newPhone2Cookie,
      Origin: `http://127.0.0.1:${srv.port}`
    }
  });
  await new Promise((r) => ws1.once('open', r));

  const receivedDevicePromise = new Promise((resolve) => {
    ws1.on('message', (msg) => {
      const parsed = JSON.parse(msg.toString());
      if (parsed.event === 'room_devices' && parsed.data.devices.some((d) => d.name === 'Galaxy S24')) {
        resolve(parsed.data);
      }
    });
  });

  ws1.send(JSON.stringify({
    event: 'set_device',
    data: { deviceName: 'Galaxy S24', deviceType: 'phone' }
  }));

  const deviceUpdate = await receivedDevicePromise;
  assert.equal(deviceUpdate.count, 1);
  ws1.close();

  // 10. Streaming storage quota enforcement without Content-Length (MAX_TOTAL_STORAGE_MB = 5)
  // Upload 3 valid 1.8 MB files = 5.4 MB > 5 MB limit across multiple files without Content-Length
  const chunk18 = Buffer.alloc(1800 * 1024, 0x42);
  const boundaryStream = '----StreamQuotaBoundary';
  const streamRes = await new Promise((resolve, reject) => {
    const req = http.request(
      new URL('/api/upload', srv.baseUrl),
      {
        method: 'POST',
        headers: {
          Cookie: newPhone2Cookie,
          'Content-Type': `multipart/form-data; boundary=${boundaryStream}`
        }
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    for (let i = 1; i <= 3; i++) {
      req.write(
        Buffer.from(
          `--${boundaryStream}\r\nContent-Disposition: form-data; name="files"; filename="chunk_${i}.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`
        )
      );
      req.write(chunk18);
      req.write(Buffer.from('\r\n'));
    }
    req.end(Buffer.from(`--${boundaryStream}--\r\n`));
  });
  assert.equal(streamRes.status, 507);
});

test('Offline LAN Mode: Proxy X-Forwarded-For does NOT bypass PIN, direct localhost works', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localdrop-lan-'));
  const srv = await startServerWithEnv({
    PUBLIC_MODE: 'false',
    LOCAL_DEV_TRUST: 'true',
    TRUST_PROXY: '0',
    PIN: '246810',
    RECEIVED_DIR: tmpDir,
    MAX_FILE_SIZE_MB: '0',
    MAX_TOTAL_STORAGE_MB: '0',
    FILE_TTL_MINUTES: '0'
  });

  t.after(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Direct localhost (PC host) works cleanly
  const directBoot = await request(srv.baseUrl, '/api/bootstrap');
  assert.equal(directBoot.status, 200);
  assert.equal(directBoot.json.publicMode, false);
  assert.equal(directBoot.json.isAuthorized, true);
  assert.equal(directBoot.json.currentRoomId, 'main');

  // Request coming from 127.0.0.1 WITH X-Forwarded-For (simulating tunnel/proxy) MUST be blocked!
  const proxiedAttempt = await request(srv.baseUrl, '/api/files', {
    headers: { 'X-Forwarded-For': '198.51.100.22' }
  });
  assert.equal(proxiedAttempt.status, 401);

  // Proxied client can unlock with PIN
  const unlock = await request(srv.baseUrl, '/api/auth/verify', {
    method: 'POST',
    headers: { 'X-Forwarded-For': '198.51.100.22' },
    body: { roomId: 'main', pin: '246810' }
  });
  assert.equal(unlock.status, 200);

  // 4MB highWaterMark upload & download integrity check (5MB binary payload)
  const fiveMb = Buffer.alloc(5 * 1024 * 1024, 0x5a);
  const mp5 = buildMultipart('video_sample.bin', fiveMb);
  const upRes = await request(srv.baseUrl, '/api/upload', {
    method: 'POST',
    headers: {
      Cookie: unlock.cookie,
      'Content-Type': `multipart/form-data; boundary=${mp5.boundary}`
    },
    body: mp5.body
  });
  assert.equal(upRes.status, 200);
  assert.equal(upRes.json.files[0].size, fiveMb.length);

  const downRes = await request(srv.baseUrl, '/api/download/video_sample.bin?room=main', {
    headers: { Cookie: unlock.cookie }
  });
  assert.equal(downRes.status, 200);
  assert.equal(downRes.raw.length, fiveMb.length);
  assert.ok(downRes.raw.equals(fiveMb));
});
