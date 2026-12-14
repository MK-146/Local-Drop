package com.localdrop.host;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import androidx.core.content.FileProvider;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;

public class FileStore {

    public static final int BUFFER_SIZE = 4 * 1024 * 1024; // 4 MB high-throughput disk buffer
    public static final String DIR_SENT = "SENT";
    public static final String DIR_RECEIVED = "RECEIVED";

    public interface TransferProgressCallback {
        void onProgress(String filename, long bytesCopied, long totalBytes);
    }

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

        public StoredFileInfo(
                String name,
                long size,
                String formattedSize,
                long modifiedAt,
                boolean isImage,
                boolean isVideo,
                boolean isAudio,
                boolean isPdf,
                String url,
                String direction
        ) {
            this.name = name;
            this.size = size;
            this.formattedSize = formattedSize;
            this.modifiedAt = modifiedAt;
            this.isImage = isImage;
            this.isVideo = isVideo;
            this.isAudio = isAudio;
            this.isPdf = isPdf;
            this.url = url;
            this.direction = direction;
        }
    }

    private final Context context;
    private final File rootDir;
    private final ConcurrentHashMap<String, String> directionMap = new ConcurrentHashMap<>();

    public FileStore(Context context) {
        this.context = context.getApplicationContext();
        this.rootDir = new File(this.context.getFilesDir(), "localdrop_rooms");
        if (!this.rootDir.exists()) {
            this.rootDir.mkdirs();
        }
    }

    public File getRootDir() {
        return rootDir;
    }

    public File getRoomDir(String roomId) {
        File dir = new File(rootDir, roomId);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    public void markDirection(String roomId, String filename, String direction) {
        directionMap.put(roomId + "/" + filename, direction);
    }

    public String getDirection(String roomId, String filename) {
        String val = directionMap.get(roomId + "/" + filename);
        return val != null ? val : DIR_RECEIVED;
    }

    public File getUniqueFile(File dir, String originalName) {
        String safeName = SecurityManager.sanitizeFilename(originalName);
        if (safeName.isEmpty()) {
            safeName = "file_" + System.currentTimeMillis();
        }
        int dotIdx = safeName.lastIndexOf('.');
        String base = dotIdx > 0 ? safeName.substring(0, dotIdx) : safeName;
        String ext = dotIdx > 0 ? safeName.substring(dotIdx) : "";

        File candidate = new File(dir, safeName);
        int counter = 1;
        while (candidate.exists()) {
            candidate = new File(dir, base + " (" + counter + ")" + ext);
            counter++;
        }
        return candidate;
    }

    public StoredFileInfo saveStreamToRoom(
            String roomId,
            String originalName,
            InputStream inputStream,
            boolean exportToDownloads,
            String direction,
            long expectedTotalBytes,
            TransferProgressCallback progressCallback
    ) throws IOException {
        File roomDir = getRoomDir(roomId);
        File targetFile = getUniqueFile(roomDir, originalName);

        try (BufferedInputStream bis = new BufferedInputStream(inputStream, BUFFER_SIZE);
             BufferedOutputStream bos = new BufferedOutputStream(new FileOutputStream(targetFile), BUFFER_SIZE)) {
            byte[] buffer = new byte[64 * 1024];
            long totalRead = 0;
            long lastNotify = 0;
            int read;
            while ((read = bis.read(buffer)) != -1) {
                bos.write(buffer, 0, read);
                totalRead += read;
                if (progressCallback != null && totalRead - lastNotify >= 262144) {
                    lastNotify = totalRead;
                    progressCallback.onProgress(targetFile.getName(), totalRead, expectedTotalBytes);
                }
            }
            bos.flush();
            if (progressCallback != null) {
                progressCallback.onProgress(targetFile.getName(), totalRead, totalRead);
            }
        } catch (IOException ex) {
            targetFile.delete();
            throw ex;
        }

        markDirection(roomId, targetFile.getName(), direction);

        if (exportToDownloads) {
            copyToPublicDownloads(targetFile);
        }
        return toFileInfo(roomId, targetFile);
    }

    public StoredFileInfo importContentUri(
            String roomId,
            Uri uri,
            TransferProgressCallback progressCallback
    ) throws IOException {
        ContentResolver resolver = context.getContentResolver();
        String displayName = "file_" + System.currentTimeMillis();
        long expectedSize = -1L;

        try (Cursor cursor = resolver.query(
                uri,
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE},
                null,
                null,
                null
        )) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0) {
                    String val = cursor.getString(nameIdx);
                    if (val != null && !val.isEmpty()) displayName = val;
                }
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    expectedSize = cursor.getLong(sizeIdx);
                }
            }
        }

        try (InputStream stream = resolver.openInputStream(uri)) {
            if (stream == null) return null;
            return saveStreamToRoom(
                    roomId,
                    displayName,
                    stream,
                    false,
                    DIR_SENT,
                    expectedSize,
                    progressCallback
            );
        }
    }

    public void copyToPublicDownloads(File file) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, file.getName());
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LocalDrop");
                values.put(MediaStore.Downloads.IS_PENDING, 1);

                ContentResolver resolver = context.getContentResolver();
                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) return;

                try (OutputStream out = resolver.openOutputStream(uri);
                     InputStream in = new BufferedInputStream(new FileInputStream(file), 64 * 1024)) {
                    if (out != null) {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            out.write(buf, 0, n);
                        }
                    }
                }
                values.clear();
                values.put(MediaStore.Downloads.IS_PENDING, 0);
                resolver.update(uri, values, null, null);
            } else {
                @SuppressWarnings("deprecation")
                File dlDir = new File(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                        "LocalDrop"
                );
                if (!dlDir.exists()) dlDir.mkdirs();
                File dest = getUniqueFile(dlDir, file.getName());
                try (InputStream in = new BufferedInputStream(new FileInputStream(file), 64 * 1024);
                     OutputStream out = new BufferedOutputStream(new FileOutputStream(dest), 64 * 1024)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    public Uri getShareUri(String roomId, String filename) {
        File file = getFile(roomId, filename);
        if (file == null) return null;
        return FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
    }

    public String guessMimeType(String filename) {
        String ext = filename.contains(".")
                ? filename.substring(filename.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT)
                : "";
        switch (ext) {
            case "jpg":
            case "jpeg": return "image/jpeg";
            case "png": return "image/png";
            case "gif": return "image/gif";
            case "webp": return "image/webp";
            case "mp4": return "video/mp4";
            case "mkv": return "video/x-matroska";
            case "mp3": return "audio/mpeg";
            case "wav": return "audio/wav";
            case "pdf": return "application/pdf";
            case "txt": return "text/plain";
            case "apk": return "application/vnd.android.package-archive";
            default: return "*/*";
        }
    }

    public List<StoredFileInfo> listFiles(String roomId) {
        File dir = getRoomDir(roomId);
        File[] files = dir.listFiles();
        if (files == null) return Collections.emptyList();

        List<StoredFileInfo> result = new ArrayList<>();
        for (File f : files) {
            if (f.isFile() && !f.getName().startsWith(".")) {
                result.add(toFileInfo(roomId, f));
            }
        }
        Collections.sort(result, new Comparator<StoredFileInfo>() {
            @Override
            public int compare(StoredFileInfo a, StoredFileInfo b) {
                return Long.compare(b.modifiedAt, a.modifiedAt);
            }
        });
        return result;
    }

    public File getFile(String roomId, String filename) {
        String safe = SecurityManager.sanitizeFilename(filename);
        if (safe.isEmpty()) return null;
        File dir = getRoomDir(roomId);
        File file = new File(dir, safe);
        try {
            if (!file.getCanonicalPath().startsWith(dir.getCanonicalPath()) || !file.exists() || !file.isFile()) {
                return null;
            }
            return file;
        } catch (IOException e) {
            return null;
        }
    }

    public boolean deleteFile(String roomId, String filename) {
        File f = getFile(roomId, filename);
        if (f != null && f.delete()) {
            directionMap.remove(roomId + "/" + f.getName());
            return true;
        }
        return false;
    }

    public StoredFileInfo toFileInfo(String roomId, File file) {
        String name = file.getName();
        int dot = name.lastIndexOf('.');
        String ext = (dot >= 0 && dot < name.length() - 1)
                ? name.substring(dot + 1).toLowerCase(Locale.ROOT)
                : "";
        boolean isImage = ext.equals("jpg") || ext.equals("jpeg") || ext.equals("png")
                || ext.equals("gif") || ext.equals("webp") || ext.equals("bmp");
        boolean isVideo = ext.equals("mp4") || ext.equals("webm") || ext.equals("mkv")
                || ext.equals("mov") || ext.equals("avi");
        boolean isAudio = ext.equals("mp3") || ext.equals("wav") || ext.equals("ogg")
                || ext.equals("m4a") || ext.equals("flac") || ext.equals("aac");
        boolean isPdf = ext.equals("pdf");

        String url;
        try {
            String encName = URLEncoder.encode(name, "UTF-8").replace("+", "%20");
            String encRoom = URLEncoder.encode(roomId, "UTF-8").replace("+", "%20");
            url = "/api/download/" + encName + "?room=" + encRoom;
        } catch (Exception e) {
            url = "/api/download/" + name + "?room=" + roomId;
        }

        return new StoredFileInfo(
                name,
                file.length(),
                formatBytes(file.length()),
                file.lastModified(),
                isImage,
                isVideo,
                isAudio,
                isPdf,
                url,
                getDirection(roomId, name)
        );
    }

    public static String formatBytes(long bytes) {
        if (bytes <= 0) return "0 B";
        final double k = 1024.0;
        final String[] sizes = {"B", "KB", "MB", "GB", "TB"};
        int i = (int) Math.floor(Math.log10(bytes) / Math.log10(k));
        if (i < 0) i = 0;
        if (i >= sizes.length) i = sizes.length - 1;
        double val = bytes / Math.pow(k, i);
        return String.format(Locale.US, "%.2f %s", val, sizes[i]).replace(".00 ", " ");
    }
}
