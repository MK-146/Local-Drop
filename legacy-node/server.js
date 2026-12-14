const express = require('express');
const http = require('http');
const path = require('path');
const QRCode = require('qrcode');

const config = require('./src/config');
const { RoomManager, DEFAULT_ROOM_ID } = require('./src/rooms');
const { securityHeaders, RateLimiter } = require('./src/security');
const { startCleanupJob, formatBytes } = require('./src/storage');
const { setupWebSockets } = require('./src/ws');
const { createRouter, getNetworkAddresses } = require('./src/routes');

function createApp() {
  const app = express();
  const server = http.createServer(app);

  if (config.trustProxy > 0) {
    app.set('trust proxy', config.trustProxy);
  }

  const roomManager = new RoomManager();
  const rateLimiter = new RateLimiter({
    maxAttempts: config.pinRateLimitMax,
    windowMs: config.pinRateLimitWindowMs
  });
  const roomCreateLimiter = new RateLimiter({
    maxAttempts: config.roomCreateRateLimitMax,
    windowMs: config.roomCreateRateLimitWindowMs
  });
  const wsHub = setupWebSockets(server, roomManager, { rateLimiter });

  // Security headers & parsers
  app.use(securityHeaders);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(config.publicDir));

  // API & Health Routes
  app.use(createRouter({ roomManager, wsHub, rateLimiter, roomCreateLimiter }));

  // Clean shareable room URL fallback (/r/:roomId)
  app.get('/r/:roomId', (req, res) => {
    res.sendFile(path.join(config.publicDir, 'index.html'));
  });

  // Centralized JSON error handler (Multer limits, malformed JSON, etc.)
  app.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_TOTAL_STORAGE') {
      return res.status(507).json({ error: err.message });
    }
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: `File exceeds maximum allowed size (${formatBytes(config.maxFileSizeBytes)})`
      });
    }
    if (err && err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({
        error: `Too many files in one upload (max ${config.maxFilesPerUpload})`
      });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON request body' });
    }
    console.error('Unhandled server error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  // Background TTL & rate-limiter cleanup job
  const cleanupTimer = startCleanupJob(roomManager, {
    rateLimiters: [rateLimiter, roomCreateLimiter],
    onFileExpired: (roomId, name) => {
      wsHub.broadcastToRoom(roomId, 'file_deleted', { name });
    }
  });

  function shutdown() {
    clearInterval(cleanupTimer);
    wsHub.close();
    server.close();
  }

  return { app, server, roomManager, wsHub, shutdown };
}

if (require.main === module) {
  const { server, roomManager, shutdown } = createApp();

  server.listen(config.port, '0.0.0.0', async () => {
    console.log('\n========================================================');
    console.log(`   🚀 LocalDrop - ${config.publicMode ? 'Public Multi-Room Mode' : 'Offline LAN Mode'}   `);
    console.log('========================================================');

    if (config.publicMode) {
      console.log(`🌐 Listening on port: ${config.port}`);
      console.log(`🔒 Localhost bypass:  DISABLED (Public Mode)`);
      console.log(`📦 Max file size:     ${formatBytes(config.maxFileSizeBytes)}`);
      console.log(`⏳ File auto-delete:  ${Math.round(config.fileTtlMs / 60000)} minutes`);
      console.log('========================================================\n');
      return;
    }

    const defaultRoom = roomManager.getRoom(DEFAULT_ROOM_ID);
    const addresses = getNetworkAddresses();
    const primaryIp = addresses.length > 0 ? addresses[0].ip : '127.0.0.1';
    const autoPairUrl = `http://${primaryIp}:${config.port}/#pin=${defaultRoom.pin}`;
    const localUrl = `http://localhost:${config.port}`;

    console.log(`📁 Files saved in:         ${defaultRoom.dir}`);
    console.log(`\n💻 On this Windows PC:     ${localUrl}`);
    console.log(`📱 On your Android Phone:  ${autoPairUrl}`);
    console.log(`\n🔒 Security 6-Digit PIN:   [  ${defaultRoom.pin}  ]  (Room: ${defaultRoom.id})`);

    if (addresses.length > 1) {
      console.log('\nOther available network interfaces:');
      addresses.slice(1).forEach((addr) => {
        console.log(`   - ${addr.interface}: http://${addr.ip}:${config.port}/#pin=${defaultRoom.pin}`);
      });
    }

    console.log('\n📱 Scan this QR code with your Android camera:');
    try {
      const qrTerminal = await QRCode.toString(autoPairUrl, { type: 'terminal', small: true });
      console.log(qrTerminal);
    } catch (e) {
      // ignore
    }

    console.log('💡 Tip: For Phone-to-Phone transfer without PC, click');
    console.log('   "New / Switch Room" on Phone 1 and scan its QR on Phone 2.');
    console.log('========================================================\n');
  });

  process.on('SIGINT', () => {
    shutdown();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    shutdown();
    process.exit(0);
  });
}

module.exports = { createApp };
