package com.localdrop.host;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * HTTP/1.1 and WebSocket server in plain Java. Behaviour follows protocol/ in the repo and is
 * checked by tests/contract and tests/scenarios.
 */
public class LocalDropServer {

    public interface StateListener {
        void onStateChanged();

        /** {@code active} is false when the last running transfer has ended. */
        void onTransferProgress(boolean active, String direction, String filename, long bytesDone, long totalBytes);

        /** A file from another device is complete. */
        void onFileReceived(File file);
    }

    /** Files of the web UI. */
    public interface Assets {
        InputStream open(String name) throws IOException;
    }

    private static final int MAX_CONNECTIONS = 256;
    private static final int MAX_HEAD_BYTES = 64 * 1024;
    private static final int MAX_JSON_BYTES = 1024 * 1024;
    /** A connection that is silent this long is gone (phone left the Wi-Fi). */
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final int WS_PING_SEC = 25;
    private static final int PROGRESS_EVERY_MS = 250;
    private static final int COPY_BUFFER = 256 * 1024;
    /** Kept free so a full phone does not misbehave. */
    private static final long SPARE_BYTES = 50L * 1024 * 1024;
    private static final String CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            + "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; "
            + "base-uri 'self'; frame-ancestors 'none'";

    private static final class ClientSession {
        final String id = UUID.randomUUID().toString();
        final WebSocketClient ws;
        final String defaultName;
        final String defaultType;
        volatile String roomId;
        volatile boolean authorized;

        ClientSession(WebSocketClient ws, String[] device) {
            this.ws = ws;
            this.defaultName = device[0];
            this.defaultType = device[1];
        }
    }

    /** Ends the request with this status and JSON error. */
    private static final class HttpError extends Exception {
        final int status;
        final int retryAfterSec;
        final boolean needAuth;

        HttpError(int status, String message) {
            this(status, message, 0, false);
        }

        HttpError(int status, String message, int retryAfterSec, boolean needAuth) {
            super(message);
            this.status = status;
            this.retryAfterSec = retryAfterSec;
            this.needAuth = needAuth;
        }
    }

    /** The request body: ends after Content-Length bytes. */
    private static final class Body extends InputStream {
        private final InputStream in;
        long remaining;

        Body(InputStream in, long length) {
            this.in = in;
            this.remaining = length;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = in.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int n = in.read(b, off, (int) Math.min(len, remaining));
            if (n > 0) remaining -= n;
            return n;
        }
    }

    private static final class Request {
        String method;
        String path;
        Map<String, String> query;
        final Map<String, String> headers = new HashMap<>();
        Map<String, String> cookies;
        String ip;
        boolean fromThisDevice;
        Body body;
        OutputStream out;

        String header(String name) {
            return headers.get(name);
        }
    }

    private final HostConfig config;
    private final Assets assets;
    private final FileStore fileStore;
    private final RoomManager roomManager;
    private final StateListener listener;
    private final RateLimiter pinLimiter;
    private final RateLimiter createLimiter;

    private volatile boolean running = false;
    private long startedAt;
    private ServerSocket serverSocket;
    private ExecutorService executor;
    private ScheduledExecutorService heartbeat;
    private final Set<Socket> sockets = Collections.newSetFromMap(new ConcurrentHashMap<>());
    private final ConcurrentHashMap<String, ClientSession> wsClients = new ConcurrentHashMap<>();
    private final AtomicInteger activeTransfers = new AtomicInteger();

    public LocalDropServer(HostConfig config, Assets assets, FileStore fileStore, RoomManager roomManager, StateListener listener) {
        this.config = config;
        this.assets = assets;
        this.fileStore = fileStore;
        this.roomManager = roomManager;
        this.listener = listener;
        this.pinLimiter = new RateLimiter(config.pinMaxAttempts, config.pinWindowMs);
        this.createLimiter = new RateLimiter(config.roomCreateMax, config.pinWindowMs);
    }

    // ---------- lifecycle ----------

    public synchronized void start() throws IOException {
        if (running) return;
        final ServerSocket listening = new ServerSocket();
        try {
            listening.setReuseAddress(true); // starting again right after a stop
            listening.bind(new InetSocketAddress("0.0.0.0", config.port), 64);
        } catch (IOException e) {
            listening.close();
            throw e;
        }
        final ExecutorService pool = Executors.newCachedThreadPool();
        serverSocket = listening;
        executor = pool;
        running = true;
        startedAt = System.currentTimeMillis();
        pool.execute(() -> acceptLoop(listening, pool));

        heartbeat = Executors.newSingleThreadScheduledExecutor();
        heartbeat.scheduleAtFixedRate(() -> {
            for (ClientSession cs : wsClients.values()) cs.ws.sendPing();
        }, WS_PING_SEC, WS_PING_SEC, TimeUnit.SECONDS);
        listener.onStateChanged();
    }

