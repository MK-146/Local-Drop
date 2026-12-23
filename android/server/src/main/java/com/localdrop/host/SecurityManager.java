package com.localdrop.host;

import java.io.File;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public final class SecurityManager {

    public static final String COOKIE_NAME = "localdrop_session";
    private static final int MAX_ATTEMPTS = 8;
    private static final long WINDOW_MS = 5 * 60 * 1000L;
    // Above this many buckets, expired ones are dropped on the next check (bounds memory)
    private static final int PRUNE_THRESHOLD = 2000;
    private static final Pattern ROOM_ID_PATTERN = Pattern.compile("^[a-zA-Z0-9_-]{3,24}$");
    private static final Pattern JSON_ROOM_PATTERN = Pattern.compile("\"roomId\"\\s*:\\s*\"([^\"]+)\"");
    private static final Pattern JSON_VERSION_PATTERN = Pattern.compile("\"v\"\\s*:\\s*(\\d+)");

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final byte[] SECRET_KEY = new byte[32];
    private static final Map<String, String> SAFE_INLINE_MIME = new HashMap<>();
    private static final ConcurrentHashMap<String, RateBucket> RATE_BUCKETS = new ConcurrentHashMap<>();

    static {
        RANDOM.nextBytes(SECRET_KEY);
        SAFE_INLINE_MIME.put("jpg", "image/jpeg");
        SAFE_INLINE_MIME.put("jpeg", "image/jpeg");
        SAFE_INLINE_MIME.put("png", "image/png");
        SAFE_INLINE_MIME.put("gif", "image/gif");
        SAFE_INLINE_MIME.put("webp", "image/webp");
        SAFE_INLINE_MIME.put("bmp", "image/bmp");
        SAFE_INLINE_MIME.put("mp4", "video/mp4");
        SAFE_INLINE_MIME.put("webm", "video/webm");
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

    public static final class RateCheckResult {
        public final boolean allowed;
        public final int retryAfterSec;

        public RateCheckResult(boolean allowed, int retryAfterSec) {
            this.allowed = allowed;
            this.retryAfterSec = retryAfterSec;
        }
    }

    /** Outcome of a PIN check. {@code limited} means refused without looking at the PIN. */
    public static final class PinCheck {
        public final boolean ok;
        public final boolean limited;
        public final int retryAfterSec;

        PinCheck(boolean ok, boolean limited, int retryAfterSec) {
            this.ok = ok;
            this.limited = limited;
            this.retryAfterSec = retryAfterSec;
        }
    }

    private static final class RateBucket {
        int count;
        long resetAt;

        RateBucket(int count, long resetAt) {
            this.count = count;
            this.resetAt = resetAt;
        }
    }

    private SecurityManager() {}

    public static String generatePin() {
        int num = 100000 + RANDOM.nextInt(900000);
        return String.valueOf(num);
    }

    public static String signSession(String roomId, int version) {
        String safeRoom = roomId.replaceAll("[^a-zA-Z0-9_-]", "");
        String json = "{\"roomId\":\"" + safeRoom + "\",\"v\":" + version + ",\"iat\":" + System.currentTimeMillis() + "}";
        String data = Base64.getUrlEncoder().withoutPadding().encodeToString(json.getBytes(StandardCharsets.UTF_8));
        String sig = hmacSha256(data);
        return data + "." + sig;
    }

    public static SessionPayload verifySession(String token) {
        if (token == null || token.isEmpty()) return null;
        int dot = token.indexOf('.');
        if (dot <= 0 || dot == token.length() - 1) return null;
        String data = token.substring(0, dot);
        String sig = token.substring(dot + 1);
        String expected = hmacSha256(data);

        if (!MessageDigest.isEqual(sig.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8))) {
            return null;
        }

        try {
            String decoded = new String(Base64.getUrlDecoder().decode(data), StandardCharsets.UTF_8);
            Matcher mRoom = JSON_ROOM_PATTERN.matcher(decoded);
            Matcher mVer = JSON_VERSION_PATTERN.matcher(decoded);
            if (!mRoom.find() || !mVer.find()) return null;
            String roomId = mRoom.group(1);
            int version = Integer.parseInt(mVer.group(1));
            if (!isValidRoomId(roomId)) return null;
            return new SessionPayload(roomId, version);
        } catch (Exception e) {
            return null;
        }
    }

    private static String hmacSha256(String data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(SECRET_KEY, "HmacSHA256"));
            byte[] raw = mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
        } catch (Exception e) {
            throw new IllegalStateException("HMAC failure", e);
        }
    }

    public static boolean isValidRoomId(String roomId) {
        return roomId != null && ROOM_ID_PATTERN.matcher(roomId).matches();
    }

    public static String sanitizeFilename(String name) {
        if (name == null) return "";
        String cleaned = name.replace("\u0000", "").trim();
        if (cleaned.isEmpty()) return "";
        // Normalize Windows and POSIX slashes to extract basename safely
        int lastSlash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
        String base = lastSlash >= 0 ? cleaned.substring(lastSlash + 1) : cleaned;
        base = new File(base).getName();
        if (base.isEmpty() || ".".equals(base) || "..".equals(base)) return "";
        return base;
    }

    public static String getSafeInlineMime(String filename) {
        if (filename == null) return null;
        int dot = filename.lastIndexOf('.');
        if (dot < 0 || dot == filename.length() - 1) return null;
        String ext = filename.substring(dot + 1).toLowerCase(Locale.ROOT);
        return SAFE_INLINE_MIME.get(ext);
    }

    public static boolean isAllowedWsOrigin(String originHeader, String hostHeader) {
        if (originHeader == null || originHeader.isEmpty()) {
            return true; // Non-browser clients may omit Origin; browsers always send it
        }
        if (hostHeader == null || hostHeader.isEmpty()) return false;
        try {
            URI uri = new URI(originHeader);
            String scheme = uri.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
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

    /**
     * The single place a PIN is checked. Every entry point (POST /api/auth/verify,
     * X-Session-PIN header, WebSocket auth) must call this so they share one
     * brute-force counter per (client IP, room). See protocol/concepts.md.
     *
     * @param roomId    id of the existing room, or null if the room does not exist
     * @param actualPin the room's PIN, or null if the room does not exist
     */
    public static synchronized PinCheck checkPin(String remoteIp, String roomId, String actualPin, String candidate) {
        // Unknown rooms share one bucket so random room ids cannot grow the map
        String key = "pin:" + remoteIp + ":" + (roomId != null ? roomId : "?unknown");
        RateCheckResult limit = checkRateLimit(key);
        if (!limit.allowed) {
            return new PinCheck(false, true, limit.retryAfterSec);
        }
        if (roomId != null && pinsMatch(candidate, actualPin)) {
            resetRateLimit(key);
            return new PinCheck(true, false, 0);
        }
        recordFailure(key);
        return new PinCheck(false, false, 0);
    }

    public static synchronized RateCheckResult checkRateLimit(String key) {
        long now = System.currentTimeMillis();
        if (RATE_BUCKETS.size() > PRUNE_THRESHOLD) {
            RATE_BUCKETS.values().removeIf(b -> now > b.resetAt);
        }
        RateBucket bucket = RATE_BUCKETS.get(key);
        if (bucket == null || now > bucket.resetAt) {
            RATE_BUCKETS.put(key, new RateBucket(0, now + WINDOW_MS));
            return new RateCheckResult(true, 0);
        }
        if (bucket.count >= MAX_ATTEMPTS) {
            int retrySec = (int) Math.max(1L, (bucket.resetAt - now) / 1000L);
            return new RateCheckResult(false, retrySec);
        }
        return new RateCheckResult(true, 0);
    }

    public static synchronized void recordFailure(String key) {
        long now = System.currentTimeMillis();
        RateBucket bucket = RATE_BUCKETS.get(key);
        if (bucket == null || now > bucket.resetAt) {
            RATE_BUCKETS.put(key, new RateBucket(1, now + WINDOW_MS));
        } else {
            bucket.count += 1;
        }
    }

    public static synchronized void resetRateLimit(String key) {
        RATE_BUCKETS.remove(key);
    }
}
