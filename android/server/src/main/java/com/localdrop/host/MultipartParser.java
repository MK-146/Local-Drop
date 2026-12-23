package com.localdrop.host;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure Java streaming multipart/form-data parser.
 * Streams file parts directly to an OutputStream without loading files into RAM.
 */
public final class MultipartParser {

    public interface PartHandler {
        OutputStream openOutputStream(String fieldName, String originalFilename) throws IOException;
        void onPartProgress(String fieldName, String originalFilename, long bytesWritten);
        void onPartCompleted(String fieldName, String originalFilename, long bytesWritten) throws IOException;
        void onPartAborted(String fieldName, String originalFilename);
    }

    private static final Pattern NAME_PATTERN = Pattern.compile("name=\"([^\"]+)\"");
    private static final Pattern FILENAME_PATTERN = Pattern.compile("filename=\"([^\"]*)\"");
    private static final int READ_CHUNK = 128 * 1024;

    private MultipartParser() {}

    public static String extractBoundary(String contentType) {
        if (contentType == null) return null;
        for (String part : contentType.split(";")) {
            String trimmed = part.trim();
            if (trimmed.toLowerCase().startsWith("boundary=")) {
                String val = trimmed.substring("boundary=".length()).trim();
                if (val.startsWith("\"") && val.endsWith("\"") && val.length() >= 2) {
                    val = val.substring(1, val.length() - 1);
                }
                return val;
            }
        }
        return null;
    }

    public static void parse(InputStream rawInput, long contentLength, String boundary, PartHandler handler)
            throws IOException {
        if (boundary == null || boundary.isEmpty()) {
            throw new IOException("Missing multipart boundary");
        }

        InputStream in = contentLength >= 0 ? new BoundedInputStream(rawInput, contentLength) : rawInput;
        byte[] firstBoundary = ("--" + boundary).getBytes(StandardCharsets.ISO_8859_1);
        byte[] nextBoundary = ("\r\n--" + boundary).getBytes(StandardCharsets.ISO_8859_1);

        byte[] buf = new byte[READ_CHUNK + nextBoundary.length + 16];
        int bufLen = 0;

        // Advance to initial boundary "--<boundary>"
        while (true) {
            int idx = indexOf(buf, bufLen, firstBoundary);
            if (idx >= 0) {
                int consume = idx + firstBoundary.length;
                bufLen = shiftLeft(buf, bufLen, consume);
                break;
            }
            if (bufLen > firstBoundary.length) {
                int drop = bufLen - firstBoundary.length;
                bufLen = shiftLeft(buf, bufLen, drop);
            }
            int read = in.read(buf, bufLen, buf.length - bufLen);
            if (read < 0) {
                throw new IOException("Initial multipart boundary not found");
            }
            bufLen += read;
        }

        // Process parts loop
        while (true) {
            // Ensure at least 2 bytes follow the boundary ("\r\n" or "--")
            while (bufLen < 2) {
                int read = in.read(buf, bufLen, buf.length - bufLen);
                if (read < 0) return;
                bufLen += read;
            }

            if (buf[0] == '-' && buf[1] == '-') {
                // Reached closing boundary "--"
                return;
            }
            if (buf[0] == '\r' && buf[1] == '\n') {
                bufLen = shiftLeft(buf, bufLen, 2);
            } else if (buf[0] == '\n') {
                bufLen = shiftLeft(buf, bufLen, 1);
            } else {
                throw new IOException("Malformed boundary terminator");
            }

            // Read part headers up to "\r\n\r\n"
            byte[] headerSep = new byte[]{'\r', '\n', '\r', '\n'};
            int headerEnd;
            while ((headerEnd = indexOf(buf, bufLen, headerSep)) < 0) {
                if (bufLen > 32 * 1024) {
                    throw new IOException("Part headers too large");
                }
                int read = in.read(buf, bufLen, buf.length - bufLen);
                if (read < 0) {
                    throw new IOException("Unexpected EOF inside part headers");
                }
                bufLen += read;
            }

            String headersStr = new String(buf, 0, headerEnd, StandardCharsets.UTF_8);
            bufLen = shiftLeft(buf, bufLen, headerEnd + headerSep.length);

            String fieldName = extractMatch(NAME_PATTERN, headersStr);
            String filename = extractMatch(FILENAME_PATTERN, headersStr);

            OutputStream out = null;
            long written = 0;
            boolean isFile = filename != null && !filename.isEmpty();

            if (isFile) {
                out = handler.openOutputStream(fieldName, filename);
            }

            try {
                int keepTail = nextBoundary.length - 1;
                long lastProgressBytes = 0;
                while (true) {
                    int bIdx = indexOf(buf, bufLen, nextBoundary);
                    if (bIdx >= 0) {
                        if (out != null && bIdx > 0) {
                            out.write(buf, 0, bIdx);
                            written += bIdx;
                        }
                        bufLen = shiftLeft(buf, bufLen, bIdx + nextBoundary.length);
                        break;
                    }

                    if (bufLen > keepTail) {
                        int safeToWrite = bufLen - keepTail;
                        if (out != null) {
                            out.write(buf, 0, safeToWrite);
                            written += safeToWrite;
                            if (written - lastProgressBytes >= 262144) {
                                lastProgressBytes = written;
                                handler.onPartProgress(fieldName, filename, written);
                            }
                        }
                        bufLen = shiftLeft(buf, bufLen, safeToWrite);
                    }

                    int read = in.read(buf, bufLen, buf.length - bufLen);
                    if (read < 0) {
                        throw new IOException("Unexpected EOF inside multipart body");
                    }
                    bufLen += read;
                }

                if (out != null) {
                    out.flush();
                    out.close();
                    out = null;
                    handler.onPartCompleted(fieldName, filename, written);
                }
            } catch (IOException | RuntimeException ex) {
                if (out != null) {
                    try { out.close(); } catch (IOException ignored) {}
                    handler.onPartAborted(fieldName, filename);
                }
                throw ex;
            }
        }
    }

    private static String extractMatch(Pattern pattern, String text) {
        Matcher m = pattern.matcher(text);
        return m.find() ? m.group(1) : null;
    }

    private static int indexOf(byte[] haystack, int len, byte[] needle) {
        if (len < needle.length) return -1;
        int limit = len - needle.length;
        outer:
        for (int i = 0; i <= limit; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) {
                    continue outer;
                }
            }
            return i;
        }
        return -1;
    }

    private static int shiftLeft(byte[] buf, int bufLen, int count) {
        int remaining = bufLen - count;
        if (remaining > 0) {
            System.arraycopy(buf, count, buf, 0, remaining);
        }
        return Math.max(0, remaining);
    }

    private static final class BoundedInputStream extends InputStream {
        private final InputStream delegate;
        private long remaining;

        BoundedInputStream(InputStream delegate, long remaining) {
            this.delegate = delegate;
            this.remaining = remaining;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = delegate.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int toRead = (int) Math.min(len, remaining);
            int n = delegate.read(b, off, toRead);
            if (n > 0) remaining -= n;
            return n;
        }
    }
}