    private void acceptLoop(ServerSocket listening, ExecutorService pool) {
        while (!listening.isClosed()) {
            Socket socket = null;
            try {
                socket = listening.accept();
                if (sockets.size() >= MAX_CONNECTIONS) {
                    socket.close();
                    continue;
                }
                sockets.add(socket);
                socket.setTcpNoDelay(true);
                socket.setSoTimeout(READ_TIMEOUT_MS);
                final Socket accepted = socket;
                pool.execute(() -> {
                    try {
                        handleConnection(accepted);
                    } finally {
                        closeQuietly(accepted);
                    }
                });
            } catch (IOException | RejectedExecutionException e) {
                if (socket != null) closeQuietly(socket);
                try {
                    Thread.sleep(100); // e.g. out of file handles: do not spin
                } catch (InterruptedException stop) {
                    return;
                }
            }
        }
    }

    public synchronized void stop() {
        if (!running) return;
        running = false;
        heartbeat.shutdownNow();
        try {
            serverSocket.close();
        } catch (IOException ignored) {
        }
        for (Socket s : sockets) closeQuietly(s);
        executor.shutdownNow();
        listener.onStateChanged();
    }

    private void closeQuietly(Socket socket) {
        sockets.remove(socket);
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }

    public boolean isRunning() {
        return running;
    }

    // ---------- called by the app ----------

    public void notifyFilesAdded(String roomId, List<FileStore.StoredFileInfo> files) {
        if (files.isEmpty()) return;
        JSONArray arr = new JSONArray();
        for (FileStore.StoredFileInfo f : files) arr.put(fileJson(f));
        broadcast(roomId, "files_received", json("files", arr));
        listener.onStateChanged();
    }

    public void notifyFileDeleted(String roomId, String filename) {
        broadcast(roomId, "file_deleted", json("name", filename));
        listener.onStateChanged();
    }

    public void notifyClipboardAdded(String roomId, RoomManager.ClipboardEntry item) {
        broadcast(roomId, "clipboard_update", json("item", clipJson(item)));
        listener.onStateChanged();
    }

    public void notifyClipboardCleared(String roomId) {
        broadcast(roomId, "clipboard_cleared", new JSONObject());
        listener.onStateChanged();
    }

    /** After a PIN change: every device must pair again. */
    public void kickRoom(String roomId) {
        RoomManager.RoomState room = roomManager.getRoom(roomId);
        for (ClientSession cs : wsClients.values()) {
            if (cs.authorized && roomId.equals(cs.roomId)) {
                cs.authorized = false;
                if (room != null) room.devices.remove(cs.id);
                sendEvent(cs.ws, "pin_changed", json("roomId", roomId));
            }
        }
    }

    // ---------- HTTP ----------

    private void handleConnection(Socket socket) {
        Request req = null;
        try {
            InputStream in = new BufferedInputStream(socket.getInputStream(), 64 * 1024);
            OutputStream out = new BufferedOutputStream(socket.getOutputStream(), 64 * 1024);
            req = new Request();
            req.out = out;
            req.body = new Body(in, 0);
            try {
                if (!readHead(in, req, socket)) return;
                if ("websocket".equalsIgnoreCase(req.header("upgrade")) && "GET".equals(req.method)) {
                    handleWebSocket(socket, in, req);
                    return;
                }
                if (req.path.startsWith("/api/") && !"GET".equals(req.method) && !"HEAD".equals(req.method)
                        && !SecurityManager.isAllowedOrigin(req.header("origin"), req.header("host"))) {
                    throw new HttpError(403, "Request from another site refused");
                }
                route(req);
            } catch (HttpError e) {
                JSONObject json = json("success", false, "error", e.getMessage());
                if (e.needAuth) json = json("error", e.getMessage(), "needAuth", true, "publicMode", config.publicMode);
                Map<String, String> extra = new HashMap<>();
                if (e.retryAfterSec > 0) extra.put("Retry-After", String.valueOf(e.retryAfterSec));
                respond(req, e.status, "application/json; charset=utf-8", json.toString().getBytes(StandardCharsets.UTF_8), extra);
            }
            out.flush();
            drain(socket, req.body);
        } catch (IOException e) {
            // The other device went away
        } catch (RuntimeException e) {
            System.err.println("LocalDrop request failed: " + e);
            try {
                if (req != null) sendJson(req, 500, json("error", "Internal server error"));
            } catch (IOException ignored) {
            }
        }
    }

    /**
     * When a request is refused early, its body is still arriving. Closing now would reset the
     * connection before the device has read our answer, so read a little more first.
     */
    private static void drain(Socket socket, Body body) throws IOException {
        if (body.remaining <= 0) return;
        socket.shutdownOutput();
        socket.setSoTimeout(1000);
        byte[] buf = new byte[COPY_BUFFER];
        long until = System.currentTimeMillis() + 3000;
        while (System.currentTimeMillis() < until && body.read(buf, 0, buf.length) >= 0) {
            // discard
        }
    }

