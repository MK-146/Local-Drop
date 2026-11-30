const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');
const multer = require('multer');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 5050;
const RECEIVED_DIR = path.join(__dirname, 'received_files');

// Ensure storage directory exists
if (!fs.existsSync(RECEIVED_DIR)) {
  fs.mkdirSync(RECEIVED_DIR, { recursive: true });
}

// -------------------------------------------------------------
// Security: 6-Digit Session PIN & Auth Tokens
// -------------------------------------------------------------
function generateNewPin() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

let currentPin = process.env.PIN || generateNewPin();
const validTokens = new Set();

function isAuthorized(req) {
  const clientIp = req.socket.remoteAddress;
  const isLocalhost = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1';
  // Allow localhost directly so PC host doesn't need to manually enter PIN
  if (isLocalhost) return true;

  const pin = req.headers['x-session-pin'] || req.query.pin;
  if (pin && pin.toString().trim() === currentPin) return true;

  const token = req.headers['x-auth-token'] || req.query.token;
  if (token && validTokens.has(token)) return true;

  return false;
}

function requireAuth(req, res, next) {
  if (isAuthorized(req)) {
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized: 6-Digit Session PIN required', needAuth: true });
}

// In-memory shared clipboard history
let clipboardHistory = [];

// Helper: Format bytes to human readable string
function formatBytes(bytes, decimals = 2) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

// Helper: Resolve duplicate filename collisions
function getUniqueFilename(directory, originalName) {
  const safeName = path.basename(originalName);
  const ext = path.extname(safeName);
  const base = path.basename(safeName, ext);
  let counter = 1;
  let targetName = safeName;
  while (fs.existsSync(path.join(directory, targetName))) {
    targetName = `${base} (${counter})${ext}`;
    counter++;
  }
  return targetName;
}

// Helper: Get local network IPv4 addresses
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

// 4 MB High-Performance Disk Buffer (Default Node stream buffer is only 64 KB)
const DISK_BUFFER_SIZE = 4 * 1024 * 1024; // 4 MB

// Custom Multer Storage Engine with 4MB highWaterMark disk write buffer
function HighThroughputDiskStorage(opts) {
  this.getFilename = opts.filename;
  this.getDestination = opts.destination;
}

HighThroughputDiskStorage.prototype._handleFile = function _handleFile(req, file, cb) {
  this.getDestination(req, file, (err, destination) => {
    if (err) return cb(err);
    this.getFilename(req, file, (err, filename) => {
      if (err) return cb(err);
      const finalPath = path.join(destination, filename);
      // High-performance 4MB disk write buffer
      const outStream = fs.createWriteStream(finalPath, {
        highWaterMark: DISK_BUFFER_SIZE
      });

      file.stream.pipe(outStream);
      outStream.on('error', cb);
      outStream.on('finish', () => {
        cb(null, {
          destination,
          filename,
          path: finalPath,
          size: outStream.bytesWritten
        });
      });
    });
  });
};

HighThroughputDiskStorage.prototype._removeFile = function _removeFile(req, file, cb) {
  fs.unlink(file.path, cb);
};

// Multer Storage Configuration with 4MB highWaterMark buffer
const storage = new HighThroughputDiskStorage({
  destination: (req, file, cb) => {
    cb(null, RECEIVED_DIR);
  },
  filename: (req, file, cb) => {
    let originalName = file.originalname;
    try {
      originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    } catch (e) {
      // fallback
    }
    const safeName = getUniqueFilename(RECEIVED_DIR, originalName);
    cb(null, safeName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 * 1024 } // 100 GB limit
});

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// WebSocket Broadcast to authorized clients only
function broadcast(event, data) {
  const payload = JSON.stringify({ event, data, timestamp: Date.now() });
  wss.clients.forEach((client) => {
    if (client.readyState === 1 && client.isAuthorized) {
      client.send(payload);
    }
  });
}

// WebSocket Connection handling
wss.on('connection', (ws, req) => {
  const clientIp = req.socket.remoteAddress;
  const isLocalhost = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1';
  
  // Check if PIN or token was passed in query
  const urlObj = new URL(req.url, 'http://localhost');
  const queryPin = urlObj.searchParams.get('pin');
  const queryToken = urlObj.searchParams.get('token');

  if (isLocalhost || (queryPin && queryPin === currentPin) || (queryToken && validTokens.has(queryToken))) {
    ws.isAuthorized = true;
  } else {
    ws.isAuthorized = false;
  }

  // Count authorized clients
  const authedCount = Array.from(wss.clients).filter((c) => c.isAuthorized).length;
  broadcast('client_count', { count: authedCount });

  ws.on('close', () => {
    const remaining = Array.from(wss.clients).filter((c) => c.isAuthorized).length;
    broadcast('client_count', { count: remaining });
  });

  ws.on('message', (message) => {
    try {
      const parsed = JSON.parse(message);
      if (parsed.event === 'auth') {
        const { pin, token } = parsed.data || {};
        if ((pin && pin.toString().trim() === currentPin) || (token && validTokens.has(token))) {
          ws.isAuthorized = true;
          ws.send(JSON.stringify({ event: 'auth_success', pin: currentPin }));
          const currentAuthed = Array.from(wss.clients).filter((c) => c.isAuthorized).length;
          broadcast('client_count', { count: currentAuthed });
        } else {
          ws.send(JSON.stringify({ event: 'auth_failed', error: 'Invalid PIN' }));
        }
      } else if (parsed.event === 'ping') {
        ws.send(JSON.stringify({ event: 'pong' }));
      }
    } catch (e) {
      // Ignore
    }
  });
});

// -------------------------------------------------------------
// Authentication Endpoints
// -------------------------------------------------------------
app.post('/api/auth/verify', (req, res) => {
  const { pin } = req.body;
  if (!pin || pin.toString().trim() !== currentPin) {
    return res.status(401).json({ success: false, error: 'Incorrect 6-digit PIN' });
  }

  const token = crypto.randomUUID();
  validTokens.add(token);

  res.json({ success: true, token, pin: currentPin });
});

app.post('/api/auth/regenerate-pin', requireAuth, (req, res) => {
  currentPin = generateNewPin();
  validTokens.clear();
  
  const token = crypto.randomUUID();
  validTokens.add(token);

  // Broadcast to all clients that PIN has changed
  wss.clients.forEach((client) => {
    client.isAuthorized = false;
    if (client.readyState === 1) {
      client.send(JSON.stringify({ event: 'pin_changed' }));
    }
  });

  res.json({ success: true, pin: currentPin, token });
});

// API: Get network and server status
app.get('/api/info', async (req, res) => {
  const authed = isAuthorized(req);
  const clientIp = req.socket.remoteAddress;
  const isLocalhost = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1';

  const addresses = getNetworkAddresses();
  const primaryIp = addresses.length > 0 ? addresses[0].ip : '127.0.0.1';
  
  // Embed PIN in QR Code so scanning automatically unlocks the phone!
  const pairUrl = `http://${primaryIp}:${PORT}/?pin=${currentPin}`;
  const plainUrl = `http://${primaryIp}:${PORT}`;
  
  let qrCodeDataUrl = '';
  try {
    qrCodeDataUrl = await QRCode.toDataURL(pairUrl, {
      margin: 2,
      width: 280,
      color: { dark: '#0f172a', light: '#ffffff' }
    });
  } catch (err) {
    console.error('Failed to generate QR code', err);
  }

  res.json({
    hostname: os.hostname(),
    port: PORT,
    primaryIp,
    url: authed ? pairUrl : plainUrl,
    plainUrl,
    pairUrl,
    addresses,
    qrCodeDataUrl,
    activeClients: Array.from(wss.clients).filter((c) => c.isAuthorized).length,
    saveDirectory: RECEIVED_DIR,
    isAuthorized: authed,
    pin: isLocalhost || authed ? currentPin : null
  });
});

// API: List received files (Requires Auth)
app.get('/api/files', requireAuth, (req, res) => {
  try {
    const filenames = fs.readdirSync(RECEIVED_DIR);
    const files = filenames
      .filter((name) => !name.startsWith('.'))
      .map((name) => {
        const filePath = path.join(RECEIVED_DIR, name);
        try {
          const stats = fs.statSync(filePath);
          if (!stats.isFile()) return null;
          
          const ext = path.extname(name).toLowerCase();
          const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp'].includes(ext);
          const isVideo = ['.mp4', '.webm', '.mkv', '.mov', '.avi'].includes(ext);
          const isAudio = ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac'].includes(ext);
          const isPdf = ext === '.pdf';

          return {
            name,
            size: stats.size,
            formattedSize: formatBytes(stats.size),
            modifiedAt: stats.mtimeMs,
            isImage,
            isVideo,
            isAudio,
            isPdf,
            url: `/api/download/${encodeURIComponent(name)}`
          };
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.modifiedAt - a.modifiedAt);

    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list files: ' + err.message });
  }
});

// API: Upload files (Requires Auth)
app.post('/api/upload', requireAuth, upload.array('files'), (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No files were uploaded' });
  }

  const uploadedFiles = req.files.map((file) => {
    const ext = path.extname(file.filename).toLowerCase();
    return {
      name: file.filename,
      size: file.size,
      formattedSize: formatBytes(file.size),
      isImage: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp'].includes(ext),
      isVideo: ['.mp4', '.webm', '.mkv', '.mov', '.avi'].includes(ext),
      isAudio: ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac'].includes(ext),
      modifiedAt: Date.now(),
      url: `/api/download/${encodeURIComponent(file.filename)}`
    };
  });

  broadcast('files_received', { files: uploadedFiles });

  res.json({
    success: true,
    message: `Successfully uploaded ${uploadedFiles.length} file(s)`,
    files: uploadedFiles
  });
});

// API: Download or stream a file (Requires Auth)
app.get('/api/download/:filename', requireAuth, (req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(RECEIVED_DIR, filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send('File not found');
  }

  const isInline = req.query.inline === 'true';
  if (isInline) {
    res.sendFile(filePath);
  } else {
    // 4MB highWaterMark read stream for high throughput downloads
    const stat = fs.statSync(filePath);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`
    });
    const readStream = fs.createReadStream(filePath, { highWaterMark: DISK_BUFFER_SIZE });
    readStream.pipe(res);
  }
});

// API: Delete a file (Requires Auth)
app.delete('/api/files/:filename', requireAuth, (req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(RECEIVED_DIR, filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  try {
    fs.unlinkSync(filePath);
    broadcast('file_deleted', { name: filename });
    res.json({ success: true, message: `Deleted ${filename}` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete file: ' + err.message });
  }
});

// API: Open received folder in Windows Explorer (Localhost only)
app.post('/api/open-folder', (req, res) => {
  const clientIp = req.socket.remoteAddress;
  const isLocal = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1';

  if (!isLocal) {
    return res.status(403).json({ error: 'Folder opening is only permitted from the local PC' });
  }

  exec(`explorer "${RECEIVED_DIR}"`, (err) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to open folder: ' + err.message });
    }
    res.json({ success: true });
  });
});

// API: Shared Clipboard / Text Messages (Requires Auth)
app.get('/api/clipboard', requireAuth, (req, res) => {
  res.json({ clipboard: clipboardHistory });
});

app.post('/api/clipboard', requireAuth, (req, res) => {
  const { text, sender } = req.body;
  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Text content is required' });
  }

  const item = {
    id: 'clip_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
    text: text.trim(),
    sender: sender || 'Unknown Device',
    timestamp: Date.now()
  };

  clipboardHistory.unshift(item);
  if (clipboardHistory.length > 50) {
    clipboardHistory = clipboardHistory.slice(0, 50);
  }

  broadcast('clipboard_update', { item });
  res.json({ success: true, item });
});

// API: Delete specific clipboard item (Requires Auth)
app.delete('/api/clipboard/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const initialLength = clipboardHistory.length;
  clipboardHistory = clipboardHistory.filter((item) => item.id !== id);

  if (clipboardHistory.length < initialLength) {
    broadcast('clipboard_item_deleted', { id });
    res.json({ success: true, message: 'Clipboard item deleted' });
  } else {
    res.status(404).json({ error: 'Clipboard item not found' });
  }
});

// API: Clear all clipboard items (Requires Auth)
app.delete('/api/clipboard', requireAuth, (req, res) => {
  clipboardHistory = [];
  broadcast('clipboard_cleared', {});
  res.json({ success: true, message: 'All clipboard items cleared' });
});

// Start Server and display terminal info
server.listen(PORT, '0.0.0.0', async () => {
  const addresses = getNetworkAddresses();
  const primaryIp = addresses.length > 0 ? addresses[0].ip : '127.0.0.1';
  const autoPairUrl = `http://${primaryIp}:${PORT}/?pin=${currentPin}`;
  const localUrl = `http://localhost:${PORT}`;

  console.log('\n========================================================');
  console.log('   🚀 LocalDrop - Offline PC <-> Android File Transfer   ');
  console.log('========================================================');
  console.log(`📁 Files will be saved in: ${RECEIVED_DIR}`);
  console.log(`\n💻 On this Windows PC:     ${localUrl}`);
  console.log(`📱 On your Android Phone:   ${autoPairUrl}`);
  console.log(`\n🔒 Security 6-Digit PIN:   [  ${currentPin}  ]`);
  
  if (addresses.length > 1) {
    console.log('\nOther available network interfaces:');
    addresses.slice(1).forEach((addr) => {
      console.log(`   - ${addr.interface}: http://${addr.ip}:${PORT}/?pin=${currentPin}`);
    });
  }

  console.log('\n📱 Scan this QR code with your Android camera:');
  try {
    const qrTerminal = await QRCode.toString(autoPairUrl, { type: 'terminal', small: true });
    console.log(qrTerminal);
  } catch (e) {
    // ignore
  }

  console.log('💡 Note: QR code automatically includes the PIN for');
  console.log('   seamless 1-second camera pairing!');
  console.log('========================================================\n');
});
