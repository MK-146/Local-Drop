package com.localdrop.host;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class LocalDropService extends Service {

    public static final String CHANNEL_ID = "localdrop_host_channel";
    public static final int NOTIFICATION_ID = 1001;
    public static final String ACTION_STOP = "com.localdrop.host.ACTION_STOP";
    public static final int PORT = 5050;

    public static final class TransferStatus {
        public final boolean active;
        public final String direction; // SENT or RECEIVED
        public final String filename;
        public final long bytesDone;
        public final long totalBytes;

        public TransferStatus(boolean active, String direction, String filename, long bytesDone, long totalBytes) {
            this.active = active;
            this.direction = direction;
            this.filename = filename;
            this.bytesDone = bytesDone;
            this.totalBytes = totalBytes;
        }
    }

    public static final class HostUiState {
        public final boolean isRunning;
        public final String url;
        public final String selectedIp;
        public final String selectedIface;
        public final List<NetworkUtils.NetworkAddr> addresses;
        public final String roomId;
        public final String pin;
        public final int connectedDevices;
        public final List<FileStore.StoredFileInfo> files;
        public final List<RoomManager.ClipboardEntry> clipboard;
        public final TransferStatus transfer;

        public HostUiState(
                boolean isRunning,
                String url,
                String selectedIp,
                String selectedIface,
                List<NetworkUtils.NetworkAddr> addresses,
                String roomId,
                String pin,
                int connectedDevices,
                List<FileStore.StoredFileInfo> files,
                List<RoomManager.ClipboardEntry> clipboard,
                TransferStatus transfer
        ) {
            this.isRunning = isRunning;
            this.url = url;
            this.selectedIp = selectedIp;
            this.selectedIface = selectedIface;
            this.addresses = addresses;
            this.roomId = roomId;
            this.pin = pin;
            this.connectedDevices = connectedDevices;
            this.files = files;
            this.clipboard = clipboard;
            this.transfer = transfer;
        }
    }

    public interface StateObserver {
        void onStateUpdated(HostUiState state);
    }

    public interface ImportCallback {
        void onImported(int count);
    }

    public class LocalBinder extends Binder {
        public LocalDropService getService() {
            return LocalDropService.this;
        }
    }

    private final IBinder binder = new LocalBinder();
    private final ExecutorService bgExecutor = Executors.newSingleThreadExecutor();

    private FileStore fileStore;
    private RoomManager roomManager;
    private LocalDropServer server;
    private volatile StateObserver observer;
    private volatile String preferredIp = null;
    private volatile TransferStatus activeTransfer = new TransferStatus(false, "", "", 0, 0);
    private volatile HostUiState currentState = new HostUiState(
            false, "", "127.0.0.1", "lo", Collections.<NetworkUtils.NetworkAddr>emptyList(),
            RoomManager.DEFAULT_ROOM_ID, "------", 0,
            Collections.<FileStore.StoredFileInfo>emptyList(),
            Collections.<RoomManager.ClipboardEntry>emptyList(),
            new TransferStatus(false, "", "", 0, 0)
    );

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        fileStore = new FileStore(getApplicationContext());
        roomManager = new RoomManager(fileStore.getRootDir());
        server = new LocalDropServer(
                getApplicationContext(),
                fileStore,
                roomManager,
                PORT,
                new LocalDropServer.StateListener() {
                    @Override
                    public void onStateChanged() {
                        refreshState();
                    }

                    @Override
                    public void onTransferProgress(boolean active, String direction, String filename, long bytesDone, long totalBytes) {
                        activeTransfer = new TransferStatus(active, direction, filename, bytesDone, totalBytes);
                        HostUiState updated = buildState();
                        currentState = updated;
                        notifyObserver(updated);
                    }
                }
        );
        refreshState();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopServer();
            stopSelf();
            return START_NOT_STICKY;
        }
        startServer();
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    public void setStateObserver(StateObserver observer) {
        this.observer = observer;
        if (observer != null) {
            observer.onStateUpdated(currentState);
        }
    }

    public HostUiState getCurrentState() {
        return currentState;
    }

    public void startServer() {
        if (!server.isRunning()) {
            try {
                server.start();
            } catch (IOException ignored) {
            }
        }
        HostUiState state = buildState();
        currentState = state;
        startForeground(NOTIFICATION_ID, buildNotification(state));
        notifyObserver(state);
    }

    public void stopServer() {
        server.stop();
        activeTransfer = new TransferStatus(false, "", "", 0, 0);
        HostUiState state = buildState();
        currentState = state;
        stopForeground(STOP_FOREGROUND_REMOVE);
        notifyObserver(state);
    }

    public void regeneratePin() {
        RoomManager.RoomState room = roomManager.getRoom(RoomManager.DEFAULT_ROOM_ID);
        if (room == null) return;
        roomManager.regeneratePin(room);
        server.kickRoom(room.id);
        refreshState();
    }

    public void cycleNetworkIp() {
        List<NetworkUtils.NetworkAddr> addrs = NetworkUtils.getNetworkAddresses();
        if (addrs.size() <= 1) return;
        int curIdx = 0;
        for (int i = 0; i < addrs.size(); i++) {
            if (addrs.get(i).ip.equals(currentState.selectedIp)) {
                curIdx = i;
                break;
            }
        }
        NetworkUtils.NetworkAddr next = addrs.get((curIdx + 1) % addrs.size());
        preferredIp = next.ip;
        refreshState();
    }

    public void importFilesFromPhone(final List<Uri> uris, final ImportCallback callback) {
        bgExecutor.execute(new Runnable() {
            @Override
            public void run() {
                String roomId = RoomManager.DEFAULT_ROOM_ID;
                List<FileStore.StoredFileInfo> imported = new ArrayList<>();
                try {
                    for (Uri uri : uris) {
                        try {
                            FileStore.StoredFileInfo info = fileStore.importContentUri(
                                    roomId,
                                    uri,
                                    new FileStore.TransferProgressCallback() {
                                        @Override
                                        public void onProgress(String filename, long bytesCopied, long totalBytes) {
                                            activeTransfer = new TransferStatus(true, FileStore.DIR_SENT, filename, bytesCopied, totalBytes);
                                            HostUiState s = buildState();
                                            currentState = s;
                                            notifyObserver(s);
                                        }
                                    }
                            );
                            if (info != null) {
                                imported.add(info);
                            }
                        } catch (IOException ignored) {
                        }
                    }
                } finally {
                    activeTransfer = new TransferStatus(false, "", "", 0, 0);
                }

                if (!imported.isEmpty()) {
                    server.notifyFilesAdded(roomId, imported);
                }
                refreshState();
                if (callback != null) {
                    callback.onImported(imported.size());
                }
            }
        });
    }

    public boolean deleteFile(String filename) {
        boolean ok = fileStore.deleteFile(RoomManager.DEFAULT_ROOM_ID, filename);
        if (ok) {
            server.notifyFileDeleted(RoomManager.DEFAULT_ROOM_ID, filename);
            refreshState();
        }
        return ok;
    }

    public Intent buildOpenFileIntent(String filename) {
        Uri uri = fileStore.getShareUri(RoomManager.DEFAULT_ROOM_ID, filename);
        if (uri == null) return null;
        String mime = fileStore.guessMimeType(filename);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, mime);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        return intent;
    }

    public void addClipboardNote(String text) {
        if (text == null || text.trim().isEmpty()) return;
        RoomManager.RoomState room = roomManager.getRoom(RoomManager.DEFAULT_ROOM_ID);
        if (room == null) return;
        String sender = Build.MODEL != null ? Build.MODEL : "Host Phone";
        RoomManager.ClipboardEntry entry = roomManager.addClipboard(room, text.trim(), sender);
        server.notifyClipboardAdded(room.id, entry);
        refreshState();
    }

    public void clearClipboardNotes() {
        RoomManager.RoomState room = roomManager.getRoom(RoomManager.DEFAULT_ROOM_ID);
        if (room == null) return;
        roomManager.clearClipboard(room);
        server.notifyClipboardCleared(room.id);
        refreshState();
    }

    public void refreshState() {
        HostUiState state = buildState();
        currentState = state;
        if (state.isRunning) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(NOTIFICATION_ID, buildNotification(state));
            }
        }
        notifyObserver(state);
    }

    private void notifyObserver(HostUiState state) {
        StateObserver obs = this.observer;
        if (obs != null) {
            obs.onStateUpdated(state);
        }
    }

    private HostUiState buildState() {
        RoomManager.RoomState room = roomManager.getRoom(RoomManager.DEFAULT_ROOM_ID);
        List<NetworkUtils.NetworkAddr> addrs = NetworkUtils.getNetworkAddresses();
        NetworkUtils.NetworkAddr chosen = null;
        if (preferredIp != null) {
            for (NetworkUtils.NetworkAddr a : addrs) {
                if (a.ip.equals(preferredIp)) {
                    chosen = a;
                    break;
                }
            }
        }
        if (chosen == null && !addrs.isEmpty()) {
            chosen = addrs.get(0);
        }

        String ip = chosen != null ? chosen.ip : "127.0.0.1";
        String iface = chosen != null ? chosen.iface : "lo";
        String pin = room != null ? room.pin : "------";
        String pairUrl = "http://" + ip + ":" + PORT + "/#pin=" + pin;

        List<FileStore.StoredFileInfo> files = room != null ? fileStore.listFiles(room.id) : Collections.<FileStore.StoredFileInfo>emptyList();
        List<RoomManager.ClipboardEntry> clipboard = room != null ? new ArrayList<>(room.clipboard) : Collections.<RoomManager.ClipboardEntry>emptyList();
        int devices = room != null ? room.devices.size() : 0;

        return new HostUiState(
                server.isRunning(),
                pairUrl,
                ip,
                iface,
                addrs,
                RoomManager.DEFAULT_ROOM_ID,
                pin,
                devices,
                files,
                clipboard,
                activeTransfer
        );
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "LocalDrop Offline Server",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Keeps offline file transfer server active in the background");
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildNotification(HostUiState state) {
        PendingIntent openIntent = PendingIntent.getActivity(
                this,
                0,
                new Intent(this, MainActivity.class),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        PendingIntent stopIntent = PendingIntent.getService(
                this,
                1,
                new Intent(this, LocalDropService.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("LocalDrop Host Active · PIN: " + state.pin)
                .setContentText(state.url + " (" + state.connectedDevices + " connected)")
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentIntent(openIntent)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent)
                .setOngoing(true)
                .build();
    }

    @Override
    public void onDestroy() {
        server.stop();
        bgExecutor.shutdownNow();
        super.onDestroy();
    }
}
