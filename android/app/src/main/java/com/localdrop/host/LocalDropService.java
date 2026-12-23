package com.localdrop.host;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.widget.Toast;
import androidx.core.app.NotificationCompat;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/** Keeps the server running while the app is in the background. */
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

        HostUiState with(TransferStatus transfer) {
            return new HostUiState(isRunning, url, selectedIp, selectedIface, addresses, roomId, pin, connectedDevices,
                    files, clipboard, transfer);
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
    private static final long NETWORK_CHECK_MS = 5000;
    /** Longest time one transfer may keep the phone awake if its end were ever missed. */
    private static final long WAKE_LIMIT_MS = 6 * 60 * 60 * 1000L;

    private final ExecutorService fileExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService stateExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean refreshQueued = new AtomicBoolean();
    private final Handler main = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private volatile boolean uiVisible = false;
    private List<String> lastIps = Collections.emptyList();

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
        fileStore = new FileStore(new File(getFilesDir(), "localdrop_rooms"));
        HostConfig config = new HostConfig();
        config.port = PORT;
        config.hostname = Build.MODEL != null ? Build.MODEL : "Android phone";
        config.stateFile = new File(getFilesDir(), "pairing.json");
        roomManager = new RoomManager(config);
        server = new LocalDropServer(config, name -> getAssets().open("public/" + name), fileStore, roomManager,
                new LocalDropServer.StateListener() {
                    @Override
                    public void onStateChanged() {
                        refreshState();
                    }

                    @Override
                    public void onTransferProgress(boolean active, String direction, String filename, long bytesDone, long totalBytes) {
                        showTransfer(new TransferStatus(active, direction, filename, bytesDone, totalBytes));
                    }

                    @Override
                    public void onFileReceived(File file) {
                        saveToDownloads(file);
                    }
                });

        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LocalDrop:transfer");
        wakeLock.setReferenceCounted(false);
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "LocalDrop:server");
        wifiLock.setReferenceCounted(false);
        refreshState();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopServer();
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
        String error = null;
        try {
            server.start();
        } catch (IOException e) {
            error = "Could not start: another app is using port " + PORT + ". Close it and try again.";
        }
        HostUiState state = buildState();
        currentState = state;
        try {
            // Must be called after every startForegroundService, even when the server failed
            startForeground(NOTIFICATION_ID, buildNotification(state));
        } catch (RuntimeException e) {
            // Android restarted us in the background but does not allow it
            error = "Android stopped LocalDrop in the background. Open the app to start it again.";
        }
        if (error != null) {
            toast(error);
            stopServer();
            return;
        }
        wifiLock.acquire();
        main.removeCallbacks(networkCheck);
        main.postDelayed(networkCheck, NETWORK_CHECK_MS);
        notifyObserver(state);
    }

    public void stopServer() {
        server.stop();
        main.removeCallbacks(networkCheck);
        if (wifiLock.isHeld()) wifiLock.release();
        if (wakeLock.isHeld()) wakeLock.release();
        activeTransfer = new TransferStatus(false, "", "", 0, 0);
        HostUiState state = buildState();
        currentState = state;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf(); // or Android would start the server again by itself later
        notifyObserver(state);
    }

    /** Turning the hotspot on or joining another Wi-Fi changes the address in the QR code. */
    private final Runnable networkCheck = new Runnable() {
        @Override
        public void run() {
            List<String> ips = new ArrayList<>();
            for (NetworkUtils.NetworkAddr a : NetworkUtils.getNetworkAddresses()) ips.add(a.ip);
            if (!ips.equals(lastIps)) {
                lastIps = ips;
                refreshState();
            }
            main.postDelayed(this, NETWORK_CHECK_MS);
        }
    };

    private void showTransfer(TransferStatus transfer) {
        activeTransfer = transfer;
        if (transfer.active) wakeLock.acquire(WAKE_LIMIT_MS);
        else if (wakeLock.isHeld()) wakeLock.release();
        HostUiState state = currentState.with(transfer);
        currentState = state;
        notifyObserver(state);
    }

    private void saveToDownloads(final File file) {
        try {
            fileExecutor.execute(() -> {
                try {
                    PhoneFiles.copyToDownloads(this, file);
                    // On screen the file list shows it already
                    if (!uiVisible) toast("Received " + file.getName() + ". Saved in Downloads/LocalDrop.");
                } catch (IOException | RuntimeException e) {
                    toast("Received " + file.getName() + ", but it could not be saved to Downloads. Open it from the LocalDrop list.");
                }
            });
        } catch (RejectedExecutionException ignored) {
            // the app is closing; the file stays in the LocalDrop list
        }
    }

    private void toast(final String message) {
        main.post(() -> Toast.makeText(getApplicationContext(), message, Toast.LENGTH_LONG).show());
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
        fileExecutor.execute(() -> {
            String roomId = RoomManager.DEFAULT_ROOM_ID;
            List<FileStore.StoredFileInfo> imported = new ArrayList<>();
            for (Uri uri : uris) {
                try {
                    imported.add(PhoneFiles.importUri(this, fileStore, roomId, uri, (name, done, total) ->
                            showTransfer(new TransferStatus(true, FileStore.DIR_SENT, name, done, total))));
                } catch (IOException | RuntimeException e) {
                    toast(fileStore.freeBytes() < 10 * 1024 * 1024
                            ? "This phone has run out of storage space"
                            : "Could not read one of the files");
                }
            }
            showTransfer(new TransferStatus(false, "", "", 0, 0));
            server.notifyFilesAdded(roomId, imported);
            refreshState();
            if (callback != null) callback.onImported(imported.size());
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
        File file = fileStore.getFile(RoomManager.DEFAULT_ROOM_ID, filename);
        if (file == null) return null;
        Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
        String mime = PhoneFiles.mimeType(filename);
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
        room.clipboard.clear();
        server.notifyClipboardCleared(room.id);
        refreshState();
    }

    public void setUiVisible(boolean visible) {
        uiVisible = visible;
    }

    /** Rebuilds the state in the background; several calls in a row make one rebuild. */
    public void refreshState() {
        if (!refreshQueued.compareAndSet(false, true)) return;
        try {
            stateExecutor.execute(() -> {
                refreshQueued.set(false);
                HostUiState state = buildState();
                currentState = state;
                if (state.isRunning) {
                    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                    if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification(state));
                }
                notifyObserver(state);
            });
        } catch (RejectedExecutionException ignored) {
            // the service is closing
        }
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
                .setSmallIcon(R.drawable.ic_notification)
                .setContentIntent(openIntent)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .build();
    }

    @Override
    public void onDestroy() {
        server.stop();
        main.removeCallbacks(networkCheck);
        if (wifiLock.isHeld()) wifiLock.release();
        if (wakeLock.isHeld()) wakeLock.release();
        fileExecutor.shutdown(); // finishes saving received files
        stateExecutor.shutdown();
        super.onDestroy();
    }
}
