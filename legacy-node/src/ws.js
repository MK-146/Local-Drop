const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { DEFAULT_ROOM_ID } = require('./rooms');
const {
  parseCookies,
  verifySessionToken,
  isDirectLocalhost,
  getClientIp,
  checkPinWithRateLimit
} = require('./security');

function isAllowedWsOrigin(req) {
  const origin = req.headers.origin;
  // Non-browser clients (e.g. CLI tools/tests) may omit Origin; browsers always send Origin
  if (!origin) return true;

  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch (e) {
    return false;
  }

  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return false;
  }

  const originFull = originUrl.origin.toLowerCase();
  if (config.allowedOrigins && config.allowedOrigins.includes(originFull)) {
    return true;
  }

  const allowedHosts = new Set();
  if (req.headers.host) {
    allowedHosts.add(req.headers.host.toLowerCase());
  }
  if (config.trustProxy > 0 && req.headers['x-forwarded-host']) {
    const forwardedHost = req.headers['x-forwarded-host'].split(',')[0].trim().toLowerCase();
    if (forwardedHost) allowedHosts.add(forwardedHost);
  }
  if (config.publicUrl) {
    try {
      allowedHosts.add(new URL(config.publicUrl).host.toLowerCase());
    } catch (e) {
      // ignore invalid PUBLIC_URL
    }
  }

  return allowedHosts.has(originUrl.host.toLowerCase());
}

