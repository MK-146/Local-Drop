const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { after, before } = require('node:test');
const { chromium, devices } = require('playwright-core');
const { PIN, startServer, tempDir, upload, request, lanIp, until } = require('../../scenarios/lib/server');

let browser;
before(async () => {
  const channel = process.env.UI_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome');
  browser = await chromium.launch({ channel });
});
const relays = [];
after(async () => {
  relays.forEach((r) => r.close());
  await browser?.close();
});

const skip = lanIp() ? false : 'no LAN address on this machine';

async function openPc(s) {
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(`${s.local.replace('127.0.0.1', 'localhost')}/`);
  await page.locator('#currentPinDisplay', { hasText: PIN }).waitFor();
  return page;
}

async function openPhone(s, base = s.lan) {
  const page = await (await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: true })).newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(`${base}/#pin=${PIN}`);
  await page.locator('#currentPinDisplay', { hasText: PIN }).waitFor();
  return page;
}

function file(dir, name, bytes) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 65));
  return p;
}

// A TCP relay whose connections can be cut, like a phone walking out of Wi-Fi range
async function flakyRelay(targetPort, host) {
  const sockets = new Set();
  let online = true;
  let bytesPerTick = Infinity;
  const server = net.createServer((c) => {
    if (!online) return c.destroy();
    const u = net.connect(targetPort, '127.0.0.1');
    for (const s of [c, u]) {
      sockets.add(s);
      s.on('error', () => {});
      s.on('close', () => { sockets.delete(s); c.destroy(); u.destroy(); });
    }
    u.pipe(c);
    c.on('data', (d) => {
      u.write(d);
      if (bytesPerTick !== Infinity) {
        c.pause();
        setTimeout(() => c.resume(), (d.length / bytesPerTick) * 100);
      }
    });
  });
  await new Promise((r) => server.listen(0, host, r));
  const relay = {
    url: `http://${host}:${server.address().port}`,
    slow(n) { bytesPerTick = n; },
    cut() { online = false; for (const s of sockets) s.destroy(); },
    restore() { online = true; },
    close() { online = false; for (const s of sockets) s.destroy(); server.close(); }
  };
  relays.push(relay);
  return relay;
}

test('PC and phone pair, send files both ways, and see them at once', { skip }, async () => {
  const s = await startServer();
  const dir = tempDir();
  const pc = await openPc(s);
  const phone = await openPhone(s);
  assert.ok(!phone.url().includes(PIN), 'PIN removed from the address bar');

  await phone.setInputFiles('#fileInput', [file(dir, 'a.txt', 10), file(dir, 'b.txt', 20), file(dir, 'c.jpg', 30)]);
  await pc.locator('.file-card').nth(2).waitFor();
  assert.deepEqual(fs.readdirSync(s.received).sort(), ['a.txt', 'b.txt', 'c.jpg']);

  await pc.setInputFiles('#fileInput', [file(dir, 'from-pc.txt', 40)]);
  const card = phone.locator('.file-card', { hasText: 'from-pc.txt' });
  await card.waitFor();
  const [download] = await Promise.all([phone.waitForEvent('download'), card.getByText('Save').click()]);
  assert.equal(fs.statSync(await download.path()).size, 40);
  assert.deepEqual([...pc.errors, ...phone.errors], []);
});

