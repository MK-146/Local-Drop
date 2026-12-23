package com.localdrop.host;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;
import com.localdrop.host.databinding.ActivityJoinBinding;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/** Uses LocalDrop running on another PC or phone: shows that device's page inside the app. */
public class JoinActivity extends AppCompatActivity {

    private static final String PREFS = "join";
    private static final String LAST_ADDRESS = "last_address";
    private static final int DOWNLOAD_ATTEMPTS = 6;
    /** A firewall drops the connection silently; the web view alone would show a blank page for minutes. */
    private static final long CONNECT_TIMEOUT_MS = 10_000;
    private static final String UNREACHABLE = "Cannot reach that device. Check that LocalDrop is open there, both devices "
            + "are on the same Wi-Fi or hotspot, and the PC's firewall allows LocalDrop.";

    private ActivityJoinBinding binding;
    private String origin; // http://host:port of the device we are connected to
    private ValueCallback<Uri[]> fileCallback;
    private final Runnable connectTimeout = () -> disconnect(UNREACHABLE);
    private final ExecutorService downloads = Executors.newSingleThreadExecutor();
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback wifiCallback;

    private final ActivityResultLauncher<ScanOptions> scanner = registerForActivityResult(new ScanContract(), result -> {
        if (result.getContents() != null) connect(result.getContents());
    });

