package com.localdrop.host;

import android.content.Context;
import android.os.Build;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Single-port pure Java HTTP/1.1 + RFC 6455 WebSocket server for Android Host.
 */
public class LocalDropServer {

    public interface StateListener {
        void onStateChanged();
        void onTransferProgress(boolean active, String direction, String filename, long bytesDone, long totalBytes);
    }

    private static final class ClientSession {
        final String id;
        final WebSocketClient ws;
        final String defaultName;
        final String defaultType;
        volatile String roomId;
        volatile boolean authorized;

        ClientSession(String id, WebSocketClient ws, String defaultName, String defaultType) {
            this.id = id;
            this.ws = ws;
            this.defaultName = defaultName;
            this.defaultType = defaultType;
        }
    }

    private final Context context;
    private final FileStore fileStore;
    private final RoomManager roomManager;
    private final int port;
    private final StateListener stateListener;

    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private ExecutorService executor;
    private ScheduledExecutorService heartbeatExecutor;
    private final ConcurrentHashMap<String, ClientSession> wsClients = new ConcurrentHashMap<>();

    public LocalDropServer(
            Context context,
            FileStore fileStore,
            RoomManager roomManager,
            int port,
            StateListener stateListener
    ) {
        this.context = context.getApplicationContext();
        this.fileStore = fileStore;
        this.roomManager = roomManager;
        this.port = port;
        this.stateListener = stateListener;
    }

    public synchronized void start() throws IOException {
        if (running) return;
        serverSocket = new ServerSocket(port, 64, InetAddress.getByName("0.0.0.0"));
        running = true;
        executor = Executors.newCachedThreadPool();

        executor.execute(new Runnable() {
            @Override
            public void run() {
                while (running && serverSocket != null && !serverSocket.isClosed()) {
                    try {
                        final Socket socket = serverSocket.accept();
                        socket.setTcpNoDelay(true);
                        executor.execute(new Runnable() {
                            @Override
                            public void run() {
                                handleConnection(socket);
                            }
                        });
                    } catch (IOException e) {
                        if (running) {
                            // Transient accept error
                        }
                    }
                }
            }
        });

        heartbeatExecutor = Executors.newSingleThreadScheduledExecutor();
        heartbeatExecutor.scheduleAtFixedRate(new Runnable() {
            @Override
            public void run() {
                for (ClientSession cs : wsClients.values()) {
                    try {
                        cs.ws.sendPing();
                    } catch (IOException e) {
                        cs.ws.close();
                    }
                }
            }
        }, 30, 30, TimeUnit.SECONDS);

        notifyStateChanged();
    }