function setupWebSockets(server, roomManager, { rateLimiter } = {}) {
  if (!rateLimiter) {
    throw new Error('setupWebSockets requires a rateLimiter for PIN brute-force protection');
  }

  const wss = new WebSocketServer({
    server,
    verifyClient: (info, cb) => {
      if (!isAllowedWsOrigin(info.req)) {
        return cb(false, 403, 'Forbidden Origin');
      }
      return cb(true);
    }
  });

  function getAuthorizedRoomClients(roomId) {
    return Array.from(wss.clients).filter(
      (c) => c.readyState === 1 && c.isAuthorized && c.roomId === roomId
    );
  }

  function broadcastToRoom(roomId, event, data) {
    const payload = JSON.stringify({ event, data, timestamp: Date.now() });
    wss.clients.forEach((client) => {
      if (client.readyState === 1 && client.isAuthorized && client.roomId === roomId) {
        client.send(payload);
      }
    });
  }

  function syncRoomPresence(roomId) {
    const room = roomManager.getRoom(roomId);
    if (!room) return;
    const devices = roomManager.getDevicesList(room);
    broadcastToRoom(roomId, 'room_devices', {
      count: devices.length,
      devices
    });
    broadcastToRoom(roomId, 'client_count', { count: devices.length });
  }

  function kickRoomClients(roomId) {
    const room = roomManager.getRoom(roomId);
    wss.clients.forEach((client) => {
      if (client.roomId === roomId && client.isAuthorized) {
        client.isAuthorized = false;
        if (room) roomManager.removeDevice(room, client.clientId);
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'pin_changed', data: { roomId } }));
        }
      }
    });
  }

  function authorizeSocket(ws, room, { deviceName, deviceType } = {}) {
    // Clean up prior room membership if switching rooms
    if (ws.roomId && ws.roomId !== room.id) {
      const oldRoom = roomManager.getRoom(ws.roomId);
      if (oldRoom) {
        roomManager.removeDevice(oldRoom, ws.clientId);
        syncRoomPresence(oldRoom.id);
      }
    }

    ws.isAuthorized = true;
    ws.roomId = room.id;
    roomManager.setDevice(room, ws.clientId, {
      name: deviceName || ws.defaultDeviceName,
      type: deviceType || ws.defaultDeviceType
    });
    syncRoomPresence(room.id);
  }

  function detectDeviceFromUA(ua = '') {
    if (/Android/i.test(ua)) return { name: 'Android Phone', type: 'phone' };
    if (/iPhone|iPad|iPod/i.test(ua)) return { name: 'iPhone / iPad', type: 'phone' };
    if (/Windows/i.test(ua)) return { name: 'Windows PC', type: 'desktop' };
    if (/Macintosh|Mac OS/i.test(ua)) return { name: 'Mac', type: 'desktop' };
    if (/Linux/i.test(ua)) return { name: 'Linux PC', type: 'desktop' };
    return { name: 'Browser Device', type: 'other' };
  }

  wss.on('connection', (ws, req) => {
    ws.clientId = crypto.randomUUID();
    ws.isAlive = true;
    ws.isAuthorized = false;
    ws.roomId = null;

    const detected = detectDeviceFromUA(req.headers['user-agent'] || '');
    ws.defaultDeviceName = detected.name;
    ws.defaultDeviceType = detected.type;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Try authenticating from HttpOnly cookie or trusted localhost
    try {
      const urlObj = new URL(req.url, 'http://localhost');
      const requestedRoomId = urlObj.searchParams.get('room');
      const cookies = parseCookies(req.headers.cookie || '');
      const sessionToken = cookies[config.cookieName];
      const payload = verifySessionToken(sessionToken);

      if (payload && payload.roomId) {
        const room = roomManager.getRoom(payload.roomId);
        if (room && payload.v === room.sessionVersion && (!requestedRoomId || requestedRoomId === room.id)) {
          authorizeSocket(ws, room);
        }
      } else if (isDirectLocalhost(req)) {
        const targetRoomId = requestedRoomId || (!config.publicMode ? DEFAULT_ROOM_ID : null);
        const room = targetRoomId ? roomManager.getRoom(targetRoomId) : null;
        if (room) {
          authorizeSocket(ws, room);
        }
      }
    } catch (e) {
      // Ignore malformed WS URL
    }

    ws.on('message', (message) => {
      try {
        const parsed = JSON.parse(message);
        if (parsed.event === 'auth') {
          const { roomId, pin, deviceName, deviceType } = parsed.data || {};
          const targetRoomId = roomId || (!config.publicMode ? DEFAULT_ROOM_ID : null);
          const room = roomManager.getRoom(targetRoomId);
          const cookies = parseCookies(req.headers.cookie || '');
          const payload = verifySessionToken(cookies[config.cookieName]);

          const cookieMatches = Boolean(room && payload && payload.roomId === room.id && payload.v === room.sessionVersion);
          const localTrust = Boolean(room && isDirectLocalhost(req));

          // A PIN sent over WebSocket shares the HTTP brute-force bucket
          let pinMatches = false;
          if (!cookieMatches && !localTrust && pin !== undefined && pin !== null && pin !== '') {
            const check = checkPinWithRateLimit(rateLimiter, getClientIp(req), room, targetRoomId, pin);
            if (check.limited) {
              ws.send(JSON.stringify({
                event: 'auth_failed',
                data: {
                  error: `Too many incorrect attempts. Try again in ${check.retryAfterSec}s.`,
                  rateLimited: true,
                  retryAfterSec: check.retryAfterSec
                }
              }));
              return;
            }
            pinMatches = check.ok;
          }

          if (cookieMatches || pinMatches || localTrust) {
            authorizeSocket(ws, room, { deviceName, deviceType });
            ws.send(JSON.stringify({ event: 'auth_success', data: { roomId: room.id } }));
          } else {
            ws.send(JSON.stringify({ event: 'auth_failed', data: { error: 'Invalid room or PIN' } }));
          }
        } else if (parsed.event === 'set_device' && ws.isAuthorized && ws.roomId) {
          const room = roomManager.getRoom(ws.roomId);
          if (room) {
            const { deviceName, deviceType } = parsed.data || {};
            roomManager.setDevice(room, ws.clientId, {
              name: deviceName || ws.defaultDeviceName,
              type: deviceType || ws.defaultDeviceType
            });
            syncRoomPresence(room.id);
          }
        } else if (parsed.event === 'ping') {
          ws.send(JSON.stringify({ event: 'pong' }));
        }
      } catch (e) {
        // Ignore invalid JSON
      }
    });

    ws.on('close', () => {
      if (ws.roomId) {
        const room = roomManager.getRoom(ws.roomId);
        if (room) {
          roomManager.removeDevice(room, ws.clientId);
          syncRoomPresence(room.id);
        }
      }
    });
  });

  // Server-side WebSocket heartbeat (evicts sleeping/disconnected mobile sockets)
  const heartbeatTimer = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) {
        return ws.terminate();
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  heartbeatTimer.unref();

  return {
    wss,
    getAuthorizedRoomClients,
    broadcastToRoom,
    syncRoomPresence,
    kickRoomClients,
    close: () => {
      clearInterval(heartbeatTimer);
      wss.close();
    }
  };
}

module.exports = { setupWebSockets };