    private final ActivityResultLauncher<Intent> picker =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                List<Uri> uris = new ArrayList<>();
                Intent data = result.getResultCode() == RESULT_OK ? result.getData() : null;
                if (data != null && data.getClipData() != null) {
                    ClipData clip = data.getClipData();
                    for (int i = 0; i < clip.getItemCount(); i++) uris.add(clip.getItemAt(i).getUri());
                } else if (data != null && data.getData() != null) {
                    uris.add(data.getData());
                }
                if (fileCallback != null) fileCallback.onReceiveValue(uris.toArray(new Uri[0]));
                fileCallback = null;
            });

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        binding = ActivityJoinBinding.inflate(getLayoutInflater());
        setContentView(binding.getRoot());
        preferWifi();
        setupWebView();

        binding.etAddress.setText(getSharedPreferences(PREFS, MODE_PRIVATE).getString(LAST_ADDRESS, ""));
        binding.btnScan.setOnClickListener(v -> scanner.launch(new ScanOptions()
                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("Point at the QR code shown by LocalDrop")
                .setBeepEnabled(false)
                .setOrientationLocked(false)));
        binding.btnConnect.setOnClickListener(v -> connect(binding.etAddress.getText().toString()));
        binding.etAddress.setOnEditorActionListener((v, action, event) -> {
            connect(binding.etAddress.getText().toString());
            return true;
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (origin != null) disconnect(null);
                else finish();
            }
        });
    }

    /**
     * A hotspot without internet is not Android's first choice while mobile data is on, so
     * requests to the other device would go out over mobile data. Use the Wi-Fi instead.
     */
    private void preferWifi() {
        connectivity = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkRequest wifi = new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build();
        wifiCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                connectivity.bindProcessToNetwork(network);
            }

            @Override
            public void onLost(Network network) {
                connectivity.bindProcessToNetwork(null);
            }
        };
        connectivity.registerNetworkCallback(wifi, wifiCallback);
    }

    @SuppressLint("SetJavaScriptEnabled") // LocalDrop's own page; no app functions are exposed to it
    private void setupWebView() {
        WebSettings s = binding.web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " LocalDropApp/" + BuildConfig.VERSION_NAME);

        binding.web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (origin != null && origin.equals(uri.getScheme() + "://" + uri.getAuthority())) return false;
                if ("http".equals(uri.getScheme()) || "https".equals(uri.getScheme())) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (ActivityNotFoundException ignored) {
                        // no browser
                    }
                }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (origin != null && request.isForMainFrame()) disconnect(UNREACHABLE);
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                if (origin == null || !url.startsWith(origin)) return;
                binding.web.removeCallbacks(connectTimeout);
                showProgress(null);
            }
        });

        binding.web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("*/*")
                        .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    picker.launch(pick);
                    return true;
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
            }
        });

        binding.web.setDownloadListener((url, userAgent, disposition, mime, length) -> {
            String name = Uri.parse(url).getLastPathSegment();
            String cookie = CookieManager.getInstance().getCookie(url);
            try {
                downloads.execute(() -> download(url, name == null ? "" : name, cookie));
            } catch (RejectedExecutionException ignored) {
                // closing
            }
        });
    }

    private void connect(String address) {
        String url = HostAddress.toUrl(address);
        if (url == null) {
            showError("That is not a LocalDrop address. It looks like 192.168.1.10:5050.");
            return;
        }
        Uri uri = Uri.parse(url);
        origin = uri.getScheme() + "://" + uri.getAuthority();
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(LAST_ADDRESS, uri.getAuthority()).apply();
        binding.etAddress.setText(uri.getAuthority());
        binding.tvError.setVisibility(View.GONE);
        ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                .hideSoftInputFromWindow(binding.etAddress.getWindowToken(), 0);
        binding.etAddress.clearFocus();
        binding.connectPanel.setVisibility(View.GONE);
        binding.webPanel.setVisibility(View.VISIBLE);
        // Transfers stop when the phone sleeps
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        showProgress("Connecting to " + uri.getAuthority() + "…");
        binding.web.postDelayed(connectTimeout, CONNECT_TIMEOUT_MS);
        binding.web.loadUrl(url);
    }

    private void disconnect(String error) {
        origin = null;
        binding.web.removeCallbacks(connectTimeout);
        showProgress(null);
        binding.web.stopLoading();
        binding.web.loadUrl("about:blank");
        binding.webPanel.setVisibility(View.GONE);
        binding.connectPanel.setVisibility(View.VISIBLE);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (error != null) showError(error);
    }

    private void showError(String message) {
        binding.tvError.setText(message);
        binding.tvError.setVisibility(View.VISIBLE);
    }

    // ---------- downloads (one after another) ----------

    private void download(String url, String name, String cookie) {
        try (PhoneFiles.Download target = new PhoneFiles.Download(this, name)) {
            long done = 0;
            String etag = null;
            for (int attempt = 1; ; attempt++) {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(10_000);
                    c.setReadTimeout(30_000);
                    if (cookie != null) c.setRequestProperty("Cookie", cookie);
                    if (done > 0) {
                        c.setRequestProperty("Range", "bytes=" + done + "-");
                        c.setRequestProperty("If-Range", etag);
                    }
                    int status = c.getResponseCode();
                    if (status != (done > 0 ? 206 : 200)) throw new RefusedException("the other device answered " + status);
                    etag = c.getHeaderField("ETag");
                    long total = done + c.getContentLengthLong();
                    done = copy(c.getInputStream(), target, name, done, total);
                    if (done == total) break;
                    throw new IOException("ended early");
                } catch (RefusedException e) {
                    throw e;
                } catch (IOException e) {
                    done = target.written;
                    if (attempt == DOWNLOAD_ATTEMPTS || (done > 0 && etag == null)) throw e;
                    showProgress("Connection lost. Trying again: " + name);
                    Thread.sleep(2000L * attempt);
                } finally {
                    if (c != null) c.disconnect();
                }
            }
            target.commit();
            showProgress(null);
            toast("Saved " + name + " in Downloads/LocalDrop");
        } catch (IOException | InterruptedException | RuntimeException e) {
            showProgress(null);
            toast("Could not save " + name + (e instanceof RefusedException ? ": " + e.getMessage() : ""));
        }
    }

    private static final class RefusedException extends IOException {
        RefusedException(String message) {
            super(message);
        }
    }

    private long copy(InputStream in, PhoneFiles.Download target, String name, long done, long total) throws IOException {
        byte[] buf = new byte[256 * 1024];
        long lastShown = 0;
        int n;
        while ((n = in.read(buf)) != -1) {
            target.write(buf, n);
            done += n;
            long now = System.currentTimeMillis();
            if (now - lastShown > 300) {
                lastShown = now;
                showProgress("Saving " + name + "  " + (total > 0 ? done * 100 / total : 0) + "%");
            }
        }
        return done;
    }

    private void showProgress(final String text) {
        runOnUiThread(() -> {
            binding.tvDownload.setVisibility(text == null ? View.GONE : View.VISIBLE);
            binding.tvDownload.setText(text);
        });
    }

    private void toast(final String text) {
        runOnUiThread(() -> Toast.makeText(getApplicationContext(), text, Toast.LENGTH_LONG).show());
    }

    @Override
    protected void onDestroy() {
        connectivity.unregisterNetworkCallback(wifiCallback);
        connectivity.bindProcessToNetwork(null);
        downloads.shutdownNow();
        binding.web.removeCallbacks(connectTimeout);
        binding.web.destroy();
        super.onDestroy();
    }
}
