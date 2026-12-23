package com.localdrop.host;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.Base64;
import org.json.JSONObject;

/** Keeps the main room's PIN and session key across restarts, so phones stay paired. */
final class PairingState {
    final String pin;
    final byte[] secret;
    final int sessionVersion;

    PairingState(String pin, byte[] secret, int sessionVersion) {
        this.pin = pin;
        this.secret = secret;
        this.sessionVersion = sessionVersion;
    }

    /** Null when the file is missing or damaged (the server then starts fresh). */
    static PairingState load(File file) {
        if (file == null || !file.isFile()) return null;
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[4096];
            int n = in.read(buf);
            JSONObject o = new JSONObject(new String(buf, 0, Math.max(n, 0), StandardCharsets.UTF_8));
            String pin = o.getString("pin");
            byte[] secret = Base64.getDecoder().decode(o.getString("secret"));
            if (pin.length() < 4 || secret.length < 16) return null;
            return new PairingState(pin, secret, o.getInt("sessionVersion"));
        } catch (Exception e) {
            return null;
        }
    }

    /** Written to a temporary file first, so a crash never leaves half a file. */
    void save(File file) {
        File tmp = new File(file.getPath() + ".tmp");
        try {
            JSONObject o = new JSONObject();
            o.put("pin", pin);
            o.put("secret", Base64.getEncoder().encodeToString(secret));
            o.put("sessionVersion", sessionVersion);
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(o.toString().getBytes(StandardCharsets.UTF_8));
                out.getFD().sync();
            }
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
        } catch (Exception e) {
            // Only costs pairing again after the next start
            tmp.delete();
        }
    }
}