    public synchronized void stop() {
        if (!running) return;
        running = false;
        for (ClientSession cs : wsClients.values()) {
            cs.ws.close();
        }
        wsClients.clear();
        if (heartbeatExecutor != null) {
            heartbeatExecutor.shutdownNow();
            heartbeatExecutor = null;
        }
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (IOException ignored) {}
            serverSocket = null;
        }
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
        notifyStateChanged();
    }

    public boolean isRunning() {
        return running;
    }

    public void notifyFilesAdded(String roomId, List<FileStore.StoredFileInfo> files) {
        if (files == null || files.isEmpty()) return;
        try {
            JSONArray arr = new JSONArray();
            for (FileStore.StoredFileInfo f : files) {
                arr.put(toJson(f));
            }
            JSONObject data = new JSONObject();
            data.put("files", arr);
            broadcastToRoom(roomId, "files_received", data);
            notifyStateChanged();
        } catch (Exception ignored) {
        }
    }

    public void notifyFileDeleted(String roomId, String filename) {
        try {
            JSONObject wsData = new JSONObject();
            wsData.put("name", filename);
            broadcastToRoom(roomId, "file_deleted", wsData);
            notifyStateChanged();
        } catch (Exception ignored) {
        }
    }

    public void notifyClipboardAdded(String roomId, RoomManager.ClipboardEntry item) {
        try {
            JSONObject itemJson = new JSONObject();
            itemJson.put("id", item.id);
            itemJson.put("text", item.text);
            itemJson.put("sender", item.sender);
            itemJson.put("timestamp", item.timestamp);

            JSONObject wsData = new JSONObject();
            wsData.put("item", itemJson);
            broadcastToRoom(roomId, "clipboard_update", wsData);
            notifyStateChanged();
        } catch (Exception ignored) {
        }
    }

    public void notifyClipboardCleared(String roomId) {
        broadcastToRoom(roomId, "clipboard_cleared", new JSONObject());
        notifyStateChanged();
    }

    public void kickRoom(String roomId) {
        RoomManager.RoomState room = roomManager.getRoom(roomId);
        for (ClientSession cs : wsClients.values()) {
            if (cs.authorized && roomId.equals(cs.roomId)) {
                cs.authorized = false;
                if (room != null) {
                    room.devices.remove(cs.id);
                }
                try {
                    JSONObject data = new JSONObject();
                    data.put("roomId", roomId);
                    sendWsEvent(cs.ws, "pin_changed", data);
                } catch (Exception ignored) {
                }
            }
        }
    }

    private void handleConnection(Socket socket) {
        try {
            InputStream rawIn = new BufferedInputStream(socket.getInputStream(), 64 * 1024);
            OutputStream rawOut = new BufferedOutputStream(socket.getOutputStream(), 64 * 1024);

            String requestLine = readLine(rawIn);
            if (requestLine == null || requestLine.isEmpty()) {
                socket.close();
                return;
            }

            String[] reqParts = requestLine.split(" ");
            if (reqParts.length < 2) {
                sendTextResponse(rawOut, 400, "Bad Request", "text/plain", "Bad Request", null);
                socket.close();
                return;
            }

            String method = reqParts[0].toUpperCase(Locale.ROOT);
            String fullTarget = reqParts[1];
            int qIdx = fullTarget.indexOf('?');
            String path = qIdx >= 0 ? fullTarget.substring(0, qIdx) : fullTarget;
            String queryStr = qIdx >= 0 ? fullTarget.substring(qIdx + 1) : "";
            Map<String, String> query = parseQuery(queryStr);

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(rawIn)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT),
                            line.substring(colon + 1).trim());
                }
            }

            Map<String, String> cookies = parseCookies(headers.get("cookie"));
            String remoteIp = socket.getInetAddress() != null ? socket.getInetAddress().getHostAddress() : "";

            // Handle WebSocket Upgrade
            String upgrade = headers.get("upgrade");
            if ("GET".equals(method) && upgrade != null && "websocket".equalsIgnoreCase(upgrade)) {
                handleWebSocket(socket, rawIn, rawOut, headers, cookies, query, remoteIp);
                return;
            }

            routeHttp(method, path, query, headers, cookies, remoteIp, rawIn, rawOut);
            rawOut.flush();
            socket.close();
        } catch (Exception e) {
            Log.e("LocalDropServer", "Request handling error", e);
            try {
                if (!socket.isClosed()) {
                    sendError(socket.getOutputStream(), 500, "Internal Server Error",
                            e.getMessage() != null ? e.getMessage() : "Server error");
                }
            } catch (Exception ignored2) {
            }
            try { socket.close(); } catch (IOException ignored3) {}
        }
    }

    private void routeHttp(
            String method,
            String path,
            Map<String, String> query,
            Map<String, String> headers,
            Map<String, String> cookies,
            String remoteIp,
            InputStream rawIn,
            OutputStream rawOut
    ) throws Exception {
        // Static Web UI Assets
        if ("GET".equals(method) && ("/".equals(path) || "/index.html".equals(path) || path.startsWith("/r/"))) {
            serveAsset(rawOut, "public/index.html", "text/html; charset=utf-8");
            return;
        }
        if ("GET".equals(method) && "/style.css".equals(path)) {
            serveAsset(rawOut, "public/style.css", "text/css; charset=utf-8");
            return;
        }
        if ("GET".equals(method) && "/app.js".equals(path)) {
            serveAsset(rawOut, "public/app.js", "application/javascript; charset=utf-8");
            return;
        }

        // Health Check
        if ("GET".equals(method) && "/health".equals(path)) {
            JSONObject json = new JSONObject();
            json.put("status", "ok");
            json.put("mode", "android-host");
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Bootstrap
        if ("GET".equals(method) && "/api/bootstrap".equals(path)) {
            RoomManager.RoomState room = resolveAuthorizedRoom(query, headers, cookies, remoteIp).room;
            JSONObject json = new JSONObject();
            json.put("publicMode", false);
            json.put("defaultRoomId", RoomManager.DEFAULT_ROOM_ID);
            json.put("isAuthorized", room != null);
            json.put("currentRoomId", room != null ? room.id : JSONObject.NULL);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Create Room
        if ("POST".equals(method) && "/api/rooms".equals(path)) {
            String body = readFixedBody(rawIn, headers, 64 * 1024);
            String reqName = "";
            try {
                if (!body.isEmpty()) reqName = new JSONObject(body).optString("name", "");
            } catch (Exception ignored) {}

            // Room creation has its own per-IP counter (separate from PIN guesses)
            String createKey = "create:" + remoteIp;
            SecurityManager.RateCheckResult createLimit = SecurityManager.checkRateLimit(createKey);
            if (!createLimit.allowed) {
                sendRateLimited(rawOut, createLimit.retryAfterSec,
                        "Too many rooms created. Try again in " + createLimit.retryAfterSec + "s.");
                return;
            }
            SecurityManager.recordFailure(createKey);

            RoomManager.RoomState room = roomManager.createRoom(null, reqName, false);
            String setCookie = buildSessionCookie(room);

            JSONObject roomObj = new JSONObject();
            roomObj.put("id", room.id);
            roomObj.put("name", room.name);
            roomObj.put("pin", room.pin);

            JSONObject json = new JSONObject();
            json.put("success", true);
            json.put("room", roomObj);
            sendJson(rawOut, 201, "Created", json, setCookie);
            notifyStateChanged();
            return;
        }

        // Verify PIN
        if ("POST".equals(method) && "/api/auth/verify".equals(path)) {
            String body = readFixedBody(rawIn, headers, 64 * 1024);
            JSONObject obj = body.isEmpty() ? new JSONObject() : new JSONObject(body);
            String roomId = obj.optString("roomId", RoomManager.DEFAULT_ROOM_ID).trim().toLowerCase(Locale.ROOT);
            String pin = obj.optString("pin", "").trim();

            if (!SecurityManager.isValidRoomId(roomId)) {
                sendError(rawOut, 400, "Bad Request", "Invalid Room Code format");
                return;
            }

            RoomManager.RoomState room = roomManager.getRoom(roomId);
            SecurityManager.PinCheck check = SecurityManager.checkPin(
                    remoteIp, room != null ? room.id : null, room != null ? room.pin : null, pin);
            if (check.limited) {
                sendRateLimited(rawOut, check.retryAfterSec,
                        "Too many incorrect attempts. Try again in " + check.retryAfterSec + "s.");
                return;
            }
            if (!check.ok) {
                sendError(rawOut, 401, "Unauthorized", "Incorrect Room Code or 6-digit PIN");
                return;
            }

            String setCookie = buildSessionCookie(room);

            JSONObject json = new JSONObject();
            json.put("success", true);
            json.put("roomId", room.id);
            json.put("roomName", room.name);
            json.put("pin", room.pin);
            sendJson(rawOut, 200, "OK", json, setCookie);
            return;
        }

        // Regenerate PIN
        if ("POST".equals(method) && "/api/auth/regenerate-pin".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String newPin = roomManager.regeneratePin(room);
            kickRoom(room.id);
            String setCookie = buildSessionCookie(room);

            JSONObject json = new JSONObject();
            json.put("success", true);
            json.put("roomId", room.id);
            json.put("pin", newPin);
            sendJson(rawOut, 200, "OK", json, setCookie);
            notifyStateChanged();
            return;
        }

        // Info + QR Code
        if ("GET".equals(method) && "/api/info".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            List<NetworkUtils.NetworkAddr> addrs = NetworkUtils.getNetworkAddresses();
            String primaryIp = addrs.isEmpty() ? "127.0.0.1" : addrs.get(0).ip;
            String baseUrl = "http://" + primaryIp + ":" + port;
            String roomQuery = room.isDefault ? "" : "?room=" + URLEncoder.encode(room.id, "UTF-8");
            String pairUrl = baseUrl + "/" + roomQuery + "#pin=" + room.pin;
            String plainUrl = baseUrl + "/" + roomQuery;
            String qrDataUrl = QrGenerator.generateDataUrl(pairUrl, 280);

            JSONArray addrArr = new JSONArray();
            for (NetworkUtils.NetworkAddr a : addrs) {
                JSONObject aObj = new JSONObject();
                aObj.put("interface", a.iface);
                aObj.put("ip", a.ip);
                aObj.put("isPreferred", a.isPreferred);
                addrArr.put(aObj);
            }

            JSONArray devArr = new JSONArray();
            for (RoomManager.RoomDevice d : room.devices.values()) {
                JSONObject dObj = new JSONObject();
                dObj.put("id", d.id);
                dObj.put("name", d.name);
                dObj.put("type", d.type);
                devArr.put(dObj);
            }

            JSONObject roomJson = new JSONObject();
            roomJson.put("id", room.id);
            roomJson.put("name", room.name);
            roomJson.put("isDefault", room.isDefault);
            roomJson.put("pin", room.pin);

            JSONObject json = new JSONObject();
            json.put("hostname", Build.MODEL != null ? Build.MODEL : "Android Host");
            json.put("publicMode", false);
            json.put("isLocalHostClient", isDirectLocalhost(headers, remoteIp));
            json.put("port", port);
            json.put("primaryIp", primaryIp);
            json.put("baseUrl", baseUrl);
            json.put("url", pairUrl);
            json.put("plainUrl", plainUrl);
            json.put("pairUrl", pairUrl);
            json.put("addresses", addrArr);
            json.put("qrCodeDataUrl", qrDataUrl);
            json.put("room", roomJson);
            json.put("devices", devArr);
            json.put("activeClients", room.devices.size());
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Local QR Refresh Endpoint
        if ("GET".equals(method) && "/api/qr".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String reqIp = query.get("ip");
            String chosenIp = NetworkUtils.getPrimaryIp();
            if (reqIp != null) {
                for (NetworkUtils.NetworkAddr a : NetworkUtils.getNetworkAddresses()) {
                    if (a.ip.equals(reqIp)) {
                        chosenIp = a.ip;
                        break;
                    }
                }
            }
            String roomQuery = room.isDefault ? "" : "?room=" + URLEncoder.encode(room.id, "UTF-8");
            String pairUrl = "http://" + chosenIp + ":" + port + "/" + roomQuery + "#pin=" + room.pin;

            JSONObject json = new JSONObject();
            json.put("qrCodeDataUrl", QrGenerator.generateDataUrl(pairUrl, 280));
            json.put("pairUrl", pairUrl);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // List Files
        if ("GET".equals(method) && "/api/files".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            JSONArray arr = new JSONArray();
            for (FileStore.StoredFileInfo f : fileStore.listFiles(room.id)) {
                arr.put(toJson(f));
            }
            JSONObject json = new JSONObject();
            json.put("files", arr);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Upload Files (Streaming 4MB disk buffer)
        if ("POST".equals(method) && "/api/upload".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String contentType = headers.get("content-type");
            String boundary = MultipartParser.extractBoundary(contentType);
            if (boundary == null) {
                sendError(rawOut, 400, "Bad Request", "Missing multipart boundary");
                return;
            }

            long contentLength = -1;
            try {
                if (headers.containsKey("content-length")) {
                    contentLength = Long.parseLong(headers.get("content-length"));
                }
            } catch (NumberFormatException ignored) {}

            final List<FileStore.StoredFileInfo> uploaded = new ArrayList<>();
            final File roomDir = fileStore.getRoomDir(room.id);
            final File[] currentTarget = new File[1];
            final long expectedTotal = contentLength;

            try {
                MultipartParser.parse(rawIn, contentLength, boundary, new MultipartParser.PartHandler() {
                    @Override
                    public OutputStream openOutputStream(String fieldName, String originalFilename) throws IOException {
                        File target = fileStore.getUniqueFile(roomDir, originalFilename);
                        currentTarget[0] = target;
                        notifyTransfer(true, FileStore.DIR_RECEIVED, target.getName(), 0, expectedTotal);
                        return new BufferedOutputStream(new FileOutputStream(target), FileStore.BUFFER_SIZE);
                    }

                    @Override
                    public void onPartProgress(String fieldName, String originalFilename, long bytesWritten) {
                        File target = currentTarget[0];
                        String label = target != null ? target.getName() : originalFilename;
                        notifyTransfer(true, FileStore.DIR_RECEIVED, label, bytesWritten, expectedTotal);
                    }

                    @Override
                    public void onPartCompleted(String fieldName, String originalFilename, long bytesWritten) {
                        File target = currentTarget[0];
                        currentTarget[0] = null;
                        if (target != null && target.exists()) {
                            fileStore.markDirection(room.id, target.getName(), FileStore.DIR_RECEIVED);
                            fileStore.copyToPublicDownloads(target);
                            uploaded.add(fileStore.toFileInfo(room.id, target));
                        }
                    }

                    @Override
                    public void onPartAborted(String fieldName, String originalFilename) {
                        File target = currentTarget[0];
                        currentTarget[0] = null;
                        if (target != null && target.exists()) {
                            target.delete();
                        }
                    }
                });
            } finally {
                notifyTransfer(false, FileStore.DIR_RECEIVED, "", 0, 0);
            }

            if (uploaded.isEmpty()) {
                sendError(rawOut, 400, "Bad Request", "No files were uploaded");
                return;
            }

            JSONArray arr = new JSONArray();
            for (FileStore.StoredFileInfo f : uploaded) {
                arr.put(toJson(f));
            }
            JSONObject wsData = new JSONObject();
            wsData.put("files", arr);
            broadcastToRoom(room.id, "files_received", wsData);
            notifyStateChanged();

            JSONObject json = new JSONObject();
            json.put("success", true);
            json.put("message", "Successfully uploaded " + uploaded.size() + " file(s)");
            json.put("files", arr);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Download or Safe Inline Preview
        if ("GET".equals(method) && path.startsWith("/api/download/")) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String rawName = path.substring("/api/download/".length());
            String decodedName = URLDecoder.decode(rawName, "UTF-8");
            File file = fileStore.getFile(room.id, decodedName);
            if (file == null) {
                sendTextResponse(rawOut, 404, "Not Found", "text/plain", "File not found", null);
                return;
            }

            boolean isInline = "true".equalsIgnoreCase(query.get("inline"));
            String safeMime = SecurityManager.getSafeInlineMime(file.getName());

            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 200 OK\r\n");
            head.append("X-Content-Type-Options: nosniff\r\n");
            head.append("Content-Length: ").append(file.length()).append("\r\n");
            head.append("Connection: close\r\n");

            if (isInline && safeMime != null) {
                head.append("Content-Type: ").append(safeMime).append("\r\n");
                head.append("Content-Security-Policy: default-src 'none'; sandbox\r\n");
            } else {
                String enc = URLEncoder.encode(file.getName(), "UTF-8").replace("+", "%20");
                head.append("Content-Type: application/octet-stream\r\n");
                head.append("Content-Disposition: attachment; filename*=UTF-8''").append(enc).append("\r\n");
            }
            head.append("\r\n");
            rawOut.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));

            try (BufferedInputStream bis = new BufferedInputStream(new FileInputStream(file), FileStore.BUFFER_SIZE)) {
                byte[] buf = new byte[64 * 1024];
                long totalLen = file.length();
                long sent = 0;
                long lastNotify = 0;
                if (!isInline && totalLen > 0) {
                    notifyTransfer(true, FileStore.DIR_SENT, file.getName(), 0, totalLen);
                }
                int n;
                while ((n = bis.read(buf)) != -1) {
                    rawOut.write(buf, 0, n);
                    sent += n;
                    if (!isInline && sent - lastNotify >= 262144) {
                        lastNotify = sent;
                        notifyTransfer(true, FileStore.DIR_SENT, file.getName(), sent, totalLen);
                    }
                }
            } finally {
                if (!isInline) {
                    notifyTransfer(false, FileStore.DIR_SENT, "", 0, 0);
                }
            }
            rawOut.flush();
            return;
        }

        // Delete File
        if ("DELETE".equals(method) && path.startsWith("/api/files/")) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String decodedName = URLDecoder.decode(path.substring("/api/files/".length()), "UTF-8");
            if (fileStore.deleteFile(room.id, decodedName)) {
                JSONObject wsData = new JSONObject();
                wsData.put("name", decodedName);
                broadcastToRoom(room.id, "file_deleted", wsData);
                notifyStateChanged();

                JSONObject json = new JSONObject();
                json.put("success", true);
                json.put("message", "Deleted " + decodedName);
                sendJson(rawOut, 200, "OK", json, null);
            } else {
                sendError(rawOut, 404, "Not Found", "File not found");
            }
            return;
        }

        // Clipboard Get
        if ("GET".equals(method) && "/api/clipboard".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            JSONArray arr = new JSONArray();
            for (RoomManager.ClipboardEntry c : room.clipboard) {
                JSONObject cObj = new JSONObject();
                cObj.put("id", c.id);
                cObj.put("text", c.text);
                cObj.put("sender", c.sender);
                cObj.put("timestamp", c.timestamp);
                arr.put(cObj);
            }
            JSONObject json = new JSONObject();
            json.put("clipboard", arr);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Clipboard Post
        if ("POST".equals(method) && "/api/clipboard".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String body = readFixedBody(rawIn, headers, 128 * 1024);
            JSONObject obj = body.isEmpty() ? new JSONObject() : new JSONObject(body);
            String text = obj.optString("text", "").trim();
            if (text.isEmpty()) {
                sendError(rawOut, 400, "Bad Request", "Text content is required");
                return;
            }
            if (text.length() > 20000) text = text.substring(0, 20000);
            String sender = obj.optString("sender", "Device");
            if (sender.length() > 40) sender = sender.substring(0, 40);

            RoomManager.ClipboardEntry item = roomManager.addClipboard(room, text, sender);
            JSONObject itemJson = new JSONObject();
            itemJson.put("id", item.id);
            itemJson.put("text", item.text);
            itemJson.put("sender", item.sender);
            itemJson.put("timestamp", item.timestamp);

            JSONObject wsData = new JSONObject();
            wsData.put("item", itemJson);
            broadcastToRoom(room.id, "clipboard_update", wsData);
            notifyStateChanged();

            JSONObject json = new JSONObject();
            json.put("success", true);
            json.put("item", itemJson);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        // Clipboard Delete Item
        if ("DELETE".equals(method) && path.startsWith("/api/clipboard/")) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            String id = URLDecoder.decode(path.substring("/api/clipboard/".length()), "UTF-8");
            if (roomManager.deleteClipboard(room, id)) {
                JSONObject wsData = new JSONObject();
                wsData.put("id", id);
                broadcastToRoom(room.id, "clipboard_item_deleted", wsData);
                notifyStateChanged();
                JSONObject json = new JSONObject();
                json.put("success", true);
                sendJson(rawOut, 200, "OK", json, null);
            } else {
                sendError(rawOut, 404, "Not Found", "Clipboard item not found");
            }
            return;
        }

        // Clipboard Clear All
        if ("DELETE".equals(method) && "/api/clipboard".equals(path)) {
            RoomManager.RoomState room = requireAuth(rawOut, query, headers, cookies, remoteIp);
            if (room == null) return;

            roomManager.clearClipboard(room);
            broadcastToRoom(room.id, "clipboard_cleared", new JSONObject());
            notifyStateChanged();
            JSONObject json = new JSONObject();
            json.put("success", true);
            sendJson(rawOut, 200, "OK", json, null);
            return;
        }

        sendTextResponse(rawOut, 404, "Not Found", "text/plain", "Not Found", null);
    }

    private void handleWebSocket(
            Socket socket,
            InputStream rawIn,
            OutputStream rawOut,
            Map<String, String> headers,
            Map<String, String> cookies,
            Map<String, String> query,
            String remoteIp
    ) throws IOException {
        if (!SecurityManager.isAllowedWsOrigin(headers.get("origin"), headers.get("host"))) {
            sendTextResponse(rawOut, 403, "Forbidden", "text/plain", "Forbidden Origin", null);
            socket.close();
            return;
        }

        String wsKey = headers.get("sec-websocket-key");
        if (wsKey == null || wsKey.isEmpty()) {
            sendTextResponse(rawOut, 400, "Bad Request", "text/plain", "Missing Sec-WebSocket-Key", null);
            socket.close();
            return;
        }

        String accept = WebSocketClient.computeAcceptKey(wsKey);
        String handshake = "HTTP/1.1 101 Switching Protocols\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
        rawOut.write(handshake.getBytes(StandardCharsets.ISO_8859_1));
        rawOut.flush();

        final WebSocketClient ws = new WebSocketClient(rawIn, rawOut);
        final String ua = headers.get("user-agent") != null ? headers.get("user-agent") : "";
        final String[] defDevice = detectDevice(ua);
        final String sockId = UUID.randomUUID().toString();
        final ClientSession client = new ClientSession(sockId, ws, defDevice[0], defDevice[1]);
        wsClients.put(sockId, client);

        // Auto-authorize via HttpOnly cookie or direct localhost
        String requestedRoom = query.get("room");
        SecurityManager.SessionPayload payload = SecurityManager.verifySession(cookies.get(SecurityManager.COOKIE_NAME));
        if (payload != null) {
            RoomManager.RoomState room = roomManager.getRoom(payload.roomId);
            if (room != null && payload.version == room.sessionVersion
                    && (requestedRoom == null || requestedRoom.equals(room.id))) {
                authorizeSocket(client, room, client.defaultName, client.defaultType);
            }
        } else if (isDirectLocalhost(headers, remoteIp)) {
            RoomManager.RoomState room = roomManager.getRoom(
                    requestedRoom != null ? requestedRoom : RoomManager.DEFAULT_ROOM_ID);
            if (room != null) {
                authorizeSocket(client, room, client.defaultName, client.defaultType);
            }
        }

        ws.readLoop(new WebSocketClient.MessageListener() {
            @Override
            public void onTextMessage(String text) {
                try {
                    JSONObject msg = new JSONObject(text);
                    String ev = msg.optString("event", "");
                    JSONObject data = msg.optJSONObject("data");
                    if (data == null) data = new JSONObject();

                    if ("auth".equals(ev)) {
                        String rId = data.optString("roomId", RoomManager.DEFAULT_ROOM_ID);
                        String pin = data.optString("pin", "");
                        String devName = data.optString("deviceName", "").trim();
                        String devType = data.optString("deviceType", "").trim();
                        if (devName.isEmpty()) devName = client.defaultName;
                        if (devType.isEmpty()) devType = client.defaultType;

                        RoomManager.RoomState room = roomManager.getRoom(rId);
                        SecurityManager.SessionPayload cPayload = SecurityManager.verifySession(
                                cookies.get(SecurityManager.COOKIE_NAME));
                        boolean cookieOk = room != null && cPayload != null
                                && cPayload.roomId.equals(room.id)
                                && cPayload.version == room.sessionVersion;
                        boolean localOk = room != null && isDirectLocalhost(headers, remoteIp);

                        // A PIN sent over WebSocket shares the HTTP brute-force counter.
                        // Auth without a PIN (cookie/localhost only) is not counted as a guess.
                        boolean pinOk = false;
                        if (!cookieOk && !localOk && !pin.isEmpty()) {
                            SecurityManager.PinCheck check = SecurityManager.checkPin(
                                    remoteIp, room != null ? room.id : null, room != null ? room.pin : null, pin);
                            if (check.limited) {
                                JSONObject limData = new JSONObject();
                                limData.put("error", "Too many incorrect attempts. Try again in "
                                        + check.retryAfterSec + "s.");
                                limData.put("rateLimited", true);
                                limData.put("retryAfterSec", check.retryAfterSec);
                                sendWsEvent(ws, "auth_failed", limData);
                                return;
                            }
                            pinOk = check.ok;
                        }

                        if (cookieOk || pinOk || localOk) {
                            authorizeSocket(client, room, devName, devType);
                            JSONObject okData = new JSONObject();
                            okData.put("roomId", room.id);
                            sendWsEvent(ws, "auth_success", okData);
                        } else {
                            JSONObject errData = new JSONObject();
                            errData.put("error", "Invalid PIN");
                            sendWsEvent(ws, "auth_failed", errData);
                        }
                    } else if ("set_device".equals(ev) && client.authorized && client.roomId != null) {
                        RoomManager.RoomState room = roomManager.getRoom(client.roomId);
                        if (room != null) {
                            String devName = data.optString("deviceName", client.defaultName);
                            if (devName.length() > 40) devName = devName.substring(0, 40);
                            String devType = data.optString("deviceType", client.defaultType);
                            room.devices.put(client.id, new RoomManager.RoomDevice(client.id, devName, devType));
                            syncRoomPresence(room.id);
                        }
                    } else if ("ping".equals(ev)) {
                        sendWsEvent(ws, "pong", new JSONObject());
                    }
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onClose() {
                wsClients.remove(sockId);
                if (client.roomId != null) {
                    RoomManager.RoomState room = roomManager.getRoom(client.roomId);
                    if (room != null) {
                        room.devices.remove(sockId);
                        syncRoomPresence(client.roomId);
                    }
                }
                notifyStateChanged();
                try { socket.close(); } catch (IOException ignored) {}
            }
        });
    }

    private void authorizeSocket(ClientSession client, RoomManager.RoomState room, String name, String type) {
        String oldRoomId = client.roomId;
        if (oldRoomId != null && !oldRoomId.equals(room.id)) {
            RoomManager.RoomState oldRoom = roomManager.getRoom(oldRoomId);
            if (oldRoom != null) {
                oldRoom.devices.remove(client.id);
                syncRoomPresence(oldRoomId);
            }
        }
        client.authorized = true;
        client.roomId = room.id;
        String safeName = name.length() > 40 ? name.substring(0, 40) : name;
        room.devices.put(client.id, new RoomManager.RoomDevice(client.id, safeName, type));
        syncRoomPresence(room.id);
        notifyStateChanged();
    }

    private void syncRoomPresence(String roomId) {
        RoomManager.RoomState room = roomManager.getRoom(roomId);
        if (room == null) return;
        try {
            JSONArray arr = new JSONArray();
            for (RoomManager.RoomDevice d : room.devices.values()) {
                JSONObject obj = new JSONObject();
                obj.put("id", d.id);
                obj.put("name", d.name);
                obj.put("type", d.type);
                arr.put(obj);
            }
            JSONObject devData = new JSONObject();
            devData.put("count", room.devices.size());
            devData.put("devices", arr);
            broadcastToRoom(roomId, "room_devices", devData);

            JSONObject countData = new JSONObject();
            countData.put("count", room.devices.size());
            broadcastToRoom(roomId, "client_count", countData);
        } catch (Exception ignored) {
        }
    }

    private void broadcastToRoom(String roomId, String event, JSONObject data) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("event", event);
            payload.put("data", data);
            payload.put("timestamp", System.currentTimeMillis());
            String text = payload.toString();

            for (ClientSession cs : wsClients.values()) {
                if (cs.authorized && roomId.equals(cs.roomId)) {
                    try {
                        cs.ws.sendText(text);
                    } catch (IOException ignored) {
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void sendWsEvent(WebSocketClient ws, String event, JSONObject data) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("event", event);
            payload.put("data", data);
            payload.put("timestamp", System.currentTimeMillis());
            ws.sendText(payload.toString());
        } catch (Exception ignored) {
        }
    }

    private RoomManager.RoomState requireAuth(
            OutputStream rawOut,
            Map<String, String> query,
            Map<String, String> headers,
            Map<String, String> cookies,
            String remoteIp
    ) throws Exception {
        AuthResult auth = resolveAuthorizedRoom(query, headers, cookies, remoteIp);
        if (auth.rateLimited) {
            sendRateLimited(rawOut, auth.retryAfterSec,
                    "Too many incorrect attempts. Try again in " + auth.retryAfterSec + "s.");
            return null;
        }
        RoomManager.RoomState room = auth.room;
        if (room == null) {
            JSONObject json = new JSONObject();
            json.put("error", "Unauthorized: Valid Room & 6-Digit PIN required");
            json.put("needAuth", true);
            sendJson(rawOut, 401, "Unauthorized", json, null);
            return null;
        }
        return room;
    }

    /** Result of resolving room access. {@code rateLimited} = PIN attempts locked out. */
    private static final class AuthResult {
        final RoomManager.RoomState room;
        final boolean rateLimited;
        final int retryAfterSec;

        AuthResult(RoomManager.RoomState room, boolean rateLimited, int retryAfterSec) {
            this.room = room;
            this.rateLimited = rateLimited;
            this.retryAfterSec = retryAfterSec;
        }
    }

    private AuthResult resolveAuthorizedRoom(
            Map<String, String> query,
            Map<String, String> headers,
            Map<String, String> cookies,
            String remoteIp
    ) {
        String requestedRoom = query.get("room");
        if (requestedRoom == null) requestedRoom = headers.get("x-room-id");

        SecurityManager.SessionPayload payload = SecurityManager.verifySession(cookies.get(SecurityManager.COOKIE_NAME));
        if (payload != null) {
            RoomManager.RoomState room = roomManager.getRoom(payload.roomId);
            if (room != null && payload.version == room.sessionVersion
                    && (requestedRoom == null || requestedRoom.equals(room.id))) {
                return new AuthResult(room, false, 0);
            }
        }

        // Header PIN shares the brute-force counter with /api/auth/verify and WebSocket auth
        String headerPin = headers.get("x-session-pin");
        if (headerPin != null && !headerPin.isEmpty()) {
            RoomManager.RoomState room = roomManager.getRoom(
                    requestedRoom != null ? requestedRoom : RoomManager.DEFAULT_ROOM_ID);
            SecurityManager.PinCheck check = SecurityManager.checkPin(
                    remoteIp, room != null ? room.id : null, room != null ? room.pin : null, headerPin);
            if (check.ok) {
                return new AuthResult(room, false, 0);
            }
            if (check.limited) {
                return new AuthResult(null, true, check.retryAfterSec);
            }
        }

        if (isDirectLocalhost(headers, remoteIp)) {
            RoomManager.RoomState room = roomManager.getRoom(
                    requestedRoom != null ? requestedRoom : RoomManager.DEFAULT_ROOM_ID);
            return new AuthResult(room, false, 0);
        }
        return new AuthResult(null, false, 0);
    }

    private boolean isDirectLocalhost(Map<String, String> headers, String remoteIp) {
        if (headers.containsKey("x-forwarded-for") || headers.containsKey("forwarded")) {
            return false;
        }
        return "127.0.0.1".equals(remoteIp) || "::1".equals(remoteIp) || "0:0:0:0:0:0:0:1".equals(remoteIp);
    }

    private String buildSessionCookie(RoomManager.RoomState room) {
        String signed = SecurityManager.signSession(room.id, room.sessionVersion);
        return SecurityManager.COOKIE_NAME + "=" + signed
                + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400";
    }

    private void serveAsset(OutputStream rawOut, String assetPath, String contentType) throws IOException {
        try (InputStream is = context.getAssets().open(assetPath)) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = is.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            byte[] bytes = baos.toByteArray();
            String headers = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: " + contentType + "\r\n"
                    + "Content-Length: " + bytes.length + "\r\n"
                    + "X-Content-Type-Options: nosniff\r\n"
                    + "X-Frame-Options: DENY\r\n"
                    + "Connection: close\r\n\r\n";
            rawOut.write(headers.getBytes(StandardCharsets.ISO_8859_1));
            rawOut.write(bytes);
            rawOut.flush();
        } catch (IOException e) {
            sendTextResponse(rawOut, 404, "Not Found", "text/plain", "Asset not found", null);
        }
    }

    private void sendJson(OutputStream rawOut, int code, String reason, JSONObject json, String setCookie)
            throws IOException {
        sendTextResponse(rawOut, code, reason, "application/json; charset=utf-8", json.toString(), setCookie);
    }

    private void sendError(OutputStream rawOut, int code, String reason, String message) throws Exception {
        JSONObject json = new JSONObject();
        json.put("success", false);
        json.put("error", message);
        sendJson(rawOut, code, reason, json, null);
    }

    private void sendRateLimited(OutputStream rawOut, int retryAfterSec, String message) throws Exception {
        JSONObject json = new JSONObject();
        json.put("success", false);
        json.put("error", message);
        Map<String, String> extra = new HashMap<>();
        extra.put("Retry-After", String.valueOf(retryAfterSec));
        sendTextResponse(rawOut, 429, "Too Many Requests", "application/json; charset=utf-8",
                json.toString(), null, extra);
    }

    private void sendTextResponse(
            OutputStream rawOut,
            int code,
            String reason,
            String contentType,
            String body,
            String setCookie
    ) throws IOException {
        sendTextResponse(rawOut, code, reason, contentType, body, setCookie, null);
    }

    private void sendTextResponse(
            OutputStream rawOut,
            int code,
            String reason,
            String contentType,
            String body,
            String setCookie,
            Map<String, String> extraHeaders
    ) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(" ").append(reason).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Content-Length: ").append(bytes.length).append("\r\n");
        sb.append("X-Content-Type-Options: nosniff\r\n");
        sb.append("X-Frame-Options: DENY\r\n");
        if (setCookie != null) {
            sb.append("Set-Cookie: ").append(setCookie).append("\r\n");
        }
        if (extraHeaders != null) {
            for (Map.Entry<String, String> h : extraHeaders.entrySet()) {
                sb.append(h.getKey()).append(": ").append(h.getValue()).append("\r\n");
            }
        }
        sb.append("Connection: close\r\n\r\n");
        rawOut.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
        rawOut.write(bytes);
        rawOut.flush();
    }

    private String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') baos.write(b);
        }
        if (b == -1 && baos.size() == 0) return null;
        return baos.toString(StandardCharsets.ISO_8859_1.name());
    }

    private String readFixedBody(InputStream in, Map<String, String> headers, int maxBytes) throws IOException {
        String cl = headers.get("content-length");
        if (cl == null) return "";
        int len = Math.min(Integer.parseInt(cl.trim()), maxBytes);
        if (len <= 0) return "";
        byte[] buf = new byte[len];
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n < 0) break;
            off += n;
        }
        return new String(buf, 0, off, StandardCharsets.UTF_8);
    }

    private Map<String, String> parseQuery(String qs) {
        Map<String, String> map = new HashMap<>();
        if (qs == null || qs.isEmpty()) return map;
        for (String pair : qs.split("&")) {
            int eq = pair.indexOf('=');
            try {
                if (eq > 0) {
                    map.put(
                            URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                            URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
                    );
                } else if (!pair.isEmpty()) {
                    map.put(URLDecoder.decode(pair, "UTF-8"), "");
                }
            } catch (Exception ignored) {}
        }
        return map;
    }

    private Map<String, String> parseCookies(String header) {
        Map<String, String> map = new HashMap<>();
        if (header == null || header.isEmpty()) return map;
        for (String part : header.split(";")) {
            int eq = part.indexOf('=');
            if (eq > 0) {
                map.put(part.substring(0, eq).trim(), part.substring(eq + 1).trim());
            }
        }
        return map;
    }

    private String[] detectDevice(String ua) {
        String lower = ua.toLowerCase(Locale.ROOT);
        if (lower.contains("android")) return new String[]{"Android Phone", "phone"};
        if (lower.contains("iphone") || lower.contains("ipad")) return new String[]{"iPhone / iPad", "phone"};
        if (lower.contains("windows")) return new String[]{"Windows PC", "desktop"};
        if (lower.contains("macintosh")) return new String[]{"Mac", "desktop"};
        return new String[]{"Browser Device", "other"};
    }

    private JSONObject toJson(FileStore.StoredFileInfo f) throws Exception {
        JSONObject obj = new JSONObject();
        obj.put("name", f.name);
        obj.put("size", f.size);
        obj.put("formattedSize", f.formattedSize);
        obj.put("modifiedAt", f.modifiedAt);
        obj.put("isImage", f.isImage);
        obj.put("isVideo", f.isVideo);
        obj.put("isAudio", f.isAudio);
        obj.put("isPdf", f.isPdf);
        obj.put("url", f.url);
        obj.put("direction", f.direction);
        return obj;
    }

    private void notifyStateChanged() {
        if (stateListener != null) {
            stateListener.onStateChanged();
        }
    }

    private void notifyTransfer(boolean active, String direction, String filename, long bytesDone, long totalBytes) {
        if (stateListener != null) {
            stateListener.onTransferProgress(active, direction, filename, bytesDone, totalBytes);
        }
    }
}
