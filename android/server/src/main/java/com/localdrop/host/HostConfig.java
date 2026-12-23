package com.localdrop.host;

import java.io.File;

/** Settings of the server. The defaults are what the app uses; tests change them. */
public final class HostConfig {
    public int port = 5050;
    public String hostname = "Android Host";
    /** Where the PIN and pairing key are kept between starts, or null to start fresh each time. */
    public File stateFile = null;
    /** Fixed PIN for tests, or null for the saved or a random one. */
    public String pin = null;
    /**
     * Requests from this device itself need no PIN. Off in the app: every other app on the
     * phone can reach localhost too.
     */
    public boolean trustLocalhost = false;
    /** Anyone may create rooms and there is no main room (used by the contract tests). */
    public boolean publicMode = false;
    /** Believe X-Forwarded-For (used by the contract tests). */
    public boolean trustProxy = false;
    public long maxFileSizeBytes = 100L * 1024 * 1024 * 1024;
    public int maxFilesPerUpload = 50;
    public int pinMaxAttempts = 8;
    public long pinWindowMs = 5 * 60 * 1000L;
    public int roomCreateMax = 20;
}
