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
import android.widget.ImageButton;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.result.ActivityResultCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.IntentCompat;
import com.google.android.material.button.MaterialButton;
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
                Toast.makeText(this, "Ready to send " + count + " file(s)!", Toast.LENGTH_SHORT).show()));
    }

    private void setupClicks() {
        binding.btnToggleServer.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService != null && hostService.getCurrentState().isRunning) {
                    hostService.stopServer();
                } else {
                    ensurePermissionsThenStart();
                }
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
                    Toast.makeText(MainActivity.this, "Pair link copied!", Toast.LENGTH_SHORT).show();
                }
            }
        });

        binding.btnRegenPin.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (hostService != null) {
                    hostService.regeneratePin();
                    Toast.makeText(MainActivity.this, "New 6-digit PIN generated", Toast.LENGTH_SHORT).show();
                }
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

        binding.btnJoin.setOnClickListener(v -> startActivity(new Intent(this, JoinActivity.class)));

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
                Toast.makeText(MainActivity.this, "Note sent to room!", Toast.LENGTH_SHORT).show();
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
        updateFilterChips();
        if (hostService != null) {
            renderFiles(hostService.getCurrentState().files);
        }
    }

    private void updateFilterChips() {
        applyChipStyle(binding.filterAll, "ALL".equals(currentFilter));
        applyChipStyle(binding.filterReceived, "RECEIVED".equals(currentFilter));
        applyChipStyle(binding.filterSent, "SENT".equals(currentFilter));
    }

    private void applyChipStyle(TextView chip, boolean selected) {
        chip.setBackgroundResource(selected ? R.drawable.bg_pill_accent : R.drawable.bg_pill_stopped);
        chip.setTextColor(ContextCompat.getColor(this, selected ? R.color.accent_blue : R.color.text_secondary));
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
        if (state.isRunning) {
            binding.statusBadge.setText("● Running");
            binding.statusBadge.setBackgroundResource(R.drawable.bg_pill_running);
            binding.statusBadge.setTextColor(ContextCompat.getColor(this, R.color.success_green));
            binding.btnToggleServer.setText("Stop sharing");
            binding.btnToggleServer.setBackgroundTintList(
                    ContextCompat.getColorStateList(this, R.color.danger_red));
            binding.idleGuideBox.setVisibility(View.GONE);
            binding.qrCard.setVisibility(View.VISIBLE);
            binding.actionsCard.setVisibility(View.VISIBLE);
            binding.clipboardCard.setVisibility(View.VISIBLE);

            binding.tvPinDisplay.setText("PIN: " + state.pin);
            binding.tvUrlDisplay.setText(state.url);
            binding.tvDevicesPill.setText(state.connectedDevices + " Connected");

            if (state.addresses != null && state.addresses.size() > 1) {
                binding.btnSwitchIp.setVisibility(View.VISIBLE);
                binding.btnSwitchIp.setText("Network: " + state.selectedIface + " (" + state.selectedIp + ") · Tap to switch");
            } else {
                binding.btnSwitchIp.setVisibility(View.VISIBLE);
                binding.btnSwitchIp.setText("Interface: " + state.selectedIface + " (" + state.selectedIp + ")");
            }

            if (state.url != null && !state.url.isEmpty() && !state.url.equals(lastQrUrl)) {
                lastQrUrl = state.url;
                binding.ivQrCode.setImageBitmap(QrGenerator.generateBitmap(state.url, 420));
            }
        } else {
            binding.statusBadge.setText("● Stopped");
            binding.statusBadge.setBackgroundResource(R.drawable.bg_pill_stopped);
            binding.statusBadge.setTextColor(ContextCompat.getColor(this, R.color.text_secondary));
            binding.btnToggleServer.setText("Share from this phone");
            binding.btnToggleServer.setBackgroundTintList(
                    ContextCompat.getColorStateList(this, R.color.accent_blue));
            binding.idleGuideBox.setVisibility(View.VISIBLE);
            binding.qrCard.setVisibility(View.GONE);
            binding.actionsCard.setVisibility(View.GONE);
            binding.clipboardCard.setVisibility(View.GONE);
        }

        renderTransferProgress(state.transfer);
        renderFiles(state.files);
        renderClipboard(state.clipboard);
    }

    private void renderTransferProgress(LocalDropService.TransferStatus transfer) {
        if (transfer != null && transfer.active) {
            binding.transferCard.setVisibility(View.VISIBLE);
            String arrow = FileStore.DIR_SENT.equals(transfer.direction) ? "↑ Sending " : "↓ Receiving ";
            binding.tvTransferTitle.setText(arrow + transfer.filename);

            if (transfer.totalBytes > 0) {
                int pct = (int) Math.min(100, (transfer.bytesDone * 100L) / transfer.totalBytes);
                binding.transferProgressBar.setIndeterminate(false);
                binding.transferProgressBar.setProgress(pct);
                binding.tvTransferPercent.setText(pct + "%");
                binding.tvTransferStats.setText(
                        FileStore.formatBytes(transfer.bytesDone) + " / " + FileStore.formatBytes(transfer.totalBytes));
            } else {
                binding.transferProgressBar.setIndeterminate(true);
                binding.tvTransferPercent.setText("...");
                binding.tvTransferStats.setText(FileStore.formatBytes(transfer.bytesDone) + " transferred");
            }
        } else {
            binding.transferCard.setVisibility(View.GONE);
        }
    }

    private void renderFiles(List<FileStore.StoredFileInfo> files) {
        // Progress updates keep the same list: do not rebuild it several times a second
        if (files == shownFiles && currentFilter.equals(shownFilter)) return;
        shownFiles = files;
        shownFilter = currentFilter;
        binding.tvFilesHeader.setText("Sent & Received Files (" + files.size() + ")");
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
            TextView tvIcon = row.findViewById(R.id.tvFileIcon);
            TextView tvName = row.findViewById(R.id.tvFileName);
            TextView tvDir = row.findViewById(R.id.tvFileDirection);
            TextView tvSize = row.findViewById(R.id.tvFileSize);
            MaterialButton btnOpen = row.findViewById(R.id.btnOpenFile);
            ImageButton btnDelete = row.findViewById(R.id.btnDeleteFile);

            if (file.isImage) tvIcon.setText("🖼️");
            else if (file.isVideo) tvIcon.setText("🎬");
            else if (file.isAudio) tvIcon.setText("🎵");
            else if (file.isPdf) tvIcon.setText("📕");
            else tvIcon.setText("📄");

            tvName.setText(file.name);
            tvSize.setText(file.formattedSize);

            if (FileStore.DIR_SENT.equals(file.direction)) {
                tvDir.setText("↑ Sent");
                tvDir.setBackgroundResource(R.drawable.bg_pill_accent);
                tvDir.setTextColor(ContextCompat.getColor(this, R.color.accent_blue));
            } else {
                tvDir.setText("↓ Received");
                tvDir.setBackgroundResource(R.drawable.bg_pill_running);
                tvDir.setTextColor(ContextCompat.getColor(this, R.color.success_green));
            }

            View.OnClickListener openListener = new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    openFile(file.name);
                }
            };
            row.setOnClickListener(openListener);
            btnOpen.setOnClickListener(openListener);

            btnDelete.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (hostService != null) {
                        hostService.deleteFile(file.name);
                        Toast.makeText(MainActivity.this, "Deleted " + file.name, Toast.LENGTH_SHORT).show();
                    }
                }
            });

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
        binding.clipboardListContainer.removeAllViews();
        if (entries == null || entries.isEmpty()) {
            return;
        }
        for (final RoomManager.ClipboardEntry entry : entries) {
            TextView tv = new TextView(this);
            tv.setBackgroundResource(R.drawable.bg_pill_stopped);
            tv.setPadding(28, 18, 28, 18);
            tv.setTextColor(ContextCompat.getColor(this, R.color.text_primary));
            tv.setTextSize(13f);
            tv.setText(entry.sender + ": " + entry.text + "\n(Tap to copy)");
            android.widget.LinearLayout.LayoutParams lp = new android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                    android.widget.LinearLayout.LayoutParams.WRAP_CONTENT
            );
            lp.bottomMargin = 14;
            tv.setLayoutParams(lp);
            tv.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("Shared Note", entry.text));
                        Toast.makeText(MainActivity.this, "Copied to clipboard!", Toast.LENGTH_SHORT).show();
                    }
                }
            });
            binding.clipboardListContainer.addView(tv);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (hostService != null) {
            hostService.refreshState();
        }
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
