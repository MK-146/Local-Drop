const express = require('express');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const QRCode = require('qrcode');

const config = require('./config');
const { DEFAULT_ROOM_ID } = require('./rooms');
const {
  parseCookies,
  verifySessionToken,
  setSessionCookie,
  clearSessionCookie,
  isDirectLocalhost,
  getClientIp,
  checkPinWithRateLimit,
  isValidRoomId,
  sanitizeFilename,
  getSafeInlineMime,
  RateLimiter
} = require('./security');
const {
  formatBytes,
  getDirectorySizeBytes,
  getInFlightBytes,
  createUploadMiddleware,
  listRoomFiles
} = require('./storage');

function getNetworkAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        const isWiFiOrHotspot = /wi-fi|wireless|wlan|hotspot|ethernet/i.test(name);
        addresses.push({
          interface: name,
          ip: iface.address,
          isPreferred: isWiFiOrHotspot
        });
      }
    }
  }
  addresses.sort((a, b) => (b.isPreferred ? 1 : 0) - (a.isPreferred ? 1 : 0));
  return addresses;
}

function buildPublicOrigin(req) {
  if (config.publicUrl) return config.publicUrl;
  const host = req.get('host');
  const proto = req.headers['x-forwarded-proto']
    ? req.headers['x-forwarded-proto'].split(',')[0].trim()
    : req.protocol;
  return `${proto}://${host}`;
}

