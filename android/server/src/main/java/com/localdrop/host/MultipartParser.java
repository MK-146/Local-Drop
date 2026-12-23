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

    /** Receives file parts one after another. */
    public interface PartHandler {
        OutputStream openFile(String originalFilename) throws IOException;
        void onProgress(long bytesWritten) throws IOException;
        void onFileComplete(long bytesWritten) throws IOException;
    }

    /** The body does not follow the multipart format, or ended too early. */
    public static final class FormatException extends IOException {
        public FormatException(String message) {
            super(message);
        }
    }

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

    /** {@code in} must end where the request body ends. */
    public static void parse(InputStream in, String boundary, PartHandler handler)
            throws IOException {
        if (boundary == null || boundary.isEmpty()) {
            throw new FormatException("Missing multipart boundary");
        }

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
                throw new FormatException("Initial multipart boundary not found");
            }
            bufLen += read;
        }

        // Process parts loop
        while (true) {
            // Ensure at least 2 bytes follow the boundary ("\r\n" or "--")
            while (bufLen < 2) {
                int read = in.read(buf, bufLen, buf.length - bufLen);
                if (read < 0) throw new FormatException("Unexpected end after boundary");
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
                throw new FormatException("Malformed boundary terminator");
            }

            // Read part headers up to "\r\n\r\n"
            byte[] headerSep = new byte[]{'\r', '\n', '\r', '\n'};
            int headerEnd;
            while ((headerEnd = indexOf(buf, bufLen, headerSep)) < 0) {
                if (bufLen > 32 * 1024) {
                    throw new FormatException("Part headers too large");
                }
                int read = in.read(buf, bufLen, buf.length - bufLen);
                if (read < 0) {
                    throw new FormatException("Unexpected EOF inside part headers");
                }
                bufLen += read;
            }

            String headersStr = new String(buf, 0, headerEnd, StandardCharsets.UTF_8);
            bufLen = shiftLeft(buf, bufLen, headerEnd + headerSep.length);

            String filename = extractMatch(FILENAME_PATTERN, headersStr);

            OutputStream out = null;
            long written = 0;
            boolean isFile = filename != null && !filename.isEmpty();

            if (isFile) out = handler.openFile(filename);

            int keepTail = nextBoundary.length - 1;
            while (true) {
                int bIdx = indexOf(buf, bufLen, nextBoundary);
                int write = bIdx >= 0 ? bIdx : Math.max(0, bufLen - keepTail);
                if (out != null && write > 0) {
                    out.write(buf, 0, write);
                    written += write;
                    handler.onProgress(written);
                }
                if (bIdx >= 0) {
                    bufLen = shiftLeft(buf, bufLen, bIdx + nextBoundary.length);
                    break;
                }
                bufLen = shiftLeft(buf, bufLen, write);

                int read = in.read(buf, bufLen, buf.length - bufLen);
                if (read < 0) {
                    throw new FormatException("Unexpected EOF inside multipart body");
                }
                bufLen += read;
            }
            if (isFile) handler.onFileComplete(written);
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
}
