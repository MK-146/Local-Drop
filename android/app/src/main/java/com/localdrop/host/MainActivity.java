package com.localdrop.host;

import android.Manifest;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.ImageView;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.result.ActivityResultCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.IntentCompat;
import androidx.lifecycle.Lifecycle;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.localdrop.host.databinding.ActivityMainBinding;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends AppCompatActivity {

    private ActivityMainBinding binding;
    private LocalDropService hostService;
    private boolean isBound = false;
    private String lastQrUrl = "";
    private String currentFilter = "ALL"; // ALL, RECEIVED, SENT
    private List<FileStore.StoredFileInfo> shownFiles = null;
    private String shownFilter = null;
    private List<RoomManager.ClipboardEntry> shownNotes = null;
    private List<Uri> sharedUris = null; // sent here from another app's Share menu

    private final ActivityResultLauncher<String> permissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), new ActivityResultCallback<Boolean>() {
                @Override
                public void onActivityResult(Boolean granted) {
                    startAndBindService(true);
                }
            });

    private final ActivityResultLauncher<String[]> filePickerLauncher =
            registerForActivityResult(new ActivityResultContracts.OpenMultipleDocuments(), new ActivityResultCallback<List<Uri>>() {
                @Override
                public void onActivityResult(List<Uri> uris) {
                    if (uris != null && !uris.isEmpty() && hostService != null) {
                        importFiles(uris);
                    }
                }
            });

    private final ServiceConnection serviceConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {
            LocalDropService.LocalBinder binder = (LocalDropService.LocalBinder) service;
            hostService = binder.getService();
            hostService.setUiVisible(getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED));
            isBound = true;
            importSharedFiles();
            hostService.setStateObserver(new LocalDropService.StateObserver() {
                @Override
                public void onStateUpdated(final LocalDropService.HostUiState state) {
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            renderState(state);
                        }
                    });
                }
            });
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            hostService = null;
            isBound = false;
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        binding = ActivityMainBinding.inflate(getLayoutInflater());
        setContentView(binding.getRoot());

        setupClicks();
        if (savedInstanceState == null) takeSharedFiles(getIntent());
        bindExistingService();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        takeSharedFiles(intent);
        importSharedFiles();
    }

    private void takeSharedFiles(Intent intent) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri uri = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (uri != null) uris.add(uri);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            List<Uri> many = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (many != null) uris.addAll(many);
        }
        // Only files other apps own: a path could point into our own private folder
        uris.removeIf(u -> !"content".equals(u.getScheme()) || (getPackageName() + ".fileprovider").equals(u.getAuthority()));
        if (!uris.isEmpty()) sharedUris = uris;
    }

    private void importSharedFiles() {
        if (sharedUris == null || hostService == null) return;
        List<Uri> uris = sharedUris;
        sharedUris = null;
        importFiles(uris);
        if (!hostService.getCurrentState().isRunning) ensurePermissionsThenStart();
    }

    private void importFiles(List<Uri> uris) {
        hostService.importFilesFromPhone(uris, count -> runOnUiThread(() ->
                Toast.makeText(this, count == 1 ? "1 file is ready for the other device" : count + " files are ready for the other device", Toast.LENGTH_SHORT).show()));
    }

    private void setupClicks() {
        binding.btnStart.setOnClickListener(v -> ensurePermissionsThenStart());
        binding.btnStop.setOnClickListener(v -> {
            if (hostService == null) return;
            if (hostService.getCurrentState().transfer.active) {
                confirm("Stop sharing?", "A file is still being transferred. It will be cut off.", "Stop",
                        () -> hostService.stopServer());
            } else {
                hostService.stopServer();
            }
        });

        binding.btnCopyLink.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService == null) return;
                String url = hostService.getCurrentState().url;
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("LocalDrop Pair Link", url));
                    Toast.makeText(MainActivity.this, "Link copied", Toast.LENGTH_SHORT).show();
                }
            }
        });

        binding.btnRegenPin.setOnClickListener(v -> {
            if (hostService == null) return;
            if (hostService.getCurrentState().connectedDevices > 0) {
                confirm("Make a new PIN?", "Connected devices are signed out and have to scan the new code.", "New PIN",
                        () -> hostService.regeneratePin());
            } else {
                hostService.regeneratePin();
            }
        });

        binding.btnSwitchIp.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService != null) {
                    hostService.cycleNetworkIp();
                }
            }
        });

        binding.btnPickFiles.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                filePickerLauncher.launch(new String[]{"*/*"});
            }
        });

        binding.btnOpenBrowser.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService == null) return;
                Uri url = Uri.parse("http://127.0.0.1:" + LocalDropService.PORT + "/#pin=" + hostService.getCurrentState().pin);
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (android.content.ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "No browser on this phone", Toast.LENGTH_SHORT).show();
                }
            }
        });

        View.OnClickListener join = v -> startActivity(new Intent(this, JoinActivity.class));
        binding.btnJoin.setOnClickListener(join);
        binding.btnJoinOther.setOnClickListener(join);
        updateFilterTabs();
        binding.etClipboardNote.setOnEditorActionListener((v, action, event) -> binding.btnSendClipboard.performClick());

        binding.filterAll.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setFilter("ALL");
            }
        });
        binding.filterReceived.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setFilter("RECEIVED");
            }
        });
        binding.filterSent.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setFilter("SENT");
            }
        });

        binding.btnSendClipboard.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService == null) return;
                String text = binding.etClipboardNote.getText().toString().trim();
                if (text.isEmpty()) return;
                hostService.addClipboardNote(text);
                binding.etClipboardNote.setText("");
            }
        });

        binding.btnClearClipboard.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService != null) {
                    hostService.clearClipboardNotes();
                }
            }
        });
    }

    private void setFilter(String filter) {
        currentFilter = filter;
        updateFilterTabs();
        if (hostService != null) {
            renderFiles(hostService.getCurrentState().files);
        }
    }

    private void updateFilterTabs() {
        styleTab(binding.filterAll, "ALL".equals(currentFilter));
        styleTab(binding.filterReceived, "RECEIVED".equals(currentFilter));
        styleTab(binding.filterSent, "SENT".equals(currentFilter));
    }

    private void styleTab(TextView tab, boolean selected) {
        tab.setBackgroundResource(selected ? R.drawable.bg_tab_selected : 0);
        tab.setTextColor(ContextCompat.getColor(this, selected ? R.color.text_primary : R.color.text_secondary));
        tab.setSelected(selected);
    }

    private void confirm(String title, String message, String action, Runnable onYes) {
        new MaterialAlertDialogBuilder(this)
                .setTitle(title)
                .setMessage(message)
                .setPositiveButton(action, (d, w) -> {
                    if (hostService != null) onYes.run();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void ensurePermissionsThenStart() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            int status = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS);
            if (status != PackageManager.PERMISSION_GRANTED) {
                permissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS);
                return;
            }
        }
        // Android 8 and 9 need this to save received files to Downloads
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            permissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE);
            return;
        }
        startAndBindService(true);
    }

    private void bindExistingService() {
        Intent intent = new Intent(this, LocalDropService.class);
        bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE);
    }

    private void startAndBindService(boolean autoStartServer) {
        Intent intent = new Intent(this, LocalDropService.class);
        if (autoStartServer) {
            ContextCompat.startForegroundService(this, intent);
        }
        if (!isBound) {
            bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE);
        } else if (hostService != null) {
            hostService.startServer();
        }
    }

    private void renderState(LocalDropService.HostUiState state) {
        int whenRunning = state.isRunning ? View.VISIBLE : View.GONE;
        binding.idlePanel.setVisibility(state.isRunning ? View.GONE : View.VISIBLE);
        binding.tvDevices.setVisibility(whenRunning);
        binding.qrCard.setVisibility(whenRunning);
        binding.actionsRow.setVisibility(whenRunning);
        binding.clipboardPanel.setVisibility(whenRunning);
        binding.bottomBar.setVisibility(whenRunning);

        if (state.isRunning) {
            int n = state.connectedDevices;
            binding.tvDevices.setText(n == 0 ? "Waiting for devices" : n == 1 ? "1 device" : n + " devices");
            binding.tvPin.setText(state.pin.length() == 6 ? state.pin.substring(0, 3) + " " + state.pin.substring(3) : state.pin);
            binding.tvPin.setContentDescription("PIN " + state.pin.replace("", " ").trim());

            boolean canSwitch = state.addresses != null && state.addresses.size() > 1;
            binding.tvAddressLabel.setText(canSwitch ? "Address. Tap to use another network" : "Address");
            boolean offline = state.addresses == null || state.addresses.isEmpty();
            binding.tvAddress.setText(offline ? "Turn on Wi-Fi or Mobile Hotspot first" : state.selectedIp + ":" + LocalDropService.PORT);
            binding.ivQrCode.setAlpha(offline ? 0.15f : 1f);
            binding.btnSwitchIp.setClickable(canSwitch);

            if (state.url != null && !state.url.isEmpty() && !state.url.equals(lastQrUrl)) {
                lastQrUrl = state.url;
                binding.ivQrCode.setImageBitmap(QrGenerator.generateBitmap(state.url, 720));
            }
        }

        renderTransferProgress(state.transfer);
        renderFiles(state.files);
        binding.filesPanel.setVisibility(state.isRunning || !state.files.isEmpty() ? View.VISIBLE : View.GONE);
        renderClipboard(state.clipboard);
    }

    private void renderTransferProgress(LocalDropService.TransferStatus transfer) {
        boolean active = transfer != null && transfer.active;
        binding.transferPanel.setVisibility(active ? View.VISIBLE : View.GONE);
        if (!active) return;
        binding.tvTransferTitle.setText(
                (FileStore.DIR_SENT.equals(transfer.direction) ? "Sending " : "Receiving ") + transfer.filename);
        if (transfer.totalBytes > 0) {
            int pct = (int) Math.min(100, (transfer.bytesDone * 100L) / transfer.totalBytes);
            if (binding.transferProgressBar.isIndeterminate()) binding.transferProgressBar.setIndeterminate(false);
            binding.transferProgressBar.setProgressCompat(pct, true);
            binding.tvTransferStats.setText(pct + "% of " + FileStore.formatBytes(transfer.totalBytes));
        } else {
            binding.transferProgressBar.setIndeterminate(true);
            binding.tvTransferStats.setText(FileStore.formatBytes(transfer.bytesDone));
        }
    }

    private void renderFiles(List<FileStore.StoredFileInfo> files) {
        // Progress updates keep the same list: do not rebuild it several times a second
        if (files == shownFiles && currentFilter.equals(shownFilter)) return;
        shownFiles = files;
        shownFilter = currentFilter;
        binding.tvFilesHeader.setText(files.isEmpty() ? "Files" : "Files (" + files.size() + ")");
        binding.filterTabs.setVisibility(files.isEmpty() ? View.GONE : View.VISIBLE);
        List<FileStore.StoredFileInfo> filtered = new ArrayList<>();
        for (FileStore.StoredFileInfo f : files) {
            if ("ALL".equals(currentFilter) || currentFilter.equals(f.direction)) {
                filtered.add(f);
            }
        }

        binding.filesListContainer.removeAllViews();
        if (filtered.isEmpty()) {
            binding.tvFilesEmpty.setVisibility(View.VISIBLE);
            return;
        }
        binding.tvFilesEmpty.setVisibility(View.GONE);

        LayoutInflater inflater = LayoutInflater.from(this);
        for (final FileStore.StoredFileInfo file : filtered) {
            View row = inflater.inflate(R.layout.item_file, binding.filesListContainer, false);
            ((ImageView) row.findViewById(R.id.ivFileIcon)).setImageResource(
                    file.isImage ? R.drawable.ic_image
                            : file.isVideo ? R.drawable.ic_video
                            : file.isAudio ? R.drawable.ic_audio
                            : R.drawable.ic_file);
            ((TextView) row.findViewById(R.id.tvFileName)).setText(file.name);
            boolean sent = FileStore.DIR_SENT.equals(file.direction);
            ((TextView) row.findViewById(R.id.tvFileDetails)).setText((sent ? "Sent" : "Received") + " · " + file.formattedSize);

            row.setOnClickListener(v -> openFile(file.name));
            View delete = row.findViewById(R.id.btnDeleteFile);
            delete.setContentDescription("Remove " + file.name);
            delete.setOnClickListener(v -> confirm("Remove " + file.name + "?",
                    sent ? "Other devices can no longer get it. Your original file stays."
                            : "Other devices can no longer get it. The copy in Downloads stays.",
                    "Remove", () -> hostService.deleteFile(file.name)));

            binding.filesListContainer.addView(row);
        }
    }

    private void openFile(String filename) {
        if (hostService == null) return;
        Intent intent = hostService.buildOpenFileIntent(filename);
        if (intent == null) {
            Toast.makeText(this, "File not found", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            startActivity(Intent.createChooser(intent, "Open " + filename));
        } catch (Exception e) {
            Toast.makeText(this, "No app available to open this file", Toast.LENGTH_SHORT).show();
        }
    }

    private void renderClipboard(List<RoomManager.ClipboardEntry> entries) {
        if (entries == shownNotes) return;
        shownNotes = entries;
        binding.clipboardListContainer.removeAllViews();
        boolean empty = entries == null || entries.isEmpty();
        binding.btnClearClipboard.setVisibility(empty ? View.GONE : View.VISIBLE);
        if (empty) return;
        LayoutInflater inflater = LayoutInflater.from(this);
        for (final RoomManager.ClipboardEntry entry : entries) {
            View row = inflater.inflate(R.layout.item_note, binding.clipboardListContainer, false);
            ((TextView) row.findViewById(R.id.tvNote)).setText(entry.text);
            ((TextView) row.findViewById(R.id.tvNoteSender)).setText("From " + entry.sender);
            row.setOnClickListener(v -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null) return;
                cm.setPrimaryClip(ClipData.newPlainText("LocalDrop", entry.text));
                Toast.makeText(this, "Copied", Toast.LENGTH_SHORT).show();
            });
            binding.clipboardListContainer.addView(row);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (hostService != null) {
            hostService.setUiVisible(true);
            hostService.refreshState();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (hostService != null) hostService.setUiVisible(false);
    }

    @Override
    protected void onDestroy() {
        if (isBound) {
            if (hostService != null) {
                hostService.setStateObserver(null);
            }
            unbindService(serviceConnection);
            isBound = false;
        }
        super.onDestroy();
    }
}
