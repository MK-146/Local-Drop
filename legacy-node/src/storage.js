const fs = require('fs');
const path = require('path');
const multer = require('multer');
const config = require('./config');
const { sanitizeFilename } = require('./security');

function formatBytes(bytes, decimals = 2) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

function getUniqueFilename(directory, originalName) {
  const safeName = sanitizeFilename(originalName) || `file_${Date.now()}`;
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

// Recursively compute total bytes inside receivedDir for global storage quota enforcement
function getDirectorySizeBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) {
        total += getDirectorySizeBytes(fullPath);
      } else if (entry.isFile()) {
        total += fs.statSync(fullPath).size;
      }
    } catch (e) {
      // ignore transient files
    }
  }
  return total;
}

// Track bytes currently streaming in-flight across all concurrent uploads
let inFlightBytes = 0;

function getInFlightBytes() {
  return inFlightBytes;
}

// Custom Multer Storage Engine with 4MB highWaterMark disk write buffer + abort & quota protection
function HighThroughputDiskStorage(opts) {
  this.getFilename = opts.filename;
  this.getDestination = opts.destination;
}

HighThroughputDiskStorage.prototype._handleFile = function _handleFile(req, file, cb) {
  this.getDestination(req, file, (err, destination) => {
    if (err) return cb(err);
    this.getFilename(req, file, (err, filename) => {
      if (err) return cb(err);

      const maxTotal = config.maxTotalStorageBytes;
      let baseUsage = 0;
      if (maxTotal > 0) {
        if (typeof req._baseStorageUsage !== 'number') {
          req._baseStorageUsage = getDirectorySizeBytes(config.receivedDir);
        }
        baseUsage = req._baseStorageUsage;
        if (baseUsage + inFlightBytes >= maxTotal) {
          file.stream.resume();
          const quotaErr = new Error(
            `Server storage limit (${formatBytes(maxTotal)}) reached. Delete old files or wait for auto-cleanup.`
          );
          quotaErr.code = 'LIMIT_TOTAL_STORAGE';
          return cb(quotaErr);
        }
      }

      const finalPath = path.join(destination, filename);
      const outStream = fs.createWriteStream(finalPath, {
        highWaterMark: config.diskBufferSize
      });

      let finished = false;
      let aborted = false;
      let callbackCalled = false;
      let fileInFlight = 0;
      let released = false;

      const releaseInFlight = () => {
        if (!released) {
          released = true;
          inFlightBytes = Math.max(0, inFlightBytes - fileInFlight);
          fileInFlight = 0;
        }
      };

      const done = (error, info) => {
        if (callbackCalled) return;
        callbackCalled = true;
        cb(error, info);
      };

      const cleanupPartial = () => {
        if (finished || aborted) return;
        aborted = true;
        releaseInFlight();
        file.stream.unpipe(outStream);
        file.stream.resume();
        outStream.destroy();
        fs.unlink(finalPath, () => {});
      };

      file.stream.on('data', (chunk) => {
        if (aborted || finished) return;
        fileInFlight += chunk.length;
        inFlightBytes += chunk.length;

        if (maxTotal > 0 && baseUsage + inFlightBytes > maxTotal) {
          cleanupPartial();
          req.removeListener('aborted', cleanupPartial);
          const quotaErr = new Error(
            `Server storage limit (${formatBytes(maxTotal)}) reached. Delete old files or wait for auto-cleanup.`
          );
          quotaErr.code = 'LIMIT_TOTAL_STORAGE';
          done(quotaErr);
        }
      });

      req.on('aborted', cleanupPartial);

      outStream.on('error', (streamErr) => {
        req.removeListener('aborted', cleanupPartial);
        releaseInFlight();
        if (!finished && !aborted) {
          fs.unlink(finalPath, () => {});
          done(streamErr);
        }
      });

      file.stream.on('error', (readErr) => {
        req.removeListener('aborted', cleanupPartial);
        cleanupPartial();
        done(readErr);
      });

      outStream.on('finish', () => {
        req.removeListener('aborted', cleanupPartial);
        if (aborted) return;
        finished = true;
        if (maxTotal > 0 && typeof req._baseStorageUsage === 'number') {
          req._baseStorageUsage += outStream.bytesWritten;
        }
        releaseInFlight();
        done(null, {
          destination,
          filename,
          path: finalPath,
          size: outStream.bytesWritten
        });
      });

      file.stream.pipe(outStream);
    });
  });
};

HighThroughputDiskStorage.prototype._removeFile = function _removeFile(req, file, cb) {
  fs.unlink(file.path, cb);
};

function createUploadMiddleware() {
  const storage = new HighThroughputDiskStorage({
    destination: (req, file, cb) => {
      if (!req.room) {
        return cb(new Error('Room context missing'));
      }
      if (!fs.existsSync(req.room.dir)) {
        fs.mkdirSync(req.room.dir, { recursive: true });
      }
      cb(null, req.room.dir);
    },
    filename: (req, file, cb) => {
      let originalName = file.originalname;
      try {
        originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
      } catch (e) {
        // fallback
      }
      const safeName = getUniqueFilename(req.room.dir, originalName);
      cb(null, safeName);
    }
  });

  return multer({
    storage,
    limits: {
      fileSize: config.maxFileSizeBytes,
      files: config.maxFilesPerUpload
    }
  });
}

function listRoomFiles(room) {
  if (!fs.existsSync(room.dir)) return [];
  const filenames = fs.readdirSync(room.dir);
  return filenames
    .filter((name) => !name.startsWith('.') && name !== '_rooms')
    .map((name) => {
      const filePath = path.join(room.dir, name);
      try {
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) return null;

        const ext = path.extname(name).toLowerCase();
        const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(ext);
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
          url: `/api/download/${encodeURIComponent(name)}?room=${encodeURIComponent(room.id)}`
        };
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
}

// Background TTL cleanup for files & idle public rooms
function startCleanupJob(roomManager, { onFileExpired, onRoomExpired, rateLimiters = [] }) {
  const intervalMs = 60 * 1000;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const limiter of rateLimiters) limiter.prune();

    for (const room of roomManager.getAllRooms()) {
      // Remove expired files if TTL is configured
      if (config.fileTtlMs > 0 && fs.existsSync(room.dir)) {
        const entries = fs.readdirSync(room.dir);
        for (const name of entries) {
          if (name.startsWith('.') || name === '_rooms') continue;
          const filePath = path.join(room.dir, name);
          try {
            const stats = fs.statSync(filePath);
            if (stats.isFile() && now - stats.mtimeMs > config.fileTtlMs) {
              fs.unlinkSync(filePath);
              if (onFileExpired) onFileExpired(room.id, name);
            }
          } catch (e) {
            // ignore
          }
        }
      }

      // Remove idle non-default rooms with 0 connected devices
      if (
        config.roomIdleTtlMs > 0 &&
        !room.isDefault &&
        room.devices.size === 0 &&
        now - room.lastActivityAt > config.roomIdleTtlMs
      ) {
        roomManager.deleteRoom(room.id);
        if (onRoomExpired) onRoomExpired(room.id);
      }
    }
  }, intervalMs);

  timer.unref();
  return timer;
}

module.exports = {
  formatBytes,
  getDirectorySizeBytes,
  getInFlightBytes,
  createUploadMiddleware,
  listRoomFiles,
  startCleanupJob
};
