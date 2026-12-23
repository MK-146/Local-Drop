// Starts a LocalDrop server as a separate process with the test profile,
// runs the contract suite against it, then stops it.
// Usage: node run-server.js legacy-node | rust | android
// Uses only each server's command line and env vars: no imports from its code.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const PORT = Number(process.env.CONTRACT_PORT || 5099);
const repoRoot = path.resolve(__dirname, '..', '..');
const exe = process.platform === 'win32' ? '.exe' : '';
const SERVERS = {
  'legacy-node': { cmd: process.execPath, args: [path.join(repoRoot, 'legacy-node', 'server.js')] },
  // Build first: cargo build -p localdrop-server
  rust: { cmd: path.join(repoRoot, 'target', 'debug', `localdrop-server${exe}`), args: [] },
  // The phone's server on this PC. Build first, in android/: ./gradlew :server:devServer
  android: {
    cmd: process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', `java${exe}`) : 'java',
    args: ['-cp', ['*', 'classes'].map((p) => path.join(repoRoot, 'android', 'server', 'build', 'dev', p)).join(path.delimiter), 'com.localdrop.host.DevServer']
  }
};
const target = process.argv[2] || 'legacy-node';
const server = SERVERS[target];
if (!server) {
  console.error(`Unknown server "${target}". Use one of: ${Object.keys(SERVERS).join(', ')}`);
  process.exit(2);
}
if (path.isAbsolute(server.cmd) && !fs.existsSync(server.cmd)) {
  console.error(`${server.cmd} not found. For rust, run: cargo build -p localdrop-server`);
  process.exit(2);
}
const receivedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localdrop-contract-'));

// The test profile every server must be started with (see README.md)
const TEST_PROFILE = {
  PORT: String(PORT),
  PUBLIC_MODE: 'true',
  TRUST_PROXY: '1',
  PIN_RATE_LIMIT_MAX: '3',
  PIN_RATE_LIMIT_WINDOW_MS: '60000',
  ROOM_CREATE_RATE_LIMIT_MAX: '100000',
  MAX_FILE_SIZE_MB: '2',
  MAX_TOTAL_STORAGE_MB: '0',
  MAX_FILES_PER_UPLOAD: '50',
  FILE_TTL_MINUTES: '0',
  RECEIVED_DIR: receivedDir,
  WEB_UI_DIR: path.join(repoRoot, 'web-ui')
};

function waitForHealth(deadline) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      });
      req.on('error', retry);
    };
    const retry = () => {
      if (Date.now() > deadline) return reject(new Error('server did not become healthy'));
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

async function main() {
  const child = spawn(server.cmd, server.args, {
    env: { ...process.env, ...TEST_PROFILE },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  let exitCode = 1;
  try {
    await waitForHealth(Date.now() + 10000);
    exitCode = await new Promise((resolve) => {
      const tests = spawn(process.execPath, ['--test', '--test-concurrency=1', 'specs/*.test.js'], {
        cwd: __dirname,
        env: { ...process.env, LOCALDROP_URL: `http://127.0.0.1:${PORT}`, LOCALDROP_PIN_LIMIT: TEST_PROFILE.PIN_RATE_LIMIT_MAX },
        stdio: 'inherit'
      });
      tests.on('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    child.kill();
    fs.rmSync(receivedDir, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
