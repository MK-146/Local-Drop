// Starts the real server binary in LAN mode on a free port, in its own temp folder.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const exe = process.platform === 'win32' ? '.exe' : '';
// LOCALDROP_SERVER=android runs the phone's server (Java) on this PC instead of the Rust one
const ANDROID = process.env.LOCALDROP_SERVER === 'android';
const BIN = ANDROID
  ? (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', `java${exe}`) : 'java')
  : process.env.LOCALDROP_SERVER_BIN || path.join(repoRoot, 'target', 'debug', `localdrop-server${exe}`);
const devDir = path.join(repoRoot, 'android', 'server', 'build', 'dev');
const ARGS = ANDROID ? ['-Xmx256m', '-cp', ['*', 'classes'].map((p) => path.join(devDir, p)).join(path.delimiter), 'com.localdrop.host.DevServer'] : [];
if (ANDROID && !fs.existsSync(devDir)) throw new Error(`${devDir} not found. In android/ run: ./gradlew :server:devServer`);
if (!ANDROID && !fs.existsSync(BIN)) throw new Error(`${BIN} not found. Run: cargo build -p localdrop-server`);

const PIN = '246810';
const running = new Set();
const tempDirs = [];
after(async () => {
  for (const s of [...running]) await s.stop();
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      // still held by a closing program; it is only a temp folder
    }
  }
});

function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'localdrop-scenario-'));
  tempDirs.push(d);
  return d;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// This machine's own LAN address: requests to it are not localhost, like a phone's.
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

async function startServer({ dir = tempDir(), port, env = {} } = {}) {
  const usePort = port || (await freePort());
  const root = path.join(dir, 'received');
  // The phone keeps each room in its own folder; the PC keeps the main room directly in Downloads/LocalDrop
  const received = ANDROID ? path.join(root, 'main') : root;
  fs.mkdirSync(received, { recursive: true });
  const child = spawn(BIN, ARGS, {
    env: {
      ...process.env,
      PORT: String(usePort),
      PIN,
      RECEIVED_DIR: root,
      WEB_UI_DIR: path.join(repoRoot, 'web-ui'),
      ...env
    },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  const exited = new Promise((r) => child.once('exit', r));
  const server = {
    dir,
    received,
    port: usePort,
    pid: child.pid,
    local: `http://127.0.0.1:${usePort}`,
    lan: lanIp() ? `http://${lanIp()}:${usePort}` : null,
    async stop() {
      running.delete(server);
      child.kill();
      await exited;
    }
  };
  running.add(server);
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const r = await request(`${server.local}/health`);
      if (r.status === 200) return server;
    } catch (e) {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error('server did not start');
    await sleep(50);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  const payload = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = { ...headers };
  if (payload) {
    h['Content-Type'] = h['Content-Type'] || 'application/json';
    h['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch (e) {
          // not JSON
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          raw,
          text: raw.toString('utf8'),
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

const BOUNDARY = '----LocalDropScenario';
function partHead(name) {
  return Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
}
const partTail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
const multipartType = `multipart/form-data; boundary=${BOUNDARY}`;

function upload(base, name, content, headers = {}) {
  return request(`${base}/api/upload`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': multipartType },
    body: Buffer.concat([partHead(name), Buffer.from(content), partTail])
  });
}

// Starts an upload, sends only `sendBytes` of `totalBytes`, and leaves it open.
function openPartialUpload(base, name, totalBytes, sendBytes, headers = {}) {
  const url = new URL(`${base}/api/upload`);
  const head = partHead(name);
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: 'POST',
        agent: false,
        headers: { ...headers, 'Content-Type': multipartType, 'Content-Length': head.length + totalBytes + partTail.length }
      },
      (res) => res.resume()
    );
    req.on('error', () => {});
    req.write(head);
    req.write(Buffer.alloc(sendBytes, 7), (e) => (e ? reject(e) : resolve(req)));
  });
}

async function pair(base, pin = PIN) {
  const r = await request(`${base}/api/auth/verify`, { method: 'POST', body: { roomId: 'main', pin } });
  if (r.status !== 200) throw new Error(`pairing failed: ${r.status} ${r.text}`);
  return r.cookie;
}

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(50);
  }
}

module.exports = {
  ANDROID, PIN, startServer, request, upload, openPartialUpload, pair, sleep, until, tempDir, lanIp,
  partHead, partTail, multipartType
};
