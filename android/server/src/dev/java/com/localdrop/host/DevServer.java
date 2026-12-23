package com.localdrop.host;

import java.io.File;
import java.io.FileInputStream;

/** Runs the phone's server on a PC for the test suites. Same environment variables as the Rust server. */
public final class DevServer {
    public static void main(String[] args) throws Exception {
        HostConfig c = new HostConfig();
        c.port = Integer.parseInt(env("PORT", "5050"));
        c.hostname = "Dev Phone";
        c.publicMode = env("PUBLIC_MODE", "false").equals("true");
        c.trustProxy = !env("TRUST_PROXY", "0").equals("0");
        // The app never trusts localhost; the shared tests use it as "the host's own window"
        c.trustLocalhost = !c.publicMode;
        String pin = env("PIN", "");
        if (!pin.isEmpty()) c.pin = pin;
        String state = env("STATE_FILE", "");
        if (!state.isEmpty()) c.stateFile = new File(state);
        String max = env("MAX_FILE_SIZE_MB", "");
        if (!max.isEmpty()) c.maxFileSizeBytes = Long.parseLong(max) * 1024 * 1024;
        c.pinMaxAttempts = Integer.parseInt(env("PIN_RATE_LIMIT_MAX", "8"));
        c.pinWindowMs = Long.parseLong(env("PIN_RATE_LIMIT_WINDOW_MS", "300000"));
        c.roomCreateMax = Integer.parseInt(env("ROOM_CREATE_RATE_LIMIT_MAX", "20"));
        String webUi = env("WEB_UI_DIR", "../web-ui");
        new LocalDropServer(c, name -> new FileInputStream(new File(webUi, name)),
                new FileStore(new File(env("RECEIVED_DIR", "received"))), new RoomManager(c),
                new LocalDropServer.StateListener() {
                    @Override public void onStateChanged() {}
                    @Override public void onTransferProgress(boolean active, String direction, String name, long done, long total) {}
                    @Override public void onFileReceived(File file) {}
                }).start();
        Thread.sleep(Long.MAX_VALUE);
    }

    private static String env(String name, String fallback) {
        String v = System.getenv(name);
        return v == null ? fallback : v;
    }
}
