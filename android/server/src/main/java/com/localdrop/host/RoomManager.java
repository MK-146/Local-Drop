package com.localdrop.host;

import java.io.File;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

public class RoomManager {

    public static final String DEFAULT_ROOM_ID = "main";
    private static final String ROOM_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
    private static final int MAX_CLIPBOARD_ITEMS = 50;

    public static final class ClipboardEntry {
        public final String id;
        public final String text;
        public final String sender;
        public final long timestamp;

        ClipboardEntry(String id, String text, String sender, long timestamp) {
            this.id = id;
            this.text = text;
            this.sender = sender;
            this.timestamp = timestamp;
        }
    }

    public static final class RoomDevice {
        public final String id;
        public final String name;
        public final String type;
        public final long joinedAt;

        RoomDevice(String id, String name, String type, long joinedAt) {
            this.id = id;
            this.name = name;
            this.type = type;
            this.joinedAt = joinedAt;
        }
    }

    public static final class RoomState {
        public final String id;
        public final String name;
        public final boolean isDefault;
        public volatile String pin;
        public volatile int sessionVersion = 1;
        public final CopyOnWriteArrayList<ClipboardEntry> clipboard = new CopyOnWriteArrayList<>();
        public final ConcurrentHashMap<String, RoomDevice> devices = new ConcurrentHashMap<>();

        RoomState(String id, String name, String pin, boolean isDefault) {
            this.id = id;
            this.name = name;
            this.pin = pin;
            this.isDefault = isDefault;
        }

        public void setDevice(String deviceId, String deviceName, String deviceType) {
            RoomDevice old = devices.get(deviceId);
            long joinedAt = old != null ? old.joinedAt : System.currentTimeMillis();
            devices.put(deviceId, new RoomDevice(deviceId, limit(deviceName, 40), limit(deviceType, 20), joinedAt));
        }
    }

    private final SecureRandom random = new SecureRandom();
    private final ConcurrentHashMap<String, RoomState> rooms = new ConcurrentHashMap<>();
    private final File stateFile;
    private final byte[] secret;

    public RoomManager(HostConfig config) {
        PairingState saved = PairingState.load(config.stateFile);
        this.stateFile = config.stateFile;
        this.secret = saved != null ? saved.secret : SecurityManager.generateSecret();
        if (!config.publicMode) {
            String pin = config.pin != null ? config.pin : saved != null ? saved.pin : SecurityManager.generatePin();
            RoomState main = new RoomState(DEFAULT_ROOM_ID, "Phone Host Room", pin, true);
            if (saved != null) main.sessionVersion = saved.sessionVersion + (pin.equals(saved.pin) ? 0 : 1);
            rooms.put(main.id, main);
            save(main);
        }
    }

    private void save(RoomState room) {
        if (stateFile != null && room.isDefault) new PairingState(room.pin, secret, room.sessionVersion).save(stateFile);
    }

    public byte[] secret() {
        return secret;
    }

    public int roomCount() {
        return rooms.size();
    }

    public RoomState createRoom(String name) {
        for (;;) {
            StringBuilder sb = new StringBuilder(6);
            for (int i = 0; i < 6; i++) sb.append(ROOM_CHARS.charAt(random.nextInt(ROOM_CHARS.length())));
            String id = sb.toString();
            String clean = name == null ? "" : limit(name.trim(), 40);
            RoomState room = new RoomState(
                    id, clean.isEmpty() ? "Room " + id.toUpperCase(Locale.ROOT) : clean, SecurityManager.generatePin(), false);
            if (rooms.putIfAbsent(id, room) == null) return room;
        }
    }

    public RoomState getRoom(String roomId) {
        return SecurityManager.isValidRoomId(roomId) ? rooms.get(roomId) : null;
    }

    public synchronized String regeneratePin(RoomState room) {
        String next;
        do {
            next = SecurityManager.generatePin();
        } while (next.equals(room.pin));
        room.pin = next;
        room.sessionVersion += 1;
        save(room);
        return next;
    }

    public synchronized ClipboardEntry addClipboard(RoomState room, String text, String sender) {
        String cleanSender = sender != null && !sender.trim().isEmpty() ? limit(sender.trim(), 40) : "Device";
        long now = System.currentTimeMillis();
        ClipboardEntry entry = new ClipboardEntry(
                "clip_" + now + "_" + Long.toHexString(random.nextLong()), limit(text.trim(), 20000), cleanSender, now);
        room.clipboard.add(0, entry);
        while (room.clipboard.size() > MAX_CLIPBOARD_ITEMS) room.clipboard.remove(room.clipboard.size() - 1);
        return entry;
    }

    public boolean deleteClipboard(RoomState room, String id) {
        return room.clipboard.removeIf(e -> e.id.equals(id));
    }

    static String limit(String s, int max) {
        return s.length() <= max ? s : s.substring(0, max);
    }
}
