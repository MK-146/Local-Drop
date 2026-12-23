package com.localdrop.host;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;

/** One WebSocket connection (RFC 6455): frames in, frames out through a queue. */
public final class WebSocketClient {

    public interface MessageListener {
        void onTextMessage(String text);
        void onClose();
    }

    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final int MAX_MESSAGE_BYTES = 1024 * 1024;
    /** A device this many messages behind is disconnected; its page reconnects and reloads. */
    private static final int QUEUE = 256;
    private static final byte[] STOP = new byte[0];

    private final Socket socket;
    private final InputStream in;
    private final OutputStream out;
    private final BlockingQueue<byte[]> outgoing = new LinkedBlockingQueue<>(QUEUE);
    private volatile boolean closed = false;

    public WebSocketClient(Socket socket, InputStream in, OutputStream out) {
        this.socket = socket;
        this.in = in;
        this.out = out;
    }

    public static String computeAcceptKey(String secWebSocketKey) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1")
                    .digest((secWebSocketKey.trim() + WS_GUID).getBytes(StandardCharsets.ISO_8859_1));
            return Base64.getEncoder().encodeToString(digest);
        } catch (Exception e) {
            throw new IllegalStateException("SHA-1 unavailable", e);
        }
    }

    /** Sends queued messages. A phone that left the network blocks only its own writer. */
    public void writeLoop() {
        try {
            for (;;) {
                byte[] frame = outgoing.take();
                if (frame == STOP) {
                    out.flush();
                    return;
                }
                out.write(frame);
                if (outgoing.isEmpty()) out.flush();
            }
        } catch (IOException | InterruptedException e) {
            // connection lost
        } finally {
            close();
        }
    }

    public void readLoop(MessageListener listener) {
        ByteArrayOutputStream message = null;
        try {
            while (!closed) {
                int b0 = readByte();
                int b1 = readByte();
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long length = b1 & 0x7F;
                int extra = length == 126 ? 2 : length == 127 ? 8 : 0;
                if (extra > 0) {
                    length = 0;
                    for (int i = 0; i < extra; i++) length = (length << 8) | readByte();
                }
                if (length < 0 || length > MAX_MESSAGE_BYTES) break;

                byte[] mask = new byte[4];
                if (masked) readFully(mask);
                byte[] payload = new byte[(int) length];
                readFully(payload);
                if (masked) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
                }

                if (opcode == 0x8) {
                    send(frame(0x8, payload.length >= 2 ? new byte[]{payload[0], payload[1]} : new byte[0]));
                    break;
                } else if (opcode == 0x9) {
                    send(frame(0xA, payload));
                } else if (opcode == 0x1 || (opcode == 0x0 && message != null)) {
                    if (opcode == 0x1) message = new ByteArrayOutputStream();
                    message.write(payload);
                    if (message.size() > MAX_MESSAGE_BYTES) break;
                    if (fin) {
                        String text = new String(message.toByteArray(), StandardCharsets.UTF_8);
                        message = null;
                        listener.onTextMessage(text);
                    }
                }
            }
        } catch (IOException ignored) {
            // connection lost, or silent for too long
        } finally {
            // Lets the writer send what is queued (such as the close frame) before the socket closes
            closed = true;
            if (!outgoing.offer(STOP)) close();
            listener.onClose();
        }
    }

    public void sendText(String text) {
        send(frame(0x1, text.getBytes(StandardCharsets.UTF_8)));
    }

    public void sendPing() {
        send(frame(0x9, new byte[0]));
    }

    private void send(byte[] frame) {
        if (!closed && !outgoing.offer(frame)) close();
    }

    public void close() {
        closed = true;
        outgoing.clear();
        outgoing.offer(STOP);
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }

    private static byte[] frame(int opcode, byte[] payload) {
        ByteArrayOutputStream f = new ByteArrayOutputStream(payload.length + 10);
        int len = payload.length;
        f.write(0x80 | opcode);
        if (len <= 125) {
            f.write(len);
        } else {
            int extra = len <= 65535 ? 2 : 8;
            f.write(extra == 2 ? 126 : 127);
            for (int i = extra - 1; i >= 0; i--) f.write((int) (((long) len >> (i * 8)) & 0xFF));
        }
        f.write(payload, 0, len);
        return f.toByteArray();
    }

    private int readByte() throws IOException {
        int b = in.read();
        if (b < 0) throw new EOFException();
        return b;
    }

    private void readFully(byte[] buf) throws IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) throw new EOFException();
            off += n;
        }
    }
}
