const crypto = require('crypto');
const path = require('path');
const config = require('./config');

// Allowed safe MIME types for inline preview (never allow HTML, SVG, JS, or XML inline)
const SAFE_INLINE_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac'
};

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(val);
      } catch (e) {
        cookies[key] = val;
      }
    }
  });
  return cookies;
}

function signSessionToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;

  const expectedSig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(data)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
}

function isRequestHttps(req) {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (proto && proto.split(',')[0].trim().toLowerCase() === 'https') return true;
  return false;
}

function setSessionCookie(res, req, roomId, sessionVersion) {
  const token = signSessionToken({
    roomId,
    v: sessionVersion,
    iat: Date.now()
  });

  const parts = [
    `${config.cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=86400'
  ];

  if (isRequestHttps(req)) {
    parts.push('Secure');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
  return token;
}

function clearSessionCookie(res, req) {
  const parts = [
    `${config.cookieName}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (req && isRequestHttps(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function isDirectLocalhost(req) {
  if (config.publicMode || !config.localDevTrust) return false;
  // Never trust localhost if request arrived via a reverse proxy / tunnel
  if (req.headers['x-forwarded-for'] || req.headers['forwarded'] || req.headers['cf-connecting-ip']) {
    return false;
  }
  const clientIp = req.socket && req.socket.remoteAddress;
  return clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1';
}

function getClientIp(req) {
  if (config.trustProxy > 0 && req.ip) {
    return req.ip;
  }
  const socketIp = (req.socket && req.socket.remoteAddress) || 'unknown';
  // Raw Node requests (e.g. WebSocket upgrades) have no req.ip: mirror Express "trust proxy N hops"
  if (config.trustProxy > 0 && req.headers && req.headers['x-forwarded-for']) {
    const chain = String(req.headers['x-forwarded-for'])
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    chain.push(socketIp);
    return chain[Math.max(0, chain.length - 1 - config.trustProxy)];
  }
  return socketIp;
}

// Constant-time PIN comparison (avoids leaking how many leading digits matched)
function pinsMatch(candidate, actual) {
  if (candidate === undefined || candidate === null || !actual) return false;
  const a = crypto.createHash('sha256').update(String(candidate).trim()).digest();
  const b = crypto.createHash('sha256').update(String(actual)).digest();
  return crypto.timingSafeEqual(a, b);
}

// Single place that checks a PIN for a room with brute-force protection.
// Returns { ok, limited, retryAfterSec }. Every PIN entry point (HTTP verify,
// X-Session-PIN header, WebSocket auth) must go through this.
function checkPinWithRateLimit(rateLimiter, ip, room, roomId, pin) {
  const key = `pin:${ip}:${room ? room.id : roomId}`;
  const limit = rateLimiter.check(key);
  if (!limit.allowed) {
    return { ok: false, limited: true, retryAfterSec: limit.retryAfterSec };
  }
  if (room && pinsMatch(pin, room.pin)) {
    rateLimiter.reset(key);
    return { ok: true, limited: false };
  }
  rateLimiter.recordFailure(key);
  return { ok: false, limited: false };
}

function isValidRoomId(roomId) {
  return typeof roomId === 'string' && /^[a-zA-Z0-9_-]{3,24}$/.test(roomId);
}

function sanitizeFilename(filename) {
  if (!filename || typeof filename !== 'string') return '';
  const cleaned = filename.replace(/\0/g, '').trim();
  const base = path.basename(cleaned);
  if (!base || base === '.' || base === '..') return '';
  return base;
}

function getSafeInlineMime(filename) {
  const ext = path.extname(filename).toLowerCase();
  return SAFE_INLINE_MIME[ext] || null;
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Restrict scripts/styles to same-origin; allow data: images for local QR codes and media blobs
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
  next();
}

// Sliding/fixed window rate limiter for brute-force protection
class RateLimiter {
  constructor({ maxAttempts, windowMs }) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  check(key) {
    const now = Date.now();
    let entry = this.buckets.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, entry);
    }
    if (entry.count >= this.maxAttempts) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
      };
    }
    return { allowed: true, remaining: this.maxAttempts - entry.count };
  }

  recordFailure(key) {
    const now = Date.now();
    let entry = this.buckets.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 1, resetAt: now + this.windowMs };
      this.buckets.set(key, entry);
    } else {
      entry.count += 1;
    }
  }

  reset(key) {
    this.buckets.delete(key);
  }

  prune() {
    const now = Date.now();
    for (const [key, entry] of this.buckets.entries()) {
      if (now > entry.resetAt) {
        this.buckets.delete(key);
      }
    }
  }
}

module.exports = {
  parseCookies,
  signSessionToken,
  verifySessionToken,
  isRequestHttps,
  setSessionCookie,
  clearSessionCookie,
  isDirectLocalhost,
  getClientIp,
  pinsMatch,
  checkPinWithRateLimit,
  isValidRoomId,
  sanitizeFilename,
  getSafeInlineMime,
  securityHeaders,
  RateLimiter
};