function createRouter({ roomManager, wsHub, rateLimiter, roomCreateLimiter }) {
  const router = express.Router();
  const upload = createUploadMiddleware();

  // Resolve and authorize room access via cookie, header, or trusted localhost
  function resolveAuthorizedRoom(req) {
    const requestedRoomId =
      req.query.room ||
      req.headers['x-room-id'] ||
      (req.body && req.body.roomId) ||
      null;

    // 1. Check signed HttpOnly cookie
    const cookies = parseCookies(req.headers.cookie || '');
    const cookiePayload = verifySessionToken(cookies[config.cookieName]);
    if (cookiePayload && cookiePayload.roomId) {
      const room = roomManager.getRoom(cookiePayload.roomId);
      if (room && cookiePayload.v === room.sessionVersion) {
        if (!requestedRoomId || requestedRoomId === room.id) {
          return { authorized: true, room, via: 'cookie' };
        }
      }
    }

    // 2. Check explicit header PIN (only header, never query string in production).
    // Shares the same brute-force bucket as /api/auth/verify and WebSocket auth.
    const headerPin = req.headers['x-session-pin'];
    if (headerPin) {
      const targetId = requestedRoomId || (!config.publicMode ? DEFAULT_ROOM_ID : null);
      const room = roomManager.getRoom(targetId);
      const check = checkPinWithRateLimit(rateLimiter, getClientIp(req), room, targetId, headerPin);
      if (check.ok) {
        return { authorized: true, room, via: 'header' };
      }
      if (check.limited) {
        return { authorized: false, room: null, rateLimited: true, retryAfterSec: check.retryAfterSec };
      }
    }

    // 3. Direct localhost bypass ONLY in local non-proxied mode
    if (isDirectLocalhost(req)) {
      const targetId = requestedRoomId || (!config.publicMode ? DEFAULT_ROOM_ID : null);
      const room = roomManager.getRoom(targetId);
      if (room) {
        return { authorized: true, room, via: 'localhost' };
      }
    }

    return { authorized: false, room: requestedRoomId ? roomManager.getRoom(requestedRoomId) : null };
  }

  function requireRoomAuth(req, res, next) {
    const result = resolveAuthorizedRoom(req);
    if (result.rateLimited) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        error: `Too many incorrect attempts. Try again in ${result.retryAfterSec}s.`
      });
    }
    if (!result.authorized || !result.room) {
      return res.status(401).json({
        error: 'Unauthorized: Valid Room & 6-Digit PIN required',
        needAuth: true,
        publicMode: config.publicMode
      });
    }
    req.room = result.room;
    req.authVia = result.via;
    roomManager.touchRoom(req.room);
    return next();
  }

  // Health Check
  router.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      mode: config.publicMode ? 'public' : 'local',
      uptimeSec: Math.round(process.uptime()),
      activeRooms: roomManager.getAllRooms().length
    });
  });

  // Public bootstrap config (safe metadata before auth)
  router.get('/api/bootstrap', (req, res) => {
    const auth = resolveAuthorizedRoom(req);
    res.json({
      publicMode: config.publicMode,
      defaultRoomId: config.publicMode ? null : DEFAULT_ROOM_ID,
      isAuthorized: auth.authorized,
      currentRoomId: auth.authorized && auth.room ? auth.room.id : null,
      limits: {
        maxFileSizeBytes: config.maxFileSizeBytes,
        maxTotalStorageBytes: config.maxTotalStorageBytes,
        fileTtlMinutes: Math.round(config.fileTtlMs / 60000)
      }
    });
  });

  // Create a brand new isolated room (works both on Offline LAN for Phone-to-Phone and Public Cloud)
  router.post('/api/rooms', (req, res) => {
    const ip = getClientIp(req);
    const limitCheck = roomCreateLimiter.check(`create:${ip}`);
    if (!limitCheck.allowed) {
      res.setHeader('Retry-After', String(limitCheck.retryAfterSec));
      return res.status(429).json({
        error: `Too many rooms created. Try again in ${limitCheck.retryAfterSec}s.`
      });
    }
    roomCreateLimiter.recordFailure(`create:${ip}`);

    const roomName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : undefined;
    const room = roomManager.createRoom({ name: roomName });
    setSessionCookie(res, req, room.id, room.sessionVersion);

    res.status(201).json({
      success: true,
      room: {
        id: room.id,
        name: room.name,
        pin: room.pin
      }
    });
  });

  // Verify Room + 6-Digit PIN and set HttpOnly session cookie
  router.post('/api/auth/verify', (req, res) => {
    const { roomId, pin } = req.body || {};
    const targetRoomId = (roomId || (!config.publicMode ? DEFAULT_ROOM_ID : '')).toString().trim().toLowerCase();

    if (!isValidRoomId(targetRoomId)) {
      return res.status(400).json({ success: false, error: 'Invalid Room Code format' });
    }

    const room = roomManager.getRoom(targetRoomId);
    const check = checkPinWithRateLimit(rateLimiter, getClientIp(req), room, targetRoomId, pin);
    if (check.limited) {
      res.setHeader('Retry-After', String(check.retryAfterSec));
      return res.status(429).json({
        success: false,
        error: `Too many incorrect attempts. Try again in ${check.retryAfterSec}s.`
      });
    }
    if (!check.ok) {
      return res.status(401).json({ success: false, error: 'Incorrect Room Code or 6-digit PIN' });
    }

    roomManager.touchRoom(room);
    setSessionCookie(res, req, room.id, room.sessionVersion);

    res.json({
      success: true,
      roomId: room.id,
      roomName: room.name,
      pin: room.pin
    });
  });

  // Leave / Logout from current room
  router.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(res, req);
    res.json({ success: true });
  });

  // Regenerate Room PIN (rotates sessionVersion and invalidates other clients)
  router.post('/api/auth/regenerate-pin', requireRoomAuth, (req, res) => {
    const newPin = roomManager.regeneratePin(req.room);
    wsHub.kickRoomClients(req.room.id);
    setSessionCookie(res, req, req.room.id, req.room.sessionVersion);

    res.json({
      success: true,
      roomId: req.room.id,
      pin: newPin
    });
  });

  // Room & Network Info + QR Code
  router.get('/api/info', requireRoomAuth, async (req, res) => {
    const room = req.room;
    const addresses = config.publicMode ? [] : getNetworkAddresses();
    const primaryIp = addresses.length > 0 ? addresses[0].ip : '127.0.0.1';

    let baseUrl;
    if (config.publicMode || !isDirectLocalhost(req)) {
      baseUrl = buildPublicOrigin(req);
    } else {
      baseUrl = `http://${primaryIp}:${config.port}`;
    }

    // Put PIN in URL fragment (#pin=...) so it is never sent to HTTP servers/logs in query strings
    const roomQuery = room.isDefault ? '' : `?room=${encodeURIComponent(room.id)}`;
    const pairUrl = `${baseUrl}/${roomQuery}#pin=${room.pin}`;
    const plainUrl = `${baseUrl}/${roomQuery}`;

    let qrCodeDataUrl = '';
    try {
      qrCodeDataUrl = await QRCode.toDataURL(pairUrl, {
        margin: 2,
        width: 280,
        color: { dark: '#0f172a', light: '#ffffff' }
      });
    } catch (err) {
      // ignore
    }

    res.json({
      hostname: config.publicMode ? 'Cloud Relay' : os.hostname(),
      publicMode: config.publicMode,
      isLocalHostClient: isDirectLocalhost(req),
      port: config.port,
      primaryIp,
      baseUrl,
      url: pairUrl,
      plainUrl,
      pairUrl,
      addresses,
      qrCodeDataUrl,
      room: {
        id: room.id,
        name: room.name,
        isDefault: room.isDefault,
        pin: room.pin
      },
      devices: roomManager.getDevicesList(room),
      activeClients: room.devices.size,
      saveDirectory: config.publicMode ? null : room.dir,
      limits: {
        maxFileSizeBytes: config.maxFileSizeBytes,
        maxTotalStorageBytes: config.maxTotalStorageBytes,
        fileTtlMinutes: Math.round(config.fileTtlMs / 60000)
      }
    });
  });

  // Local QR generator endpoint (replaces external api.qrserver.com so 100% offline!)
  router.get('/api/qr', requireRoomAuth, async (req, res) => {
    const ip = req.query.ip;
    const room = req.room;
    let baseUrl = buildPublicOrigin(req);

    if (ip && !config.publicMode) {
      const addresses = getNetworkAddresses();
      if (addresses.some((a) => a.ip === ip)) {
        baseUrl = `http://${ip}:${config.port}`;
      }
    }

    const roomQuery = room.isDefault ? '' : `?room=${encodeURIComponent(room.id)}`;
    const pairUrl = `${baseUrl}/${roomQuery}#pin=${room.pin}`;

    try {
      const qrCodeDataUrl = await QRCode.toDataURL(pairUrl, {
        margin: 2,
        width: 280,
        color: { dark: '#0f172a', light: '#ffffff' }
      });
      res.json({ qrCodeDataUrl, pairUrl });
    } catch (err) {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  // List files in current room
  router.get('/api/files', requireRoomAuth, (req, res) => {
    try {
      const files = listRoomFiles(req.room);
      res.json({ files });
    } catch (err) {
      res.status(500).json({ error: 'Failed to list files' });
    }
  });

  // Pre-check global storage quota before Multer streams files to disk
  function checkStorageQuota(req, res, next) {
    if (config.maxTotalStorageBytes <= 0) return next();
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    const currentUsage = getDirectorySizeBytes(config.receivedDir);
    if (currentUsage + getInFlightBytes() + contentLength > config.maxTotalStorageBytes) {
      return res.status(507).json({
        error: `Server storage limit (${formatBytes(config.maxTotalStorageBytes)}) reached. Delete old files or wait for auto-cleanup.`
      });
    }
    next();
  }

  // Upload files into current room (uses 4MB highWaterMark disk buffer)
  router.post('/api/upload', requireRoomAuth, checkStorageQuota, upload.array('files'), (req, res) => {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files were uploaded' });
    }

    const uploadedFiles = req.files.map((file) => {
      const ext = path.extname(file.filename).toLowerCase();
      return {
        name: file.filename,
        size: file.size,
        formattedSize: formatBytes(file.size),
        isImage: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(ext),
        isVideo: ['.mp4', '.webm', '.mkv', '.mov', '.avi'].includes(ext),
        isAudio: ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac'].includes(ext),
        modifiedAt: Date.now(),
        url: `/api/download/${encodeURIComponent(file.filename)}?room=${encodeURIComponent(req.room.id)}`
      };
    });

    wsHub.broadcastToRoom(req.room.id, 'files_received', { files: uploadedFiles });

    res.json({
      success: true,
      message: `Successfully uploaded ${uploadedFiles.length} file(s)`,
      files: uploadedFiles
    });
  });

  // Download or safe inline preview (blocks Stored XSS by restricting inline MIME types)
  router.get('/api/download/:filename', requireRoomAuth, (req, res) => {
    const filename = sanitizeFilename(req.params.filename);
    if (!filename) {
      return res.status(400).send('Invalid filename');
    }

    const filePath = path.join(req.room.dir, filename);
    if (!filePath.startsWith(req.room.dir) || !fs.existsSync(filePath)) {
      return res.status(404).send('File not found');
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return res.status(404).send('File not found');
    }

    const isInline = req.query.inline === 'true';
    const safeMime = getSafeInlineMime(filename);

    if (isInline && safeMime) {
      res.setHeader('Content-Type', safeMime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      return res.sendFile(filePath);
    }

    // Force attachment download for non-whitelisted types (including HTML/SVG) and regular Save
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
    });
    const readStream = fs.createReadStream(filePath, { highWaterMark: config.diskBufferSize });
    readStream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    readStream.pipe(res);
  });

  // Delete a file in current room
  router.delete('/api/files/:filename', requireRoomAuth, (req, res) => {
    const filename = sanitizeFilename(req.params.filename);
    if (!filename) {
      return res.status(400).json({ error: 'Invalid filename' });
    }

    const filePath = path.join(req.room.dir, filename);
    if (!filePath.startsWith(req.room.dir) || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File not found' });
    }

    try {
      fs.unlinkSync(filePath);
      wsHub.broadcastToRoom(req.room.id, 'file_deleted', { name: filename });
      res.json({ success: true, message: `Deleted ${filename}` });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete file' });
    }
  });

  // Open received folder in Windows Explorer (strictly direct localhost + local mode only)
  router.post('/api/open-folder', requireRoomAuth, (req, res) => {
    if (config.publicMode || !isDirectLocalhost(req)) {
      return res.status(403).json({ error: 'Folder opening is only permitted on the local host PC' });
    }

    exec(`explorer "${req.room.dir}"`, (err) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to open folder' });
      }
      res.json({ success: true });
    });
  });

  // Room-scoped Clipboard Endpoints
  router.get('/api/clipboard', requireRoomAuth, (req, res) => {
    res.json({ clipboard: req.room.clipboard });
  });

  router.post('/api/clipboard', requireRoomAuth, (req, res) => {
    const { text, sender } = req.body || {};
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Text content is required' });
    }

    const item = roomManager.addClipboardItem(req.room, {
      text: text.slice(0, 20000),
      sender: typeof sender === 'string' ? sender.slice(0, 40) : 'Unknown Device'
    });

    wsHub.broadcastToRoom(req.room.id, 'clipboard_update', { item });
    res.json({ success: true, item });
  });

  router.delete('/api/clipboard/:id', requireRoomAuth, (req, res) => {
    const deleted = roomManager.deleteClipboardItem(req.room, req.params.id);
    if (deleted) {
      wsHub.broadcastToRoom(req.room.id, 'clipboard_item_deleted', { id: req.params.id });
      res.json({ success: true, message: 'Clipboard item deleted' });
    } else {
      res.status(404).json({ error: 'Clipboard item not found' });
    }
  });

  router.delete('/api/clipboard', requireRoomAuth, (req, res) => {
    roomManager.clearClipboard(req.room);
    wsHub.broadcastToRoom(req.room.id, 'clipboard_cleared', {});
    res.json({ success: true, message: 'All clipboard items cleared' });
  });

  return router;
}

module.exports = {
  createRouter,
  getNetworkAddresses
};
