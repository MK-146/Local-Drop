// Runs the real Windows app (set LOCALDROP_APP to its .exe) and drives its window.
// Uses its own folders, so nothing of the user's is touched. LocalDrop must not be running.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { request, upload, openPartialUpload, pair, tempDir, until, sleep, lanIp } = require('../scenarios/lib/server');
const { chromium } = createRequire(path.join(__dirname, '../ui/package.json'))('playwright-core');

const APP = process.env.LOCALDROP_APP || path.resolve(__dirname, '../../target/release/localdrop-desktop.exe');
// A fresh debug port for every start: Windows keeps the last one busy for a while
let CDP = 9300 + (process.pid % 500);
const running = [];

function launch(dir) {
  CDP += 1;
  const child = spawn(APP, [], {
    env: {
      ...process.env,
      LOCALDROP_RECEIVED_DIR: path.join(dir, 'received'),
      LOCALDROP_DATA_DIR: path.join(dir, 'data'),
      WEBVIEW2_USER_DATA_FOLDER: path.join(dir, 'webview'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP}`
    },
    stdio: 'ignore'
  });
  child.done = new Promise((r) => child.once('exit', r));
  running.push(child);
  return child;
}
const close = (child) => execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'pipe' }); // like clicking X
test.after(() => running.forEach((c) => c.exitCode === null && c.kill()));

async function windowPage(app) {
  const answers = (port) => request(`http://127.0.0.1:${port}/json/version`).then(() => true, () => false);
  // The very first WebView2 start on a slow PC can take most of a minute
  const ok = await until(async () => app.exitCode !== null || (await answers(CDP)), 90000);
  if (!ok || app.exitCode !== null) {
    const processes = execFileSync('tasklist', { encoding: 'utf8' }).split(/\r?\n/).filter((l) => /localdrop|webview/i.test(l));
    assert.fail(`app window did not open; exit code: ${app.exitCode}, server on 5050: ${await answers(5050)}, processes:\n${processes.join('\n')}`);
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
  const page = await until(() => browser.contexts()[0]?.pages().find((p) => p.url().startsWith('http://localhost')), 10000);
  return { browser, page };
}

test('install to daily use: window, phone transfer, second start, quit guard, restart', { timeout: 300000 }, async () => {
  const dir = tempDir();
  const app = launch(dir);
  let { browser, page } = await windowPage(app);
  const base = `http://127.0.0.1:${new URL(page.url()).port}`;
  await page.locator('#currentPinDisplay', { hasText: /^\d{6}$/ }).waitFor();
  const pin = await page.locator('#currentPinDisplay').textContent();

  // A phone pairs and sends
  const lan = lanIp() ? base.replace('127.0.0.1', lanIp()) : base;
  const cookie = await pair(lan, pin);
  await upload(lan, 'from-phone.jpg', 'photo', { Cookie: cookie });
  await page.locator('.file-card', { hasText: 'from-phone.jpg' }).getByText('Show in folder').waitFor();
  assert.ok(fs.existsSync(path.join(dir, 'received', 'from-phone.jpg')));

  // Starting it again only brings the first one forward
  const second = launch(dir);
  assert.notEqual(await Promise.race([second.done, sleep(8000).then(() => 'still running')]), 'still running');

  // Closing during a transfer asks first
  const partial = await openPartialUpload(lan, 'big.mp4', 50e6, 5e6, { Cookie: cookie });
  await sleep(500);
  close(app);
  await sleep(1500);
  assert.equal(app.exitCode, null, 'still running while a file is being received');
  partial.destroy();
  await browser.close();
  app.kill();
  await app.done;

  // After a restart the phone is still paired
  const again = launch(dir);
  ({ browser, page } = await windowPage(again));
  await page.locator('#currentPinDisplay', { hasText: pin }).waitFor();
  const lan2 = lan.replace(/:\d+$/, `:${new URL(page.url()).port}`);
  assert.equal((await request(`${lan2}/api/files`, { headers: { Cookie: cookie } })).status, 200);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'received')).filter((n) => !n.endsWith('.part')), ['from-phone.jpg']);

  // With nothing running, closing just closes
  await browser.close();
  close(again);
  assert.notEqual(await Promise.race([again.done, sleep(8000).then(() => 'still running')]), 'still running');
});