    private boolean readHead(InputStream in, Request req, Socket socket) throws IOException, HttpError {
        int[] budget = {MAX_HEAD_BYTES};
        String requestLine = readLine(in, budget);
        if (requestLine == null || requestLine.isEmpty()) return false;
        String[] parts = requestLine.split(" ");
        if (parts.length != 3 || !parts[2].startsWith("HTTP/1.")) throw new HttpError(400, "Bad request");

        req.method = parts[0];
        int q = parts[1].indexOf('?');
        req.path = q >= 0 ? parts[1].substring(0, q) : parts[1];
        req.query = parsePairs(q >= 0 ? parts[1].substring(q + 1) : "");

        String line;
        while ((line = readLine(in, budget)) != null && !line.isEmpty()) {
            int colon = line.indexOf(':');
            if (colon > 0) {
                req.headers.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT), line.substring(colon + 1).trim());
            }
        }
        if (line == null) return false;
        req.cookies = parseCookies(req.header("cookie"));

        String forwarded = req.header("x-forwarded-for");
        req.fromThisDevice = socket.getInetAddress().isLoopbackAddress();
        req.ip = config.trustProxy && forwarded != null ? forwarded.split(",")[0].trim() : socket.getInetAddress().getHostAddress();

        if (req.header("transfer-encoding") != null) throw new HttpError(411, "Content-Length required");
        long length = 0;
        try {
            if (req.header("content-length") != null) length = Long.parseLong(req.header("content-length"));
        } catch (NumberFormatException e) {
            throw new HttpError(400, "Bad request");
        }
        req.body = new Body(in, Math.max(0, length));
        if ("100-continue".equalsIgnoreCase(req.header("expect"))) {
            req.out.write("HTTP/1.1 100 Continue\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
            req.out.flush();
        }
        return true;
    }

    private void route(Request req) throws IOException, HttpError {
        String path = req.path;
        switch (req.method + " " + path) {
            case "GET /":
            case "GET /index.html":
                sendAsset(req, "index.html", "text/html; charset=utf-8");
                return;
            case "GET /style.css":
                sendAsset(req, "style.css", "text/css; charset=utf-8");
                return;
            case "GET /app.js":
                sendAsset(req, "app.js", "application/javascript; charset=utf-8");
                return;
            case "GET /health":
                sendJson(req, 200, json("status", "ok", "protocol", "1.1", "mode", config.publicMode ? "public" : "local",
                        "uptimeSec", (System.currentTimeMillis() - startedAt) / 1000, "activeRooms", roomManager.roomCount()));
                return;
            case "GET /api/bootstrap":
                bootstrap(req);
                return;
            case "POST /api/rooms":
                createRoom(req);
                return;
            case "POST /api/auth/verify":
                verifyPin(req);
                return;
            case "POST /api/auth/logout":
                sendJson(req, 200, json("success", true), SecurityManager.COOKIE_NAME + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
                return;
            case "POST /api/auth/regenerate-pin": {
                RoomManager.RoomState room = requireAuth(req);
                String pin = roomManager.regeneratePin(room);
                kickRoom(room.id);
                sendJson(req, 200, json("success", true, "roomId", room.id, "pin", pin), sessionCookie(room));
                listener.onStateChanged();
                return;
            }
            case "GET /api/info":
                info(req);
                return;
            case "GET /api/qr": {
                RoomManager.RoomState room = requireAuth(req);
                String ip = NetworkUtils.getPrimaryIp();
                for (NetworkUtils.NetworkAddr a : NetworkUtils.getNetworkAddresses()) {
                    if (a.ip.equals(req.query.get("ip"))) ip = a.ip;
                }
                String url = roomUrl(ip, room) + "#pin=" + room.pin;
                sendJson(req, 200, json("qrCodeDataUrl", QrPng.dataUrl(url, 280), "pairUrl", url));
                return;
            }
            case "GET /api/files": {
                RoomManager.RoomState room = requireAuth(req);
                JSONArray arr = new JSONArray();
                for (FileStore.StoredFileInfo f : fileStore.listFiles(room.id)) arr.put(fileJson(f));
                sendJson(req, 200, json("files", arr));
                return;
            }
            case "POST /api/upload":
                upload(req, requireAuth(req));
                return;
            case "POST /api/open-folder":
                requireAuth(req);
                throw new HttpError(403, "Not available on a phone");
            case "GET /api/clipboard": {
                RoomManager.RoomState room = requireAuth(req);
                JSONArray arr = new JSONArray();
                for (RoomManager.ClipboardEntry c : room.clipboard) arr.put(clipJson(c));
                sendJson(req, 200, json("clipboard", arr));
                return;
            }
            case "POST /api/clipboard": {
                RoomManager.RoomState room = requireAuth(req);
                JSONObject body = readJson(req);
                Object text = body.opt("text");
                if (!(text instanceof String) || ((String) text).trim().isEmpty()) throw new HttpError(400, "Text content is required");
                RoomManager.ClipboardEntry item = roomManager.addClipboard(room, (String) text, body.optString("sender", ""));
                notifyClipboardAdded(room.id, item);
                sendJson(req, 200, json("success", true, "item", clipJson(item)));
                return;
            }
            case "DELETE /api/clipboard": {
                RoomManager.RoomState room = requireAuth(req);
                room.clipboard.clear();
                notifyClipboardCleared(room.id);
                sendJson(req, 200, json("success", true));
                return;
            }
            default:
        }

        if ("GET".equals(req.method) && path.startsWith("/r/")) {
            sendAsset(req, "index.html", "text/html; charset=utf-8");
        } else if ("GET".equals(req.method) && path.startsWith("/api/download/")) {
            download(req, requireAuth(req), decodePath(path.substring("/api/download/".length())));
        } else if ("DELETE".equals(req.method) && path.startsWith("/api/files/")) {
            RoomManager.RoomState room = requireAuth(req);
            String name = decodePath(path.substring("/api/files/".length()));
            if (!fileStore.deleteFile(room.id, name)) throw new HttpError(404, "File not found");
            notifyFileDeleted(room.id, name);
            sendJson(req, 200, json("success", true, "message", "Deleted " + name));
        } else if ("DELETE".equals(req.method) && path.startsWith("/api/clipboard/")) {
            RoomManager.RoomState room = requireAuth(req);
            String id = decodePath(path.substring("/api/clipboard/".length()));
            if (!roomManager.deleteClipboard(room, id)) throw new HttpError(404, "Clipboard item not found");
            broadcast(room.id, "clipboard_item_deleted", json("id", id));
            listener.onStateChanged();
            sendJson(req, 200, json("success", true));
        } else {
            throw new HttpError(404, "Not found");
        }
    }

    private void bootstrap(Request req) throws IOException, HttpError {
        RoomManager.RoomState room = findAuthorizedRoom(req);
        sendJson(req, 200, json(
                "publicMode", config.publicMode,
                "defaultRoomId", config.publicMode ? JSONObject.NULL : RoomManager.DEFAULT_ROOM_ID,
                "isAuthorized", room != null,
                "currentRoomId", room != null ? room.id : JSONObject.NULL,
                "limits", limitsJson()));
    }

    private void createRoom(Request req) throws IOException, HttpError {
        // A room uses this phone's storage: only paired devices may open one
        if (!config.publicMode) requireAuth(req);
        String key = "create:" + req.ip;
        int wait = createLimiter.retryAfterSec(key);
        if (wait > 0) throw new HttpError(429, "Too many rooms created. Try again in " + wait + "s.", wait, false);
        createLimiter.record(key);

        RoomManager.RoomState room = roomManager.createRoom(readJson(req).optString("name", ""));
        sendJson(req, 201, json("success", true, "room", json("id", room.id, "name", room.name, "pin", room.pin)), sessionCookie(room));
    }

    private void verifyPin(Request req) throws IOException, HttpError {
        JSONObject body = readJson(req);
        String roomId = body.optString("roomId", config.publicMode ? "" : RoomManager.DEFAULT_ROOM_ID).trim().toLowerCase(Locale.ROOT);
        if (!SecurityManager.isValidRoomId(roomId)) throw new HttpError(400, "Invalid Room Code format");
        RoomManager.RoomState room = roomManager.getRoom(roomId);
        int result = checkPin(req.ip, room, body.optString("pin", ""));
        if (result > 0) throw tooManyAttempts(result);
        if (result < 0) throw new HttpError(401, "Incorrect Room Code or 6-digit PIN");
        sendJson(req, 200, json("success", true, "roomId", room.id, "roomName", room.name, "pin", room.pin), sessionCookie(room));
    }

    private void info(Request req) throws IOException, HttpError {
        RoomManager.RoomState room = requireAuth(req);
        List<NetworkUtils.NetworkAddr> addrs = NetworkUtils.getNetworkAddresses();
        String ip = addrs.isEmpty() ? "127.0.0.1" : addrs.get(0).ip;
        String plainUrl = roomUrl(ip, room);
        String pairUrl = plainUrl + "#pin=" + room.pin;

        JSONArray addresses = new JSONArray();
        for (NetworkUtils.NetworkAddr a : addrs) {
            addresses.put(json("interface", a.iface, "ip", a.ip, "isPreferred", a.isPreferred));
        }
        JSONArray devices = devicesJson(room);
        sendJson(req, 200, json(
                "hostname", config.hostname,
                "publicMode", config.publicMode,
                "isLocalHostClient", isTrustedLocalhost(req),
                "canOpenFolder", false,
                "port", config.port,
                "primaryIp", ip,
                "baseUrl", "http://" + ip + ":" + config.port,
                "url", pairUrl,
                "plainUrl", plainUrl,
                "pairUrl", pairUrl,
                "addresses", addresses,
                "qrCodeDataUrl", QrPng.dataUrl(pairUrl, 280),
                "room", json("id", room.id, "name", room.name, "isDefault", room.isDefault, "pin", room.pin),
                "devices", devices,
                "activeClients", devices.length(),
                "saveDirectory", JSONObject.NULL,
                "limits", limitsJson()));
    }

    // ---------- files ----------

    private void transferStarted(String direction, String name, long total) {
        activeTransfers.incrementAndGet();
        listener.onTransferProgress(true, direction, name, 0, total);
    }

    private void transferEnded(String direction) {
        if (activeTransfers.decrementAndGet() == 0) listener.onTransferProgress(false, direction, "", 0, 0);
    }

    private void upload(final Request req, final RoomManager.RoomState room) throws IOException, HttpError {
        String boundary = MultipartParser.extractBoundary(req.header("content-type"));
        if (boundary == null) throw new HttpError(400, "Missing multipart boundary");
        final long total = req.body.remaining;
        if (total > fileStore.freeBytes() - SPARE_BYTES) throw storageFull();

        final List<FileStore.PartFile> parts = new ArrayList<>();
        final List<String> names = new ArrayList<>();
        final HttpError[] refused = new HttpError[1];
        transferStarted(FileStore.DIR_RECEIVED, "", total);
        try {
            MultipartParser.parse(req.body, boundary, new MultipartParser.PartHandler() {
                private long lastNotify = 0;

                @Override
                public OutputStream openFile(String originalFilename) throws IOException {
                    if (parts.size() >= config.maxFilesPerUpload) throw refuse(new HttpError(400, "Too many files in one upload"));
                    FileStore.PartFile part = fileStore.newPart(room.id);
                    parts.add(part);
                    names.add(originalFilename);
                    return part.stream();
                }

                @Override
                public void onProgress(long bytesWritten) throws IOException {
                    if (bytesWritten > config.maxFileSizeBytes) {
                        throw refuse(new HttpError(413, "File exceeds the " + FileStore.formatBytes(config.maxFileSizeBytes) + " limit"));
                    }
                    long now = System.currentTimeMillis();
                    if (now - lastNotify >= PROGRESS_EVERY_MS) {
                        lastNotify = now;
                        listener.onTransferProgress(true, FileStore.DIR_RECEIVED, names.get(names.size() - 1), bytesWritten, total);
                    }
                }

                @Override
                public void onFileComplete(long bytesWritten) {
                }

                private IOException refuse(HttpError e) {
                    refused[0] = e;
                    return new IOException(e.getMessage());
                }
            });

            if (parts.isEmpty()) throw new HttpError(400, "No files were uploaded");
            List<FileStore.StoredFileInfo> uploaded = new ArrayList<>();
            JSONArray arr = new JSONArray();
            for (int i = 0; i < parts.size(); i++) {
                File file = parts.get(i).commit(names.get(i), FileStore.DIR_RECEIVED);
                FileStore.StoredFileInfo f = fileStore.toFileInfo(room.id, file);
                uploaded.add(f);
                arr.put(fileJson(f));
                listener.onFileReceived(file);
            }
            notifyFilesAdded(room.id, uploaded);
            sendJson(req, 200, json("success", true, "message", "Successfully uploaded " + uploaded.size() + " file(s)", "files", arr));
        } catch (MultipartParser.FormatException e) {
            throw new HttpError(400, parts.isEmpty() ? "No files were uploaded" : "Invalid multipart body");
        } catch (IOException e) {
            if (refused[0] != null) throw refused[0];
            if (fileStore.freeBytes() < 1024 * 1024) throw storageFull();
            throw e;
        } finally {
            for (FileStore.PartFile part : parts) part.close();
            transferEnded(FileStore.DIR_RECEIVED);
        }
    }

    private static HttpError storageFull() {
        return new HttpError(507, "The receiving phone has run out of storage space");
    }

    private void download(Request req, RoomManager.RoomState room, String name) throws IOException, HttpError {
        File file = fileStore.getFile(room.id, name);
        if (file == null) throw new HttpError(404, "File not found");

        // Ranges: Safari needs them to play video, and browsers use them to resume a cut-off download
        long total = file.length();
        String etag = "\"" + Long.toHexString(total) + "-" + Long.toHexString(file.lastModified()) + "\"";
        String ifRange = req.header("if-range");
        long[] range = ifRange == null || ifRange.equals(etag) ? parseRange(req.header("range"), total) : null;
        Map<String, String> h = new HashMap<>();
        h.put("Accept-Ranges", "bytes");
        h.put("ETag", etag);
        h.put("Cache-Control", "private, no-cache");
        if (range != null && range.length == 0) {
            h.put("Content-Range", "bytes */" + total);
            respond(req, 416, "text/plain", new byte[0], h);
            return;
        }
        long start = range != null ? range[0] : 0;
        long length = range != null ? range[1] - range[0] + 1 : total;
        if (range != null) h.put("Content-Range", "bytes " + range[0] + "-" + range[1] + "/" + total);

        String mime = "true".equals(req.query.get("inline")) ? SecurityManager.getSafeInlineMime(file.getName()) : null;
        if (mime != null) {
            h.put("Content-Security-Policy", "default-src 'none'; sandbox");
        } else {
            // HTML, SVG and everything else is always a download
            h.put("Content-Disposition", "attachment; filename*=UTF-8''" + FileStore.encode(file.getName()));
        }

        boolean show = mime == null;
        if (show) transferStarted(FileStore.DIR_SENT, file.getName(), total);
        try (FileInputStream in = new FileInputStream(file)) {
            in.getChannel().position(start);
            writeHead(req, range != null ? 206 : 200, mime != null ? mime : "application/octet-stream", length, h);
            byte[] buf = new byte[COPY_BUFFER];
            long sent = 0;
            long lastNotify = 0;
            while (sent < length) {
                int n = in.read(buf, 0, (int) Math.min(buf.length, length - sent));
                if (n < 0) break;
                req.out.write(buf, 0, n);
                sent += n;
                long now = System.currentTimeMillis();
                if (show && now - lastNotify >= PROGRESS_EVERY_MS) {
                    lastNotify = now;
                    listener.onTransferProgress(true, FileStore.DIR_SENT, file.getName(), start + sent, total);
                }
            }
            req.out.flush();
        } finally {
            if (show) transferEnded(FileStore.DIR_SENT);
        }
    }

    /** First and last byte; null = send everything; empty = cannot be satisfied. */
    static long[] parseRange(String header, long total) {
        if (header == null || !header.startsWith("bytes=") || header.contains(",")) return null;
        String[] p = header.substring(6).trim().split("-", -1);
        if (p.length != 2) return null;
        try {
            long start;
            long end = total - 1;
            if (p[0].isEmpty()) {
                long last = Long.parseLong(p[1]);
                if (last == 0) return new long[0];
                start = Math.max(0, total - last);
            } else {
                start = Long.parseLong(p[0]);
                if (!p[1].isEmpty()) {
                    long asked = Long.parseLong(p[1]);
                    if (asked < start) return null;
                    end = Math.min(end, asked);
                }
            }
            return start >= total ? new long[0] : new long[]{start, end};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    // ---------- access ----------

    private boolean isTrustedLocalhost(Request req) {
        if (!config.trustLocalhost || !req.fromThisDevice || req.headers.containsKey("x-forwarded-for")) return false;
        // Pages of other sites must not borrow this trust (CSRF, DNS rebinding)
        String host = String.valueOf(req.header("host")).replaceAll(":\\d+$", "");
        String site = req.header("sec-fetch-site");
        return (host.equalsIgnoreCase("localhost") || host.equals("127.0.0.1") || host.equals("[::1]"))
                && (site == null || site.equals("same-origin") || site.equals("none"));
    }

    /**
     * The single place a PIN is checked, so every way of sending one shares one counter per
     * (client IP, room). See protocol/concepts.md.
     *
     * @return 0 = correct, -1 = wrong, above 0 = locked out for that many seconds
     */
    private synchronized int checkPin(String ip, RoomManager.RoomState room, String pin) {
        // Unknown rooms share one counter so random room ids cannot grow the map
        String key = ip + ":" + (room != null ? room.id : "?unknown");
        int wait = pinLimiter.retryAfterSec(key);
        if (wait > 0) return wait;
        if (room != null && SecurityManager.pinsMatch(pin, room.pin)) {
            pinLimiter.reset(key);
            return 0;
        }
        pinLimiter.record(key);
        return -1;
    }

    private static HttpError tooManyAttempts(int wait) {
        return new HttpError(429, "Too many incorrect attempts. Try again in " + wait + "s.", wait, false);
    }

    private RoomManager.RoomState roomOfCookie(Request req) {
        SecurityManager.SessionPayload p = SecurityManager.verifySession(roomManager.secret(), req.cookies.get(SecurityManager.COOKIE_NAME));
        RoomManager.RoomState room = p != null ? roomManager.getRoom(p.roomId) : null;
        return room != null && room.sessionVersion == p.version ? room : null;
    }

    private RoomManager.RoomState findAuthorizedRoom(Request req) throws HttpError {
        String wanted = req.query.containsKey("room") ? req.query.get("room") : req.header("x-room-id");
        RoomManager.RoomState room = roomOfCookie(req);
        if (room != null && (wanted == null || wanted.equals(room.id))) return room;

        RoomManager.RoomState target = roomManager.getRoom(wanted != null ? wanted : RoomManager.DEFAULT_ROOM_ID);
        String pin = req.header("x-session-pin");
        if (pin != null && !pin.isEmpty()) {
            int result = checkPin(req.ip, target, pin);
            if (result > 0) throw tooManyAttempts(result);
            if (result == 0) return target;
        }
        return isTrustedLocalhost(req) ? target : null;
    }

    private RoomManager.RoomState requireAuth(Request req) throws HttpError {
        RoomManager.RoomState room = findAuthorizedRoom(req);
        if (room == null) throw new HttpError(401, "Unauthorized: Valid Room & 6-Digit PIN required", 0, true);
        return room;
    }

    private String sessionCookie(RoomManager.RoomState room) {
        return SecurityManager.COOKIE_NAME + "=" + SecurityManager.signSession(roomManager.secret(), room.id, room.sessionVersion)
                + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + (config.stateFile != null ? 30 * 86400 : 86400);
    }

    // ---------- WebSocket ----------

    private void handleWebSocket(Socket socket, InputStream in, final Request req) throws IOException, HttpError {
        if (!SecurityManager.isAllowedOrigin(req.header("origin"), req.header("host"))) throw new HttpError(403, "Forbidden Origin");
        String key = req.header("sec-websocket-key");
        if (key == null || key.isEmpty()) throw new HttpError(400, "Missing Sec-WebSocket-Key");
        req.out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "
                + WebSocketClient.computeAcceptKey(key) + "\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
        req.out.flush();

        final WebSocketClient ws = new WebSocketClient(socket, in, req.out);
        Thread writer = new Thread(ws::writeLoop, "localdrop-ws-writer");
        writer.setDaemon(true);
        writer.start();

        final ClientSession client = new ClientSession(ws, detectDevice(req.header("user-agent")));
        wsClients.put(client.id, client);

        String wanted = req.query.get("room");
        RoomManager.RoomState room = roomOfCookie(req);
        if (room != null && wanted != null && !wanted.equals(room.id)) room = null;
        if (room == null && isTrustedLocalhost(req)) room = roomManager.getRoom(wanted != null ? wanted : RoomManager.DEFAULT_ROOM_ID);
        if (room != null) authorize(client, room, client.defaultName, client.defaultType);

        ws.readLoop(new WebSocketClient.MessageListener() {
            @Override
            public void onTextMessage(String text) {
                try {
                    JSONObject msg = new JSONObject(text);
                    JSONObject data = msg.optJSONObject("data");
                    onSocketMessage(req, client, msg.optString("event", ""), data != null ? data : new JSONObject());
                } catch (JSONException ignored) {
                    // not for us
                }
            }

            @Override
            public void onClose() {
                wsClients.remove(client.id);
                leaveRoom(client);
                listener.onStateChanged();
            }
        });
        try {
            writer.join(2000);
        } catch (InterruptedException ignored) {
            // stopping: the socket is closed by the caller
        }
    }

    private void onSocketMessage(Request req, ClientSession client, String event, JSONObject data) {
        String name = orDefault(data.opt("deviceName"), client.defaultName);
        String type = orDefault(data.opt("deviceType"), client.defaultType);
        if ("ping".equals(event)) {
            sendEvent(client.ws, "pong", new JSONObject());
        } else if ("set_device".equals(event)) {
            RoomManager.RoomState room = client.authorized ? roomManager.getRoom(client.roomId) : null;
            if (room != null) {
                room.setDevice(client.id, name, type);
                syncPresence(room);
            }
        } else if ("auth".equals(event)) {
            RoomManager.RoomState room = roomManager.getRoom(data.optString("roomId", RoomManager.DEFAULT_ROOM_ID));
            boolean ok = room != null && (roomOfCookie(req) == room || isTrustedLocalhost(req));
            String pin = data.optString("pin", "");
            // A PIN here shares the HTTP counter; no PIN is not a guess
            if (!ok && !pin.isEmpty()) {
                int result = checkPin(req.ip, room, pin);
                if (result > 0) {
                    sendEvent(client.ws, "auth_failed", json("error", "Too many incorrect attempts. Try again in " + result + "s.",
                            "rateLimited", true, "retryAfterSec", result));
                    return;
                }
                ok = result == 0;
            }
            if (ok) {
                authorize(client, room, name, type);
                sendEvent(client.ws, "auth_success", json("roomId", room.id));
            } else {
                sendEvent(client.ws, "auth_failed", json("error", "Invalid room or PIN"));
            }
        }
    }

    private static String orDefault(Object value, String fallback) {
        String s = value instanceof String ? ((String) value).trim() : "";
        return s.isEmpty() ? fallback : s;
    }

    private void authorize(ClientSession client, RoomManager.RoomState room, String name, String type) {
        if (client.roomId != null && !client.roomId.equals(room.id)) leaveRoom(client);
        client.roomId = room.id;
        client.authorized = true;
        room.setDevice(client.id, name, type);
        syncPresence(room);
        listener.onStateChanged();
    }

    private void leaveRoom(ClientSession client) {
        RoomManager.RoomState room = roomManager.getRoom(client.roomId);
        client.authorized = false;
        if (room != null && room.devices.remove(client.id) != null) syncPresence(room);
    }

    private void syncPresence(RoomManager.RoomState room) {
        JSONArray devices = devicesJson(room);
        broadcast(room.id, "room_devices", json("count", devices.length(), "devices", devices));
        broadcast(room.id, "client_count", json("count", devices.length()));
    }

    private void broadcast(String roomId, String event, JSONObject data) {
        String text = json("event", event, "data", data, "timestamp", System.currentTimeMillis()).toString();
        for (ClientSession cs : wsClients.values()) {
            if (cs.authorized && roomId.equals(cs.roomId)) cs.ws.sendText(text);
        }
    }

    private static void sendEvent(WebSocketClient ws, String event, JSONObject data) {
        ws.sendText(json("event", event, "data", data).toString());
    }

    // ---------- JSON ----------

    /** json("key", value, "key", value, ...) */
    private static JSONObject json(Object... pairs) {
        try {
            JSONObject o = new JSONObject();
            for (int i = 0; i < pairs.length; i += 2) o.put((String) pairs[i], pairs[i + 1]);
            return o;
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private static JSONObject fileJson(FileStore.StoredFileInfo f) {
        return json("name", f.name, "size", f.size, "formattedSize", f.formattedSize, "modifiedAt", f.modifiedAt,
                "isImage", f.isImage, "isVideo", f.isVideo, "isAudio", f.isAudio, "isPdf", f.isPdf, "url", f.url,
                "direction", f.direction);
    }

    private static JSONObject clipJson(RoomManager.ClipboardEntry c) {
        return json("id", c.id, "text", c.text, "sender", c.sender, "timestamp", c.timestamp);
    }

    private static JSONArray devicesJson(RoomManager.RoomState room) {
        JSONArray arr = new JSONArray();
        for (RoomManager.RoomDevice d : room.devices.values()) {
            arr.put(json("id", d.id, "name", d.name, "type", d.type, "joinedAt", d.joinedAt));
        }
        return arr;
    }

    private JSONObject limitsJson() {
        return json("maxFileSizeBytes", config.maxFileSizeBytes, "maxTotalStorageBytes", 0, "fileTtlMinutes", 0);
    }

    private String roomUrl(String ip, RoomManager.RoomState room) {
        return "http://" + ip + ":" + config.port + "/" + (room.isDefault ? "" : "?room=" + room.id);
    }

    // ---------- reading and writing HTTP ----------

    private static JSONObject readJson(Request req) throws IOException, HttpError {
        if (req.body.remaining > MAX_JSON_BYTES) throw new HttpError(413, "Request too large");
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] b = new byte[8192];
        int n;
        while ((n = req.body.read(b, 0, b.length)) > 0) buf.write(b, 0, n);
        String text = new String(buf.toByteArray(), StandardCharsets.UTF_8).trim();
        if (text.isEmpty()) return new JSONObject();
        try {
            return new JSONObject(text);
        } catch (JSONException e) {
            throw new HttpError(400, "Invalid JSON");
        }
    }

    private void sendAsset(Request req, String name, String type) throws IOException, HttpError {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        try (InputStream in = assets.open(name)) {
            byte[] b = new byte[16 * 1024];
            int n;
            while ((n = in.read(b)) != -1) buf.write(b, 0, n);
        } catch (IOException e) {
            throw new HttpError(404, "Not found");
        }
        respond(req, 200, type, buf.toByteArray(), Collections.<String, String>emptyMap());
    }

    private void sendJson(Request req, int status, JSONObject json) throws IOException {
        sendJson(req, status, json, null);
    }

    private void sendJson(Request req, int status, JSONObject json, String setCookie) throws IOException {
        Map<String, String> h = new HashMap<>();
        if (setCookie != null) h.put("Set-Cookie", setCookie);
        respond(req, status, "application/json; charset=utf-8", json.toString().getBytes(StandardCharsets.UTF_8), h);
    }

    private void respond(Request req, int status, String type, byte[] body, Map<String, String> extra) throws IOException {
        writeHead(req, status, type, body.length, extra);
        req.out.write(body);
        req.out.flush();
    }

    private static void writeHead(Request req, int status, String type, long length, Map<String, String> extra) throws IOException {
        Map<String, String> h = new HashMap<>();
        h.put("Content-Type", type);
        h.put("Content-Length", String.valueOf(length));
        h.put("Connection", "close");
        h.put("X-Content-Type-Options", "nosniff");
        h.put("X-Frame-Options", "DENY");
        h.put("Referrer-Policy", "no-referrer");
        h.put("Content-Security-Policy", CSP);
        // API data is private; the web UI must be re-checked so an app update shows at once
        h.put("Cache-Control", req.path != null && req.path.startsWith("/api/") ? "no-store" : "no-cache");
        h.putAll(extra);
        StringBuilder sb = new StringBuilder("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        for (Map.Entry<String, String> e : h.entrySet()) sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
        req.out.write(sb.append("\r\n").toString().getBytes(StandardCharsets.ISO_8859_1));
    }

    private static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 201: return "Created";
            case 206: return "Partial Content";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 411: return "Length Required";
            case 413: return "Payload Too Large";
            case 416: return "Range Not Satisfiable";
            case 429: return "Too Many Requests";
            case 507: return "Insufficient Storage";
            default: return "Error";
        }
    }

    private static String readLine(InputStream in, int[] budget) throws IOException, HttpError {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (--budget[0] < 0) throw new HttpError(400, "Request headers too large");
            if (b == '\n') return line.toString("ISO-8859-1");
            if (b != '\r') line.write(b);
        }
        return null;
    }

    private static String decodePath(String s) throws HttpError {
        try {
            return URLDecoder.decode(s.replace("+", "%2B"), "UTF-8"); // '+' means a space only in queries
        } catch (IllegalArgumentException | java.io.UnsupportedEncodingException e) {
            throw new HttpError(400, "Bad request");
        }
    }

    private static Map<String, String> parsePairs(String qs) {
        Map<String, String> map = new HashMap<>();
        for (String pair : qs.split("&")) {
            int eq = pair.indexOf('=');
            try {
                if (eq > 0) map.put(URLDecoder.decode(pair.substring(0, eq), "UTF-8"), URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
            } catch (IllegalArgumentException | java.io.UnsupportedEncodingException ignored) {
                // skip the broken pair
            }
        }
        return map;
    }

    private static Map<String, String> parseCookies(String header) {
        Map<String, String> map = new HashMap<>();
        if (header == null) return map;
        for (String part : header.split(";")) {
            int eq = part.indexOf('=');
            if (eq > 0) map.put(part.substring(0, eq).trim(), part.substring(eq + 1).trim());
        }
        return map;
    }

    private static String[] detectDevice(String ua) {
        String s = ua == null ? "" : ua.toLowerCase(Locale.ROOT);
        if (s.contains("android")) return new String[]{"Android Phone", "phone"};
        if (s.contains("iphone") || s.contains("ipad") || s.contains("ipod")) return new String[]{"iPhone / iPad", "phone"};
        if (s.contains("windows")) return new String[]{"Windows PC", "desktop"};
        if (s.contains("macintosh") || s.contains("mac os")) return new String[]{"Mac", "desktop"};
        if (s.contains("linux")) return new String[]{"Linux PC", "desktop"};
        return new String[]{"Browser Device", "other"};
    }
}
