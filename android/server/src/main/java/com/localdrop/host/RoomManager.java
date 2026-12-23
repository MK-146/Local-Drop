package com.localdrop.host;

import java.io.File;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

public class RoomManager {

    public static final String DEFAULT_ROOM_ID = "main";
    private static final String ROOM_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";

    public static final class ClipboardEntry {
        public final String id;
        public final String text;
        public final String sender;
        public final long timestamp;

        public ClipboardEntry(String id, String text, String sender, long timestamp) {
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

        public RoomDevice(String id, String name, String type) {
            this.id = id;
            this.name = name;
            this.type = type;
            this.joinedAt = System.currentTimeMillis();
        }
    }

    public static final class RoomState {
        public final String id;
        public final String name;
        public final boolean isDefault;
        public final File dir;
        public volatile String pin;
        public volatile int sessionVersion = 1;
        public final CopyOnWriteArrayList<ClipboardEntry> clipboard = new CopyOnWriteArrayList<>();
        public final ConcurrentHashMap<String, RoomDevice> devices = new ConcurrentHashMap<>();

        public RoomState(String id, String name, String pin, boolean isDefault, File dir) {
            this.id = id;
            this.name = name;
            this.pin = pin;
            this.isDefault = isDefault;
            this.dir = dir;
        }
    }

    private final SecureRandom random = new SecureRandom();
    private final ConcurrentHashMap<String, RoomState> rooms = new ConcurrentHashMap<>();
    private final File roomsRootDir;

    public RoomManager(File roomsRootDir) {
        this.roomsRootDir = roomsRootDir;
        if (!roomsRootDir.exists()) {
            roomsRootDir.mkdirs();
        }
        createRoom(DEFAULT_ROOM_ID, "Phone Host Room", true);
    }

    private String generateRoomId(int length) {
        StringBuilder sb = new StringBuilder(length);
        for (int i = 0; i < length; i++) {
            sb.append(ROOM_CHARS.charAt(random.nextInt(ROOM_CHARS.length())));
        }
        return sb.toString();
    }

    public RoomState createRoom(String requestedId, String name, boolean isDefault) {
        String roomId = requestedId;
        if (roomId == null) {
            do {
                roomId = generateRoomId(6);
            } while (rooms.containsKey(roomId) || DEFAULT_ROOM_ID.equals(roomId));
        }
        if (!SecurityManager.isValidRoomId(roomId)) {
            throw new IllegalArgumentException("Invalid room ID");
        }
        File dir = new File(roomsRootDir, roomId);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        String finalName = (name != null && !name.trim().isEmpty())
                ? name.trim()
                : "Room " + roomId.toUpperCase(Locale.ROOT);
        RoomState room = new RoomState(roomId, finalName, SecurityManager.generatePin(), isDefault, dir);
        rooms.put(roomId, room);
        return room;
    }

    public RoomState getRoom(String roomId) {
        if (!SecurityManager.isValidRoomId(roomId)) return null;
        return rooms.get(roomId);
    }

    public String regeneratePin(RoomState room) {
        String newPin = SecurityManager.generatePin();
        room.pin = newPin;
        room.sessionVersion += 1;
        return newPin;
    }

    public ClipboardEntry addClipboard(RoomState room, String text, String sender) {
        String cleanSender = (sender != null && !sender.trim().isEmpty()) ? sender.trim() : "Device";
        ClipboardEntry entry = new ClipboardEntry(
                "clip_" + System.currentTimeMillis() + "_" + random.nextInt(9999),
                text.trim(),
                cleanSender,
                System.currentTimeMillis()
        );
        room.clipboard.add(0, entry);
        while (room.clipboard.size() > 50) {
            room.clipboard.remove(room.clipboard.size() - 1);
        }
        return entry;
    }

    public boolean deleteClipboard(RoomState room, String id) {
        for (ClipboardEntry entry : room.clipboard) {
            if (entry.id.equals(id)) {
                return room.clipboard.remove(entry);
            }
        }
        return false;
    }

    public void clearClipboard(RoomState room) {
        room.clipboard.clear();
    }

    public List<RoomDevice> getDevicesList(RoomState room) {
        return new ArrayList<>(room.devices.values());
    }
}
