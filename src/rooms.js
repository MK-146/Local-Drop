const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const config = require('./config');
const { isValidRoomId } = require('./security');

const DEFAULT_ROOM_ID = 'main';
// Readable room code alphabet (avoids ambiguous 0/O, 1/l/I)
const ROOM_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';

function generatePin() {
  return crypto.randomInt(100000, 1000000).toString();
}

function generateRoomId(length = 6) {
  let id = '';
  for (let i = 0; i < length; i++) {
    id += ROOM_CHARS[crypto.randomInt(0, ROOM_CHARS.length)];
  }
  return id;
}

class RoomManager {
  constructor() {
    this.rooms = new Map();
    if (!fs.existsSync(config.receivedDir)) {
      fs.mkdirSync(config.receivedDir, { recursive: true });
    }

    // In Offline LAN mode, create the default 'main' room pointing directly to received_files/
    if (!config.publicMode) {
      this.createRoom({
        id: DEFAULT_ROOM_ID,
        name: 'Main Local Room',
        pin: config.defaultPin || generatePin(),
        dir: config.receivedDir,
        isDefault: true
      });
    }
  }

  getRoomDir(roomId) {
    if (roomId === DEFAULT_ROOM_ID && !config.publicMode) {
      return config.receivedDir;
    }
    return path.join(config.receivedDir, '_rooms', roomId);
  }

  createRoom({ id, name, pin, dir, isDefault = false } = {}) {
    let roomId = id;
    if (!roomId) {
      do {
        roomId = generateRoomId(6);
      } while (this.rooms.has(roomId) || roomId === DEFAULT_ROOM_ID);
    }

    if (!isValidRoomId(roomId)) {
      throw new Error('Invalid room ID');
    }

    const roomDir = dir || this.getRoomDir(roomId);
    if (!fs.existsSync(roomDir)) {
      fs.mkdirSync(roomDir, { recursive: true });
    }

    const now = Date.now();
    const room = {
      id: roomId,
      name: name || `Room ${roomId.toUpperCase()}`,
      pin: pin || generatePin(),
      sessionVersion: 1,
      dir: roomDir,
      isDefault,
      createdAt: now,
      lastActivityAt: now,
      clipboard: [],
      devices: new Map()
    };

    this.rooms.set(roomId, room);
    return room;
  }

  getRoom(roomId) {
    if (!roomId || !isValidRoomId(roomId)) return null;
    return this.rooms.get(roomId) || null;
  }

  touchRoom(room) {
    if (room) {
      room.lastActivityAt = Date.now();
    }
  }

  regeneratePin(room) {
    room.pin = generatePin();
    room.sessionVersion += 1;
    room.lastActivityAt = Date.now();
    return room.pin;
  }

  addClipboardItem(room, { text, sender }) {
    const item = {
      id: 'clip_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
      text: text.trim(),
      sender: sender || 'Unknown Device',
      timestamp: Date.now()
    };

    room.clipboard.unshift(item);
    if (room.clipboard.length > 50) {
      room.clipboard = room.clipboard.slice(0, 50);
    }
    this.touchRoom(room);
    return item;
  }

  deleteClipboardItem(room, id) {
    const initialLen = room.clipboard.length;
    room.clipboard = room.clipboard.filter((item) => item.id !== id);
    this.touchRoom(room);
    return room.clipboard.length < initialLen;
  }

  clearClipboard(room) {
    room.clipboard = [];
    this.touchRoom(room);
  }

  setDevice(room, clientId, { name, type }) {
    room.devices.set(clientId, {
      id: clientId,
      name: (name || 'Device').slice(0, 40),
      type: type || 'other',
      joinedAt: Date.now()
    });
    this.touchRoom(room);
  }

  removeDevice(room, clientId) {
    room.devices.delete(clientId);
  }

  getDevicesList(room) {
    return Array.from(room.devices.values());
  }

  deleteRoom(roomId) {
    const room = this.rooms.get(roomId);
    if (!room || room.isDefault) return false;
    this.rooms.delete(roomId);
    try {
      if (fs.existsSync(room.dir) && room.dir !== config.receivedDir) {
        fs.rmSync(room.dir, { recursive: true, force: true });
      }
    } catch (e) {
      // ignore cleanup errors
    }
    return true;
  }

  getAllRooms() {
    return Array.from(this.rooms.values());
  }
}

module.exports = {
  RoomManager,
  DEFAULT_ROOM_ID
};
