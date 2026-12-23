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
import android.webkit.MimeTypeMap;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Locale;

/** Moves files between LocalDrop and the rest of the phone. */
final class PhoneFiles {

    private static final String FOLDER = "LocalDrop";
    private static final int BUFFER = 256 * 1024;

    interface Progress {
        void onProgress(String name, long done, long total);
    }

    private PhoneFiles() {}

    /** A file being written to Downloads/LocalDrop. Other apps see it only after {@link #commit}. */
    static final class Download implements AutoCloseable {
        private final Context context;
        private final Uri uri; // Android 10 and later
        private final File file; // Android 8 and 9
        private final OutputStream out;
        long written = 0;
        private boolean committed = false;

        Download(Context context, String originalName) throws IOException {
            this.context = context;
            String name = SecurityManager.storageFilename(originalName);
            if (name.isEmpty()) name = "file_" + System.currentTimeMillis();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                file = null;
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                v.put(MediaStore.Downloads.MIME_TYPE, mimeType(name));
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + FOLDER);
                v.put(MediaStore.Downloads.IS_PENDING, 1);
                try {
                    uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                } catch (RuntimeException e) {
                    throw new IOException(e);
                }
                OutputStream stream = uri == null ? null : context.getContentResolver().openOutputStream(uri);
                if (stream == null) throw new IOException("Downloads is not available");
                out = stream;
            } else {
                uri = null;
                File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), FOLDER);
                dir.mkdirs();
                int dot = name.lastIndexOf('.');
                String stem = dot > 0 ? name.substring(0, dot) : name;
                String ext = dot > 0 ? name.substring(dot) : "";
                File target = new File(dir, name);
                for (int i = 1; target.exists(); i++) target = new File(dir, stem + " (" + i + ")" + ext);
                file = target;
                out = new FileOutputStream(target);
            }
        }

        void write(byte[] buf, int length) throws IOException {
            out.write(buf, 0, length);
            written += length;
        }

        void commit() throws IOException {
            out.close();
            if (uri != null) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.IS_PENDING, 0);
                context.getContentResolver().update(uri, v, null, null);
            }
            committed = true;
        }

        @Override
        public void close() {
            try {
                out.close();
            } catch (IOException ignored) {
            }
            if (committed) return;
            if (uri != null) context.getContentResolver().delete(uri, null, null);
            else file.delete();
        }
    }

    static void copyToDownloads(Context context, File file) throws IOException {
        try (InputStream in = new FileInputStream(file); Download d = new Download(context, file.getName())) {
            copy(in, d.out, null, file.getName(), file.length());
            d.commit();
        }
    }

    /** Copies a file the user picked into the room. */
    static FileStore.StoredFileInfo importUri(Context context, FileStore store, String roomId, Uri uri, Progress progress)
            throws IOException {
        ContentResolver resolver = context.getContentResolver();
        String name = "file_" + System.currentTimeMillis();
        long size = -1;
        try (Cursor c = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                if (!c.isNull(0) && !c.getString(0).isEmpty()) name = c.getString(0);
                if (!c.isNull(1)) size = c.getLong(1);
            }
        }
        try (InputStream in = resolver.openInputStream(uri); FileStore.PartFile part = store.newPart(roomId)) {
            if (in == null) throw new IOException("Cannot read " + name);
            copy(in, part.stream(), progress, name, size);
            return store.toFileInfo(roomId, part.commit(name, FileStore.DIR_SENT));
        }
    }

    private static void copy(InputStream in, OutputStream out, Progress progress, String name, long total) throws IOException {
        byte[] buf = new byte[BUFFER];
        long done = 0;
        long lastNotify = 0;
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
            done += n;
            long now = System.currentTimeMillis();
            if (progress != null && now - lastNotify > 250) {
                lastNotify = now;
                progress.onProgress(name, done, total);
            }
        }
    }

    static String mimeType(String filename) {
        int dot = filename.lastIndexOf('.');
        String ext = dot < 0 ? "" : filename.substring(dot + 1).toLowerCase(Locale.ROOT);
        String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime != null ? mime : "application/octet-stream";
    }
}
