const path = require('path');
const crypto = require('crypto');

function parseBool(value, defaultValue) {
  if (value === undefined || value === '') return defaultValue;
  return String(value).toLowerCase() === 'true' || value === '1';
}

function parseIntOr(value, defaultValue) {
  if (value === undefined || value === '') return defaultValue;
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

const publicMode = parseBool(process.env.PUBLIC_MODE, false);

const config = {
  port: parseIntOr(process.env.PORT, 5050),
  publicMode,
  // Never trust localhost bypass in public mode unless explicitly forced (which we disallow in publicMode)
  localDevTrust: publicMode ? false : parseBool(process.env.LOCAL_DEV_TRUST, true),
  trustProxy: parseIntOr(process.env.TRUST_PROXY, publicMode ? 1 : 0),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean),
  defaultPin: process.env.PIN || null,
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),

  receivedDir: path.resolve(process.env.RECEIVED_DIR || path.join(__dirname, '..', 'received_files')),
  // Shared front-end lives in the monorepo's web-ui/ folder; override with WEB_UI_DIR
  publicDir: path.resolve(process.env.WEB_UI_DIR || path.join(__dirname, '..', '..', 'web-ui')),

  // 4 MB High-Performance Disk Buffer (Default Node stream buffer is 64 KB)
  diskBufferSize: 4 * 1024 * 1024,

  // Quotas: in public mode default to safe limits; in local LAN mode default to generous/unlimited
  maxFileSizeBytes: (() => {
    const mb = parseIntOr(process.env.MAX_FILE_SIZE_MB, publicMode ? 100 : 0);
    return mb > 0 ? mb * 1024 * 1024 : 100 * 1024 * 1024 * 1024;
  })(),
  maxTotalStorageBytes: (() => {
    const mb = parseIntOr(process.env.MAX_TOTAL_STORAGE_MB, publicMode ? 500 : 0);
    return mb > 0 ? mb * 1024 * 1024 : 0; // 0 = unlimited
  })(),
  maxFilesPerUpload: parseIntOr(process.env.MAX_FILES_PER_UPLOAD, 50),

  // TTL in minutes (0 = disabled in local LAN mode, 30 mins in public mode)
  fileTtlMs: parseIntOr(process.env.FILE_TTL_MINUTES, publicMode ? 30 : 0) * 60 * 1000,
  roomIdleTtlMs: parseIntOr(process.env.ROOM_IDLE_TTL_MINUTES, publicMode ? 120 : 0) * 60 * 1000,

  // Rate limiting for PIN verification
  pinRateLimitMax: parseIntOr(process.env.PIN_RATE_LIMIT_MAX, 8),
  pinRateLimitWindowMs: parseIntOr(process.env.PIN_RATE_LIMIT_WINDOW_MS, 5 * 60 * 1000),

  // Rate limiting for room creation (separate bucket from PIN guesses)
  roomCreateRateLimitMax: parseIntOr(
    process.env.ROOM_CREATE_RATE_LIMIT_MAX,
    parseIntOr(process.env.PIN_RATE_LIMIT_MAX, 8)
  ),
  roomCreateRateLimitWindowMs: parseIntOr(
    process.env.ROOM_CREATE_RATE_LIMIT_WINDOW_MS,
    parseIntOr(process.env.PIN_RATE_LIMIT_WINDOW_MS, 5 * 60 * 1000)
  ),

  cookieName: 'localdrop_session'
};

module.exports = config;
