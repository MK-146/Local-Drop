package com.localdrop.host;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Session tokens, names and other checks. Behaviour follows protocol/concepts.md. */
public final class SecurityManager {

    public static final String COOKIE_NAME = "localdrop_session";
    /** Longest stored name in bytes: leaves room for " (123)" under the 255 limit of file systems. */
    private static final int MAX_NAME_BYTES = 200;

    private static final Pattern ROOM_ID_PATTERN = Pattern.compile("^[a-zA-Z0-9_-]{3,24}$");
    private static final Pattern JSON_ROOM_PATTERN = Pattern.compile("\"roomId\"\\s*:\\s*\"([^\"]+)\"");
    private static final Pattern JSON_VERSION_PATTERN = Pattern.compile("\"v\"\\s*:\\s*(\\d+)");
    private static final Pattern RESERVED_NAME = Pattern.compile("(?i)(CON|PRN|AUX|NUL|COM\\d|LPT\\d) *(\\..*)?");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Map<String, String> SAFE_INLINE_MIME = new HashMap<>();

    static {
        SAFE_INLINE_MIME.put("jpg", "image/jpeg");
        SAFE_INLINE_MIME.put("jpeg", "image/jpeg");
        SAFE_INLINE_MIME.put("png", "image/png");
        SAFE_INLINE_MIME.put("gif", "image/gif");
        SAFE_INLINE_MIME.put("webp", "image/webp");
        SAFE_INLINE_MIME.put("bmp", "image/bmp");
        SAFE_INLINE_MIME.put("mp4", "video/mp4");
        SAFE_INLINE_MIME.put("webm", "video/webm");
        SAFE_INLINE_MIME.put("mov", "video/quicktime"); // iPhone videos
        SAFE_INLINE_MIME.put("mp3", "audio/mpeg");
        SAFE_INLINE_MIME.put("wav", "audio/wav");
        SAFE_INLINE_MIME.put("ogg", "audio/ogg");
        SAFE_INLINE_MIME.put("m4a", "audio/mp4");
        SAFE_INLINE_MIME.put("flac", "audio/flac");
        SAFE_INLINE_MIME.put("aac", "audio/aac");
    }

    public static final class SessionPayload {
        public final String roomId;
        public final int version;

        public SessionPayload(String roomId, int version) {
            this.roomId = roomId;
            this.version = version;
        }
    }

    private SecurityManager() {}

    public static String generatePin() {
        return String.valueOf(100000 + RANDOM.nextInt(900000));
    }

    public static byte[] generateSecret() {
        byte[] b = new byte[32];
        RANDOM.nextBytes(b);
        return b;
    }

    public static String signSession(byte[] secret, String roomId, int version) {
        String json = "{\"roomId\":\"" + roomId + "\",\"v\":" + version + ",\"iat\":" + System.currentTimeMillis() + "}";
        String data = Base64.getUrlEncoder().withoutPadding().encodeToString(json.getBytes(StandardCharsets.UTF_8));
        return data + "." + hmacSha256(secret, data);
    }

    public static SessionPayload verifySession(byte[] secret, String token) {
        if (token == null || token.isEmpty()) return null;
        int dot = token.indexOf('.');
        if (dot <= 0 || dot == token.length() - 1) return null;
        String data = token.substring(0, dot);
        String sig = token.substring(dot + 1);
        String expected = hmacSha256(secret, data);
        if (!MessageDigest.isEqual(sig.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8))) {
            return null;
        }
        try {
            String decoded = new String(Base64.getUrlDecoder().decode(data), StandardCharsets.UTF_8);
            Matcher mRoom = JSON_ROOM_PATTERN.matcher(decoded);
            Matcher mVer = JSON_VERSION_PATTERN.matcher(decoded);
            if (!mRoom.find() || !mVer.find() || !isValidRoomId(mRoom.group(1))) return null;
            return new SessionPayload(mRoom.group(1), Integer.parseInt(mVer.group(1)));
        } catch (Exception e) {
            return null;
        }
    }

    private static String hmacSha256(byte[] secret, String data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(data.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException("HMAC failure", e);
        }
    }

    public static boolean isValidRoomId(String roomId) {
        return roomId != null && ROOM_ID_PATTERN.matcher(roomId).matches();
    }

    /** Base name of a stored file to look up. Empty = refused. */
    public static String sanitizeFilename(String name) {
        if (name == null || name.indexOf('\0') >= 0) return "";
        String base = baseName(name);
        if (base.isEmpty() || base.startsWith(".") || base.matches(".*[<>:\"|?*].*")) return "";
        return base;
    }

    private static String baseName(String name) {
        return name.substring(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
    }

    /** Turns any name a device sends into one that works on Android, Windows, macOS and Linux. */
    public static String storageFilename(String name) {
        String base = baseName(name == null ? "" : name.trim());
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < base.length(); i++) {
            char c = base.charAt(i);
            // Text-direction marks can make "exe" look like "jpg"
            if (c == '\u200E' || c == '\u200F' || (c >= '\u202A' && c <= '\u202E') || (c >= '\u2066' && c <= '\u2069')) continue;
            sb.append(Character.isISOControl(c) || "<>:\"|?*".indexOf(c) >= 0 ? '_' : c);
        }
        String out = sb.toString().replaceAll("^\\s+", "").replaceAll("[ .]+$", "");
        if (out.isEmpty()) return "";
        if (out.startsWith(".") || out.equals("_rooms") || RESERVED_NAME.matcher(out).matches()) out = "_" + out;

        if (utf8Length(out) > MAX_NAME_BYTES) {
            int dot = out.lastIndexOf('.');
            String ext = dot > 0 && utf8Length(out.substring(dot)) <= 20 ? out.substring(dot) : "";
            String stem = out.substring(0, out.length() - ext.length());
            int room = MAX_NAME_BYTES - utf8Length(ext);
            while (utf8Length(stem) > room) {
                int cut = stem.length() - 1;
                if (cut > 0 && Character.isSurrogatePair(stem.charAt(cut - 1), stem.charAt(cut))) cut -= 1;
                stem = stem.substring(0, cut);
            }
            out = stem + ext;
        }
        return out;
    }

    private static int utf8Length(String s) {
        return s.getBytes(StandardCharsets.UTF_8).length;
    }

    public static String getSafeInlineMime(String filename) {
        int dot = filename.lastIndexOf('.');
        return dot < 0 ? null : SAFE_INLINE_MIME.get(filename.substring(dot + 1).toLowerCase(Locale.ROOT));
    }

    /** Browsers always send Origin with sockets and writes; it must be this server's own address. */
    public static boolean isAllowedOrigin(String originHeader, String hostHeader) {
        if (originHeader == null || originHeader.isEmpty()) return true; // apps and command line tools
        if (hostHeader == null || hostHeader.isEmpty()) return false;
        try {
            URI uri = new URI(originHeader);
            String scheme = uri.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return false;
            String authority = uri.getAuthority();
            return authority != null && authority.equalsIgnoreCase(hostHeader.trim());
        } catch (Exception e) {
            return false;
        }
    }

    /** Constant-time PIN comparison (does not leak how many digits matched). */
    public static boolean pinsMatch(String candidate, String actual) {
        if (candidate == null || actual == null || actual.isEmpty()) return false;
        try {
            byte[] a = MessageDigest.getInstance("SHA-256").digest(candidate.trim().getBytes(StandardCharsets.UTF_8));
            byte[] b = MessageDigest.getInstance("SHA-256").digest(actual.getBytes(StandardCharsets.UTF_8));
            return MessageDigest.isEqual(a, b);
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }
}
