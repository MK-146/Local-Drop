package com.localdrop.host;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;

/**
 * Lightweight RFC 6455 WebSocket handshake & frame codec in pure Java.
 */
public final class WebSocketClient {

    public interface MessageListener {
        void onTextMessage(String text);
        void onClose();
    }

    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final int MAX_FRAME_BYTES = 1024 * 1024; // 1 MB max text/control message

    private final InputStream in;
    private final OutputStream out;
    private final Object writeLock = new Object();
    private volatile boolean closed = false;

    public WebSocketClient(InputStream in, OutputStream out) {
        this.in = in;
        this.out = out;
    }

    public static String computeAcceptKey(String secWebSocketKey) {
        try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            byte[] digest = sha1.digest((secWebSocketKey.trim() + WS_GUID).getBytes(StandardCharsets.ISO_8859_1));
            return Base64.getEncoder().encodeToString(digest);
        } catch (Exception e) {
            throw new IllegalStateException("SHA-1 unavailable", e);
        }
    }

    public void readLoop(MessageListener listener) {
        ByteArrayOutputStream fragmentedBuffer = null;
        try {
            while (!closed) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = in.read();
                if (b1 < 0) break;

                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long payloadLen = b1 & 0x7F;

                if (payloadLen == 126) {
                    payloadLen = ((readByte() & 0xFF) << 8) | (readByte() & 0xFF);
                } else if (payloadLen == 127) {
                    payloadLen = 0;
                    for (int i = 0; i < 8; i++) {
                        payloadLen = (payloadLen << 8) | (readByte() & 0xFF);
                    }
                }

                if (payloadLen < 0 || payloadLen > MAX_FRAME_BYTES) {
                    close();
                    break;
                }

                byte[] maskKey = null;
                if (masked) {
                    maskKey = new byte[4];
                    readFully(maskKey);
                }

                byte[] payload = new byte[(int) payloadLen];
                if (payload.length > 0) {
                    readFully(payload);
                    if (masked) {
                        for (int i = 0; i < payload.length; i++) {
                            payload[i] = (byte) (payload[i] ^ maskKey[i % 4]);
                        }
                    }
                }

                if (opcode == 0x8) { // Close
                    close();
                    break;
                } else if (opcode == 0x9) { // Ping -> respond Pong
                    sendFrame(0xA, payload);
                } else if (opcode == 0xA) { // Pong
                    // ignore
                } else if (opcode == 0x1 || opcode == 0x0) { // Text or Continuation
                    if (opcode == 0x1 && fin && fragmentedBuffer == null) {
                        listener.onTextMessage(new String(payload, StandardCharsets.UTF_8));
                    } else {
                        if (fragmentedBuffer == null) fragmentedBuffer = new ByteArrayOutputStream();
                        fragmentedBuffer.write(payload);
                        if (fragmentedBuffer.size() > MAX_FRAME_BYTES) {
                            close();
                            break;
                        }
                        if (fin) {
                            String fullMsg = fragmentedBuffer.toString(StandardCharsets.UTF_8.name());
                            fragmentedBuffer = null;
                            listener.onTextMessage(fullMsg);
                        }
                    }
                }
            }
        } catch (IOException ignored) {
        } finally {
            closed = true;
            listener.onClose();
        }
    }

    public void sendText(String text) throws IOException {
        sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
    }

    public void sendPing() throws IOException {
        sendFrame(0x9, new byte[0]);
    }

    public void close() {
        if (closed) return;
        closed = true;
        try {
            sendFrame(0x8, new byte[0]);
        } catch (IOException ignored) {
        }
    }

    private void sendFrame(int opcode, byte[] payload) throws IOException {
        synchronized (writeLock) {
            if (closed && opcode != 0x8) return;
            out.write(0x80 | (opcode & 0x0F));
            int len = payload.length;
            if (len <= 125) {
                out.write(len);
            } else if (len <= 65535) {
                out.write(126);
                out.write((len >> 8) & 0xFF);
                out.write(len & 0xFF);
            } else {
                out.write(127);
                for (int i = 7; i >= 0; i--) {
                    out.write((int) ((len >> (i * 8)) & 0xFF));
                }
            }
            if (len > 0) {
                out.write(payload);
            }
            out.flush();
        }
    }

    private int readByte() throws IOException {
        int b = in.read();
        if (b < 0) throw new EOFException("Unexpected EOF");
        return b;
    }

    private void readFully(byte[] buf) throws IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) throw new EOFException("Unexpected EOF");
            off += n;
        }
    }
}
