package com.localdrop.host;

import java.util.HashMap;
import java.util.Map;

/** Counts failures per key; after {@code max} of them the key is refused until the window ends. */
public final class RateLimiter {

    /** Above this many keys, expired ones are dropped on the next check (bounds memory). */
    private static final int PRUNE_THRESHOLD = 2000;

    private static final class Bucket {
        int count;
        long resetAt;
    }

    private final int max;
    private final long windowMs;
    private final Map<String, Bucket> buckets = new HashMap<>();

    public RateLimiter(int max, long windowMs) {
        this.max = max;
        this.windowMs = windowMs;
    }

    /** Seconds to wait, or 0 when the key may try. */
    public synchronized int retryAfterSec(String key) {
        final long now = System.currentTimeMillis();
        if (buckets.size() > PRUNE_THRESHOLD) {
            buckets.values().removeIf(b -> now > b.resetAt);
        }
        Bucket b = buckets.get(key);
        if (b == null || now > b.resetAt || b.count < max) return 0;
        return (int) Math.max(1L, (b.resetAt - now + 999) / 1000L);
    }

    public synchronized void record(String key) {
        long now = System.currentTimeMillis();
        Bucket b = buckets.get(key);
        if (b == null || now > b.resetAt) {
            b = new Bucket();
            b.resetAt = now + windowMs;
            buckets.put(key, b);
        }
        b.count += 1;
    }

    public synchronized void reset(String key) {
        buckets.remove(key);
    }
}
