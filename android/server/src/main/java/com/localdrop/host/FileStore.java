package com.localdrop.host;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/** Files of every room, in the app's own storage. */
public class FileStore {

    public static final String DIR_SENT = "SENT";
    public static final String DIR_RECEIVED = "RECEIVED";
    private static final String PART_PREFIX = ".localdrop-";
    private static final String SENT_LIST = ".sent";

    public static final class StoredFileInfo {
        public final String name;
        public final long size;
        public final String formattedSize;
        public final long modifiedAt;
        public final boolean isImage;
        public final boolean isVideo;
        public final boolean isAudio;
        public final boolean isPdf;
        public final String url;
        public final String direction; // SENT or RECEIVED

        StoredFileInfo(String name, long size, long modifiedAt, String url, String direction) {
            int dot = name.lastIndexOf('.');
            String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
            this.name = name;
            this.size = size;
            this.formattedSize = formatBytes(size);
            this.modifiedAt = modifiedAt;
            this.isImage = Arrays.asList("jpg", "jpeg", "png", "gif", "webp", "bmp").contains(ext);
            this.isVideo = Arrays.asList("mp4", "webm", "mkv", "mov", "avi").contains(ext);
            this.isAudio = Arrays.asList("mp3", "wav", "ogg", "m4a", "flac", "aac").contains(ext);
            this.isPdf = ext.equals("pdf");
            this.url = url;
            this.direction = direction;
        }
    }

    /** An upload in progress. Hidden until {@link #commit}; {@link #close} deletes it if that never happened. */
    public final class PartFile implements AutoCloseable {
        private final String roomId;
        private final File part;
        private final FileOutputStream out;
        private boolean committed = false;

        private PartFile(String roomId) throws IOException {
            this.roomId = roomId;
            this.part = new File(getRoomDir(roomId), PART_PREFIX + UUID.randomUUID() + ".part");
            this.out = new FileOutputStream(part);
        }

        public OutputStream stream() {
            return out;
        }

        /** Gives the finished file its real name: "name.ext", then "name (1).ext", ... */
        public File commit(String originalName, String direction) throws IOException {
            out.close();
            synchronized (FileStore.this) {
                File target = uniqueFile(getRoomDir(roomId), originalName);
                Files.move(part.toPath(), target.toPath());
                committed = true;
                if (DIR_SENT.equals(direction)) {
                    sentNames(roomId).add(target.getName());
                    saveSentNames(roomId);
                }
                return target;
            }
        }

        @Override
        public void close() {
            try {
                out.close();
            } catch (IOException ignored) {
            }
            if (!committed) part.delete();
        }
    }

    private final File rootDir;
    private final ConcurrentHashMap<String, Set<String>> sent = new ConcurrentHashMap<>();

    public FileStore(File rootDir) {
        this.rootDir = rootDir;
        rootDir.mkdirs();
        cleanUp();
    }

    /**
     * Removes what an earlier run left behind: unfinished uploads, and private rooms, which
     * live in memory and can never be opened again.
     */
    private void cleanUp() {
        File[] rooms = rootDir.listFiles();
        if (rooms == null) return;
        for (File room : rooms) {
            boolean main = room.getName().equals(RoomManager.DEFAULT_ROOM_ID);
            File[] files = room.listFiles();
            if (files == null) continue;
            for (File f : files) {
                if (!main || f.getName().startsWith(PART_PREFIX)) f.delete();
            }
            if (!main) room.delete();
        }
    }

    public File getRoomDir(String roomId) {
        File dir = new File(rootDir, roomId);
        dir.mkdirs();
        return dir;
    }

    public long freeBytes() {
        return rootDir.getUsableSpace();
    }

    public PartFile newPart(String roomId) throws IOException {
        return new PartFile(roomId);
    }

    private static File uniqueFile(File dir, String originalName) {
        String safe = SecurityManager.storageFilename(originalName);
        if (safe.isEmpty()) safe = "file_" + System.currentTimeMillis();
        int dot = safe.lastIndexOf('.');
        String stem = dot > 0 ? safe.substring(0, dot) : safe;
        String ext = dot > 0 ? safe.substring(dot) : "";
        File candidate = new File(dir, safe);
        for (int i = 1; candidate.exists(); i++) {
            candidate = new File(dir, stem + " (" + i + ")" + ext);
        }
        return candidate;
    }

    public List<StoredFileInfo> listFiles(String roomId) {
        File[] files = getRoomDir(roomId).listFiles();
        if (files == null) return Collections.emptyList();
        List<StoredFileInfo> result = new ArrayList<>();
        for (File f : files) {
            if (!f.getName().startsWith(".") && f.isFile()) result.add(toFileInfo(roomId, f));
        }
        Collections.sort(result, (a, b) -> Long.compare(b.modifiedAt, a.modifiedAt));
        return result;
    }

    /** The stored file, or null when the name is not acceptable or there is none. */
    public File getFile(String roomId, String filename) {
        String safe = SecurityManager.sanitizeFilename(filename);
        if (safe.isEmpty()) return null;
        File file = new File(getRoomDir(roomId), safe);
        return file.isFile() ? file : null;
    }

    public boolean deleteFile(String roomId, String filename) {
        File f = getFile(roomId, filename);
        if (f == null || !f.delete()) return false;
        synchronized (this) {
            if (sentNames(roomId).remove(f.getName())) saveSentNames(roomId);
        }
        return true;
    }

    public StoredFileInfo toFileInfo(String roomId, File file) {
        String name = file.getName();
        String url = "/api/download/" + encode(name) + "?room=" + encode(roomId);
        String direction = sentNames(roomId).contains(name) ? DIR_SENT : DIR_RECEIVED;
        return new StoredFileInfo(name, file.length(), file.lastModified(), url, direction);
    }

    // Which files the phone's owner added (the rest came from other devices), one name per line

    private Set<String> sentNames(String roomId) {
        return sent.computeIfAbsent(roomId, id -> {
            Set<String> names = Collections.synchronizedSet(new HashSet<>());
            try {
                names.addAll(Files.readAllLines(new File(getRoomDir(id), SENT_LIST).toPath(), StandardCharsets.UTF_8));
            } catch (IOException | RuntimeException ignored) {
                // none yet
            }
            return names;
        });
    }

    private void saveSentNames(String roomId) {
        try {
            Files.write(new File(getRoomDir(roomId), SENT_LIST).toPath(), new ArrayList<>(sentNames(roomId)), StandardCharsets.UTF_8);
        } catch (IOException ignored) {
            // only the label in the list is lost
        }
    }

    static String encode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

    public static String formatBytes(long bytes) {
        if (bytes <= 0) return "0 B";
        final String[] sizes = {"B", "KB", "MB", "GB", "TB"};
        int i = 0;
        double val = bytes;
        while (val >= 1024 && i < sizes.length - 1) {
            val /= 1024;
            i++;
        }
        return String.format(Locale.US, "%.2f %s", val, sizes[i]).replace(".00 ", " ");
    }
}
