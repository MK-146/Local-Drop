// Starts the legacy Node server as a separate process with the test profile,
// runs the contract suite against it, then stops it.
// Uses only the server's command line and env vars: no imports from its code.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const PORT = Number(process.env.CONTRACT_PORT || 5099);
const serverEntry = path.resolve(__dirname, '..', '..', 'legacy-node', 'server.js');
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
  RECEIVED_DIR: receivedDir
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
  const server = spawn(process.execPath, [serverEntry], {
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
    server.kill();
    fs.rmSync(receivedDir, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