test('wrong PIN is explained; strangers are not offered a private room', { skip }, async () => {
  const s = await startServer();
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${s.lan}/`);
  await page.locator('#pinInput').fill('111111');
  await page.locator('#pinErrorMsg:not(.hidden)').waitFor();
  assert.equal(await page.locator('#createRoomLobbyBtn').isVisible(), false);
  await page.locator('#pinInput').fill(PIN);
  await page.locator('#pinLockModal').waitFor({ state: 'hidden' });
});

test('copy works on a phone over plain http', { skip }, async () => {
  const s = await startServer();
  const phone = await openPhone(s);
  assert.equal(await phone.evaluate(() => window.isSecureContext), false, 'test must run in the real phone situation');
  await request(`${s.local}/api/clipboard`, { method: 'POST', body: { text: 'OTP 482913', sender: 'PC' } });
  await phone.locator('[data-tab=tabClipboard]').click();
  await phone.locator('.copy-clip-btn').click();
  await phone.getByText('Copied to clipboard!').waitFor();
  await phone.locator('#clipboardInput').focus();
  await phone.keyboard.press('Control+V');
  assert.equal(await phone.locator('#clipboardInput').inputValue(), 'OTP 482913');
  await phone.locator('#pasteClipboardBtn').click();
  await phone.getByText('Press and hold').waitFor();
  assert.deepEqual(phone.errors, []);
});

test('Take Photo opens only the camera', { skip }, async () => {
  const s = await startServer();
  const phone = await openPhone(s);
  const choosers = [];
  phone.on('filechooser', (c) => choosers.push(c));
  await phone.locator('label[for=cameraInput]').click();
  await phone.waitForTimeout(500);
  assert.equal(choosers.length, 1);
  assert.equal(await choosers[0].element().getAttribute('id'), 'cameraInput');
});

test('Wi-Fi drops in the middle of sending: the upload recovers by itself', { skip, timeout: 90000 }, async () => {
  const s = await startServer();
  const relay = await flakyRelay(s.port, lanIp());
  const phone = await openPhone(s, relay.url);
  relay.slow(400 * 1024);
  await phone.setInputFiles('#fileInput', [file(tempDir(), 'holiday.mp4', 8 * 1024 * 1024)]);
  await phone.waitForFunction(() => parseInt(document.getElementById('progressPercent').textContent, 10) >= 20);
  relay.cut();
  await phone.waitForTimeout(1500);
  assert.deepEqual(fs.readdirSync(s.received).filter((n) => !n.endsWith('.part')), []);
  relay.slow(Infinity);
  relay.restore();
  assert.ok(await until(() => fs.existsSync(path.join(s.received, 'holiday.mp4')), 20000), 'file arrived after reconnect');
  await phone.locator('.file-card', { hasText: 'holiday.mp4' }).waitFor();
  assert.deepEqual(fs.readdirSync(s.received), ['holiday.mp4']);
});

test('things shared while the phone was away show up when it returns', { skip, timeout: 60000 }, async () => {
  const s = await startServer();
  const relay = await flakyRelay(s.port, lanIp());
  const phone = await openPhone(s, relay.url);
  relay.cut();
  await phone.getByText('Reconnecting...').waitFor();
  await upload(s.local, 'missed.txt', 'x');
  await request(`${s.local}/api/clipboard`, { method: 'POST', body: { text: 'missed note', sender: 'PC' } });
  relay.restore();
  await phone.locator('.file-card', { hasText: 'missed.txt' }).waitFor({ timeout: 10000 });
  assert.equal(await phone.locator('.clipboard-text').textContent(), 'missed note');
  await phone.getByText('Offline LAN').waitFor();
});

test('cancel stops sending and leaves nothing on the PC', { skip }, async () => {
  const s = await startServer();
  const relay = await flakyRelay(s.port, lanIp());
  const phone = await openPhone(s, relay.url);
  relay.slow(100 * 1024);
  const dir = tempDir();
  // Too big to fit in the system's network buffers, or the first file could arrive whole after Cancel
  await phone.setInputFiles('#fileInput', [file(dir, '1.bin', 60e6), file(dir, '2.bin', 6e6)]);
  await phone.waitForFunction(() => parseInt(document.getElementById('progressPercent').textContent, 10) >= 2);
  await phone.locator('#cancelUploadBtn').click();
  await phone.locator('#uploadProgressCard').waitFor({ state: 'hidden' });
  relay.slow(Infinity); // what is already on its way arrives at once
  assert.ok(await until(() => fs.readdirSync(s.received).length === 0));
});

test('a file over the limit is named, the others still arrive', async () => {
  const s = await startServer({ env: { MAX_FILE_SIZE_MB: '1' } });
  const dir = tempDir();
  const pc = await openPc(s);
  await pc.setInputFiles('#fileInput', [file(dir, 'big.iso', 2 * 1024 * 1024), file(dir, 'ok.txt', 5)]);
  await pc.getByText('1 of 2 sent').waitFor();
  assert.deepEqual(fs.readdirSync(s.received), ['ok.txt']);
  await pc.locator('.upload-errors li', { hasText: 'big.iso' }).waitFor();
});

test('a new PIN sends the phone back to the PIN screen', { skip }, async () => {
  const s = await startServer();
  const pc = await openPc(s);
  const phone = await openPhone(s);
  pc.on('dialog', (d) => d.accept());
  await pc.locator('#regenPinBtn').click();
  await phone.locator('#pinInput').waitFor({ state: 'visible' });
  const pin = (await request(`${s.local}/api/info`)).json.room.pin;
  await phone.locator('#pinInput').fill(pin);
  await phone.locator('#pinLockModal').waitFor({ state: 'hidden' });
});

test('a file name with HTML in it is shown as text', async () => {
  const s = await startServer();
  await request(`${s.local}/api/clipboard`, { method: 'POST', body: { text: '<img src=x onerror=window.hacked=1>', sender: '<b>x</b>' } });
  await upload(s.local, "&lt;img src=x onerror=window.hacked=1&gt;'.png", 'x');
  const pc = await openPc(s);
  await pc.locator('.file-card').waitFor();
  assert.equal(await pc.evaluate(() => window.hacked), undefined);
});
