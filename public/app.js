/**
 * LocalDrop - Client Application
 * Fast, offline-first, bidirectional file transfer between PC & Android
 * Protected by 6-Digit Session PIN
 */

// Application State
const state = {
  serverInfo: null,
  files: [],
  clipboard: [],
  selectedNetworkIp: null,
  pin: sessionStorage.getItem('localdrop_pin') || null,
  token: sessionStorage.getItem('localdrop_token') || null,
  ws: null,
  wsReconnectTimer: null,
  audioContext: null
};

// DOM Elements
const el = {
  // Theme
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  themeIconSun: document.getElementById('themeIconSun'),
  themeIconMoon: document.getElementById('themeIconMoon'),

  // Navbar / Info
  deviceStatus: document.getElementById('deviceStatus'),
  connectedCount: document.getElementById('connectedCount'),
  pinBadge: document.getElementById('pinBadge'),
  currentPinDisplay: document.getElementById('currentPinDisplay'),
  regenPinBtn: document.getElementById('regenPinBtn'),

  // Connect / QR
  connectCard: document.getElementById('connectCard'),
  serverUrlInput: document.getElementById('serverUrlInput'),
  copyUrlBtn: document.getElementById('copyUrlBtn'),
  networkSelectWrap: document.getElementById('networkSelectWrap'),
  networkSelect: document.getElementById('networkSelect'),
  qrImage: document.getElementById('qrImage'),
  qrPlaceholder: document.getElementById('qrPlaceholder'),
  openFolderBtn: document.getElementById('openFolderBtn'),
  toggleQrCollapse: document.getElementById('toggleQrCollapse'),

  // Tabs
  tabBtns: document.querySelectorAll('.tab-btn'),
  tabContents: document.querySelectorAll('.tab-content'),
  fileCountBadge: document.getElementById('fileCountBadge'),

  // Dropzone & Upload
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  browseFilesBtn: document.getElementById('browseFilesBtn'),
  cameraInput: document.getElementById('cameraInput'),
  uploadProgressCard: document.getElementById('uploadProgressCard'),
  progressFilename: document.getElementById('progressFilename'),
  progressPercent: document.getElementById('progressPercent'),
  progressBarFill: document.getElementById('progressBarFill'),
  progressStats: document.getElementById('progressStats'),
  progressSpeed: document.getElementById('progressSpeed'),

  // Files List
  filesGrid: document.getElementById('filesGrid'),
  fileListEmpty: document.getElementById('fileListEmpty'),
  fileSearchInput: document.getElementById('fileSearchInput'),
  refreshFilesBtn: document.getElementById('refreshFilesBtn'),
  downloadAllBtn: document.getElementById('downloadAllBtn'),
  downloadAllCount: document.getElementById('downloadAllCount'),

  // Clipboard
  clipboardInput: document.getElementById('clipboardInput'),
  sendClipboardBtn: document.getElementById('sendClipboardBtn'),
  pasteClipboardBtn: document.getElementById('pasteClipboardBtn'),
  clearAllClipboardBtn: document.getElementById('clearAllClipboardBtn'),
  clipboardList: document.getElementById('clipboardList'),
  clipboardEmpty: document.getElementById('clipboardEmpty'),

  // Preview Modal
  previewModal: document.getElementById('previewModal'),
  modalBackdrop: document.getElementById('modalBackdrop'),
  closeModalBtn: document.getElementById('closeModalBtn'),
  previewModalTitle: document.getElementById('previewModalTitle'),
  previewModalBody: document.getElementById('previewModalBody'),
  previewDownloadBtn: document.getElementById('previewDownloadBtn'),

  // PIN Lock Screen Modal
  pinLockModal: document.getElementById('pinLockModal'),
  pinInput: document.getElementById('pinInput'),
  unlockBtn: document.getElementById('unlockBtn'),
  pinErrorMsg: document.getElementById('pinErrorMsg'),

  // Toasts
  toastContainer: document.getElementById('toastContainer')
};

// -------------------------------------------------------------
// Audio Feedback (Synthesized chime, 0% internet/file needed)
// -------------------------------------------------------------
function playChime(type = 'success') {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!state.audioContext) {
      state.audioContext = new AudioCtx();
    }
    if (state.audioContext.state === 'suspended') {
      state.audioContext.resume();
    }

    const ctx = state.audioContext;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    const now = ctx.currentTime;

    if (type === 'success') {
      osc.frequency.setValueAtTime(587.33, now); // D5
      osc.frequency.setValueAtTime(880.00, now + 0.1); // A5
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.5);
    } else {
      osc.frequency.setValueAtTime(440, now);
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.25);
    }
  } catch (e) {
    // Audio autoplay restrictions
  }
}

// -------------------------------------------------------------
// Toast Notifications
// -------------------------------------------------------------
function showToast(message, type = 'info', duration = 3500) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  
  let iconSvg = '';
  if (type === 'success') {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#10b981" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
  } else if (type === 'error') {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#ef4444" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
  } else {
    iconSvg = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#3b82f6" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
  }

  toast.innerHTML = `${iconSvg}<span>${escapeHtml(message)}</span>`;
  el.toastContainer.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add('show'));

  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

// -------------------------------------------------------------
// Utilities
// -------------------------------------------------------------
function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[m]);
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatDate(timestamp) {
  const date = new Date(timestamp);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + 
    ' · ' + date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// Helper: Authenticated fetch wrapper
async function authFetch(url, options = {}) {
  options.headers = options.headers || {};
  if (state.token) {
    options.headers['x-auth-token'] = state.token;
  }
  if (state.pin) {
    options.headers['x-session-pin'] = state.pin;
  }
  const res = await fetch(url, options);
  if (res.status === 401) {
    showPinLock();
    throw new Error('Unauthorized: 6-Digit PIN required');
  }
  return res;
}

// Helper: Build authenticated download/preview URL
function getAuthedUrl(baseUrl) {
  const separator = baseUrl.includes('?') ? '&' : '?';
  const params = [];
  if (state.pin) params.push(`pin=${encodeURIComponent(state.pin)}`);
  if (state.token) params.push(`token=${encodeURIComponent(state.token)}`);
  return params.length > 0 ? `${baseUrl}${separator}${params.join('&')}` : baseUrl;
}

// -------------------------------------------------------------
// Security: PIN Lock Screen & Authentication
// -------------------------------------------------------------
function showPinLock() {
  el.pinLockModal.classList.remove('hidden');
  el.pinInput.value = '';
  el.pinErrorMsg.classList.add('hidden');
  setTimeout(() => el.pinInput.focus(), 100);
}

function hidePinLock() {
  el.pinLockModal.classList.add('hidden');
  el.pinErrorMsg.classList.add('hidden');
}

async function verifyPin(pinToVerify) {
  const cleanPin = (pinToVerify || '').toString().trim();
  if (cleanPin.length !== 6 || !/^\d{6}$/.test(cleanPin)) {
    el.pinErrorMsg.textContent = 'Please enter a valid 6-digit PIN';
    el.pinErrorMsg.classList.remove('hidden');
    return false;
  }

  try {
    const res = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: cleanPin })
    });
    const data = await res.json();
    if (data.success) {
      state.pin = data.pin;
      state.token = data.token;
      sessionStorage.setItem('localdrop_pin', data.pin);
      sessionStorage.setItem('localdrop_token', data.token);
      el.currentPinDisplay.textContent = data.pin;
      hidePinLock();
      playChime('success');
      showToast('Device paired successfully!', 'success');
      
      // Load app data
      fetchServerInfo();
      fetchFiles();
      fetchClipboard();
      initWebSocket();
      return true;
    } else {
      el.pinErrorMsg.textContent = data.error || 'Incorrect PIN. Check the code on your PC.';
      el.pinErrorMsg.classList.remove('hidden');
      return false;
    }
  } catch (err) {
    el.pinErrorMsg.textContent = 'Connection error. Make sure both devices are on the same Wi-Fi.';
    el.pinErrorMsg.classList.remove('hidden');
    return false;
  }
}

async function regeneratePin() {
  if (!confirm('Generate a new 6-digit PIN? Connected devices will need to reconnect with the new PIN.')) return;
  try {
    const res = await authFetch('/api/auth/regenerate-pin', { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      state.pin = data.pin;
      state.token = data.token;
      sessionStorage.setItem('localdrop_pin', data.pin);
      sessionStorage.setItem('localdrop_token', data.token);
      el.currentPinDisplay.textContent = data.pin;
      showToast(`New PIN generated: ${data.pin}`, 'info');
      fetchServerInfo();
    }
  } catch (e) {
    showToast('Failed to regenerate PIN', 'error');
  }
}

// -------------------------------------------------------------
// Theme Management (Dark / Light)
// -------------------------------------------------------------
function initTheme() {
  const savedTheme = localStorage.getItem('localdrop_theme');
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isLight = savedTheme === 'light' || (!savedTheme && !prefersDark);

  if (isLight) {
    document.body.classList.remove('dark-theme');
    document.body.classList.add('light-theme');
    el.themeIconSun.classList.add('hidden');
    el.themeIconMoon.classList.remove('hidden');
  } else {
    document.body.classList.remove('light-theme');
    document.body.classList.add('dark-theme');
    el.themeIconSun.classList.remove('hidden');
    el.themeIconMoon.classList.add('hidden');
  }

  el.themeToggleBtn.addEventListener('click', () => {
    const isCurrentlyLight = document.body.classList.contains('light-theme');
    if (isCurrentlyLight) {
      document.body.classList.remove('light-theme');
      document.body.classList.add('dark-theme');
      el.themeIconSun.classList.remove('hidden');
      el.themeIconMoon.classList.add('hidden');
      localStorage.setItem('localdrop_theme', 'dark');
    } else {
      document.body.classList.remove('dark-theme');
      document.body.classList.add('light-theme');
      el.themeIconSun.classList.add('hidden');
      el.themeIconMoon.classList.remove('hidden');
      localStorage.setItem('localdrop_theme', 'light');
    }
  });
}

// -------------------------------------------------------------
// WebSocket Realtime Channel
// -------------------------------------------------------------
function initWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const queryParams = [];
  if (state.pin) queryParams.push(`pin=${encodeURIComponent(state.pin)}`);
  if (state.token) queryParams.push(`token=${encodeURIComponent(state.token)}`);
  const wsUrl = `${protocol}//${window.location.host}?${queryParams.join('&')}`;

  try {
    if (state.ws) {
      state.ws.close();
    }
    state.ws = new WebSocket(wsUrl);

    state.ws.onopen = () => {
      clearTimeout(state.wsReconnectTimer);
      if (state.pin || state.token) {
        state.ws.send(JSON.stringify({
          event: 'auth',
          data: { pin: state.pin, token: state.token }
        }));
      }
    };

    state.ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        handleWsEvent(message.event, message.data);
      } catch (e) {
        console.error('Failed to parse WS message', e);
      }
    };

    state.ws.onclose = () => {
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = setTimeout(initWebSocket, 3000);
    };

    state.ws.onerror = () => {
      state.ws.close();
    };
  } catch (err) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = setTimeout(initWebSocket, 3000);
  }
}

function handleWsEvent(event, data) {
  if (event === 'client_count') {
    const count = data.count || 1;
    el.connectedCount.textContent = count === 1 ? '1 Device' : `${count} Devices Connected`;
  } else if (event === 'files_received') {
    fetchFiles();
    playChime('success');
    showToast(`Received ${data.files.length} new file(s)!`, 'success');
  } else if (event === 'file_deleted') {
    fetchFiles();
  } else if (event === 'clipboard_update') {
    fetchClipboard();
    playChime('info');
    showToast('New clipboard text shared!', 'info');
  } else if (event === 'clipboard_item_deleted') {
    state.clipboard = state.clipboard.filter((c) => c.id !== data.id);
    renderClipboard();
  } else if (event === 'clipboard_cleared') {
    state.clipboard = [];
    renderClipboard();
  } else if (event === 'pin_changed') {
    showToast('Session PIN was changed by host. Reconnecting...', 'error');
    state.pin = null;
    state.token = null;
    sessionStorage.removeItem('localdrop_pin');
    sessionStorage.removeItem('localdrop_token');
    showPinLock();
  }
}

// -------------------------------------------------------------
// Fetch Server Information & QR Code
// -------------------------------------------------------------
async function fetchServerInfo() {
  try {
    const res = await authFetch('/api/info');
    const data = await res.json();
    state.serverInfo = data;

    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    
    // Set PIN display
    if (data.pin) {
      state.pin = data.pin;
      el.currentPinDisplay.textContent = data.pin;
    }

    // Set URL
    const displayUrl = isLocalhost ? (data.pairUrl || data.url) : window.location.origin;
    el.serverUrlInput.value = displayUrl;

    // Set QR Code
    if (data.qrCodeDataUrl) {
      el.qrImage.src = data.qrCodeDataUrl;
      el.qrPlaceholder.style.display = 'none';
    }

    // Populate network interface switch if multiple are available
    if (data.addresses && data.addresses.length > 1 && isLocalhost) {
      el.networkSelectWrap.style.display = 'flex';
      el.networkSelect.innerHTML = '';
      data.addresses.forEach((addr) => {
        const option = document.createElement('option');
        option.value = addr.ip;
        option.textContent = `${addr.interface} (${addr.ip})`;
        if (addr.ip === data.primaryIp) option.selected = true;
        el.networkSelect.appendChild(option);
      });

      el.networkSelect.addEventListener('change', async (e) => {
        const newIp = e.target.value;
        const newUrl = `http://${newIp}:${data.port}/?pin=${state.pin || ''}`;
        el.serverUrlInput.value = newUrl;
        try {
          el.qrPlaceholder.style.display = 'flex';
          el.qrImage.src = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(newUrl)}`;
          el.qrPlaceholder.style.display = 'none';
        } catch (err) {
          el.qrPlaceholder.style.display = 'none';
        }
      });
    }

    if (!isLocalhost) {
      el.openFolderBtn.style.display = 'none';
      el.connectCard.classList.add('collapsed');
      el.toggleQrCollapse.textContent = 'Show QR Code';
      el.qrContainer.style.display = 'none';
      // Hide PIN regen button for guest phones
      el.regenPinBtn.style.display = 'none';
    }
  } catch (err) {
    console.error('Failed to load server info', err);
  }
}

// -------------------------------------------------------------
// File Transfer & Upload
// -------------------------------------------------------------
function initUploadHandlers() {
  const dropzone = el.dropzone;

  ['dragenter', 'dragover'].forEach((eventName) => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add('dragover');
    });
  });

  ['dragleave', 'drop'].forEach((eventName) => {
    dropzone.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('dragover');
    });
  });

  dropzone.addEventListener('drop', (e) => {
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      uploadFiles(files);
    }
  });

  el.browseFilesBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });

  dropzone.addEventListener('click', () => {
    el.fileInput.click();
  });

  el.fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
      uploadFiles(e.target.files);
      el.fileInput.value = '';
    }
  });

  if (el.cameraInput) {
    el.cameraInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        uploadFiles(e.target.files);
        el.cameraInput.value = '';
      }
    });
  }
}

function uploadFiles(fileList) {
  const formData = new FormData();
  let totalBytes = 0;
  for (let i = 0; i < fileList.length; i++) {
    formData.append('files', fileList[i]);
    totalBytes += fileList[i].size;
  }

  const fileCount = fileList.length;
  const firstName = fileList[0].name;
  const label = fileCount === 1 ? firstName : `${firstName} and ${fileCount - 1} other file(s)`;

  el.uploadProgressCard.classList.remove('hidden');
  el.progressFilename.textContent = `Uploading ${label}...`;
  el.progressPercent.textContent = '0%';
  el.progressBarFill.style.width = '0%';
  el.progressStats.textContent = `0 B / ${formatBytes(totalBytes)}`;
  el.progressSpeed.textContent = 'Calculating...';

  const startTime = Date.now();
  let lastLoaded = 0;
  let lastTime = startTime;

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload', true);

  // Attach PIN / Token headers
  if (state.token) xhr.setRequestHeader('x-auth-token', state.token);
  if (state.pin) xhr.setRequestHeader('x-session-pin', state.pin);

  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) {
      const percent = Math.round((e.loaded / e.total) * 100);
      el.progressBarFill.style.width = percent + '%';
      el.progressPercent.textContent = percent + '%';
      el.progressStats.textContent = `${formatBytes(e.loaded)} / ${formatBytes(e.total)}`;

      const now = Date.now();
      const timeDiff = (now - lastTime) / 1000;
      if (timeDiff >= 0.5) {
        const bytesDiff = e.loaded - lastLoaded;
        const speed = bytesDiff / timeDiff;
        el.progressSpeed.textContent = `${formatBytes(speed)}/s`;
        lastLoaded = e.loaded;
        lastTime = now;
      }
    }
  };

  xhr.onload = () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      el.progressBarFill.style.width = '100%';
      el.progressPercent.textContent = '100%';
      el.progressSpeed.textContent = 'Done!';
      
      playChime('success');
      showToast(`Successfully transferred ${fileCount} file(s)!`, 'success');

      setTimeout(() => {
        el.uploadProgressCard.classList.add('hidden');
      }, 1500);

      fetchFiles();
    } else if (xhr.status === 401) {
      showPinLock();
      el.uploadProgressCard.classList.add('hidden');
    } else {
      showToast('Upload failed: ' + xhr.statusText, 'error');
      el.uploadProgressCard.classList.add('hidden');
    }
  };

  xhr.onerror = () => {
    showToast('Network error during upload', 'error');
    el.uploadProgressCard.classList.add('hidden');
  };

  xhr.send(formData);
}

// -------------------------------------------------------------
// File List & Management
// -------------------------------------------------------------
async function fetchFiles() {
  try {
    const res = await authFetch('/api/files');
    const data = await res.json();
    state.files = data.files || [];
    renderFiles();
  } catch (err) {
    // Auth error handled in authFetch
  }
}

function renderFiles() {
  const query = el.fileSearchInput.value.toLowerCase().trim();
  const filtered = state.files.filter((f) => f.name.toLowerCase().includes(query));

  el.fileCountBadge.textContent = state.files.length;
  if (el.downloadAllCount) {
    el.downloadAllCount.textContent = filtered.length;
  }
  if (el.downloadAllBtn) {
    el.downloadAllBtn.disabled = filtered.length === 0;
  }

  if (filtered.length === 0) {
    el.fileListEmpty.style.display = 'block';
    el.filesGrid.innerHTML = '';
    return;
  }

  el.fileListEmpty.style.display = 'none';
  el.filesGrid.innerHTML = '';

  filtered.forEach((file) => {
    const card = document.createElement('div');
    card.className = 'file-card';

    let iconSvg = '';
    if (file.isImage) {
      iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
    } else if (file.isVideo) {
      iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>';
    } else if (file.isAudio) {
      iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
    } else if (file.isPdf) {
      iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="15" x2="15" y2="15"/></svg>';
    } else {
      iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>';
    }

    const canPreview = file.isImage || file.isVideo || file.isAudio;
    const authedDownloadUrl = getAuthedUrl(file.url);

    card.innerHTML = `
      <div class="file-card-top">
        <div class="file-type-icon">
          ${iconSvg}
        </div>
        <div class="file-details">
          <div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
          <div class="file-meta">${file.formattedSize} · ${formatDate(file.modifiedAt)}</div>
        </div>
      </div>
      <div class="file-actions">
        ${canPreview ? `
          <button class="btn btn-secondary btn-sm preview-btn" data-name="${escapeHtml(file.name)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
            Preview
          </button>
        ` : ''}
        <a href="${authedDownloadUrl}" class="btn btn-primary btn-sm" download="${escapeHtml(file.name)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          Save
        </a>
        <button class="btn btn-ghost btn-sm delete-btn" title="Delete file" data-name="${escapeHtml(file.name)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </div>
    `;

    const previewBtn = card.querySelector('.preview-btn');
    if (previewBtn) {
      previewBtn.addEventListener('click', () => openPreviewModal(file));
    }

    const deleteBtn = card.querySelector('.delete-btn');
    deleteBtn.addEventListener('click', () => deleteFile(file.name));

    el.filesGrid.appendChild(card);
  });
}

async function deleteFile(filename) {
  if (!confirm(`Are you sure you want to delete "${filename}"?`)) return;

  try {
    const res = await authFetch(`/api/files/${encodeURIComponent(filename)}`, { method: 'DELETE' });
    const data = await res.json();
    if (data.success) {
      showToast(`Deleted ${filename}`, 'info');
      fetchFiles();
    } else {
      showToast(data.error || 'Failed to delete file', 'error');
    }
  } catch (err) {
    showToast('Failed to delete file', 'error');
  }
}

// Download all files individually without zipping
async function downloadAllFiles() {
  const query = el.fileSearchInput.value.toLowerCase().trim();
  const filesToDownload = state.files.filter((f) => f.name.toLowerCase().includes(query));

  if (filesToDownload.length === 0) {
    showToast('No files available to download', 'info');
    return;
  }

  showToast(`Downloading ${filesToDownload.length} files without zipping...`, 'info', 3000);

  const originalHtml = el.downloadAllBtn.innerHTML;
  el.downloadAllBtn.disabled = true;

  for (let i = 0; i < filesToDownload.length; i++) {
    const file = filesToDownload[i];
    el.downloadAllBtn.innerHTML = `Downloading ${i + 1}/${filesToDownload.length}...`;

    const a = document.createElement('a');
    a.href = getAuthedUrl(file.url);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    if (i < filesToDownload.length - 1) {
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  playChime('success');
  showToast(`All ${filesToDownload.length} files downloaded!`, 'success');
  el.downloadAllBtn.disabled = false;
  el.downloadAllBtn.innerHTML = originalHtml;
}

// -------------------------------------------------------------
// Preview Modal (Images, Video, Audio)
// -------------------------------------------------------------
function openPreviewModal(file) {
  el.previewModalTitle.textContent = file.name;
  const authedUrl = getAuthedUrl(file.url);
  el.previewDownloadBtn.href = authedUrl;
  el.previewDownloadBtn.setAttribute('download', file.name);

  el.previewModalBody.innerHTML = '';
  const inlineUrl = getAuthedUrl(`${file.url}?inline=true`);

  if (file.isImage) {
    const img = document.createElement('img');
    img.src = inlineUrl;
    img.alt = file.name;
    el.previewModalBody.appendChild(img);
  } else if (file.isVideo) {
    const video = document.createElement('video');
    video.src = inlineUrl;
    video.controls = true;
    video.autoplay = true;
    el.previewModalBody.appendChild(video);
  } else if (file.isAudio) {
    const audio = document.createElement('audio');
    audio.src = inlineUrl;
    audio.controls = true;
    audio.autoplay = true;
    el.previewModalBody.appendChild(audio);
  }

  el.previewModal.classList.add('active');
}

function closePreviewModal() {
  el.previewModal.classList.remove('active');
  el.previewModalBody.innerHTML = '';
}

// -------------------------------------------------------------
// Clipboard / Text Sharing
// -------------------------------------------------------------
async function fetchClipboard() {
  try {
    const res = await authFetch('/api/clipboard');
    const data = await res.json();
    state.clipboard = data.clipboard || [];
    renderClipboard();
  } catch (err) {
    // Auth error handled in authFetch
  }
}

function renderClipboard() {
  if (state.clipboard.length === 0) {
    el.clipboardEmpty.style.display = 'block';
    el.clipboardList.innerHTML = '';
    return;
  }

  el.clipboardEmpty.style.display = 'none';
  el.clipboardList.innerHTML = '';

  state.clipboard.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'clipboard-card';

    const isUrl = /^https?:\/\//i.test(item.text);

    card.innerHTML = `
      <div class="clipboard-content">
        <div class="clipboard-text">${isUrl ? `<a href="${escapeHtml(item.text)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.text)}</a>` : escapeHtml(item.text)}</div>
        <div class="clipboard-meta">${escapeHtml(item.sender)} · ${formatDate(item.timestamp)}</div>
      </div>
      <div class="clipboard-actions-group">
        <button class="btn btn-secondary btn-sm copy-clip-btn" title="Copy to clipboard">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          Copy
        </button>
        <button class="btn btn-ghost btn-sm delete-clip-btn btn-danger-text" title="Delete note" data-id="${item.id}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </div>
    `;

    const copyBtn = card.querySelector('.copy-clip-btn');
    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(item.text).then(() => {
        showToast('Copied to clipboard!', 'success');
      }).catch(() => {
        showToast('Failed to copy', 'error');
      });
    });

    const deleteBtn = card.querySelector('.delete-clip-btn');
    deleteBtn.addEventListener('click', () => deleteClipboardItem(item.id));

    el.clipboardList.appendChild(card);
  });
}

async function sendClipboardText() {
  const text = el.clipboardInput.value.trim();
  if (!text) {
    showToast('Please type some text first', 'error');
    return;
  }

  const deviceName = /Mobi|Android/i.test(navigator.userAgent) ? 'Android Phone' : 'Windows PC';

  try {
    const res = await authFetch('/api/clipboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, sender: deviceName })
    });
    const data = await res.json();
    if (data.success) {
      el.clipboardInput.value = '';
      showToast('Text sent to all devices!', 'success');
      fetchClipboard();
    }
  } catch (err) {
    showToast('Failed to send text', 'error');
  }
}

async function deleteClipboardItem(id) {
  try {
    const res = await authFetch(`/api/clipboard/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json();
    if (data.success) {
      state.clipboard = state.clipboard.filter((c) => c.id !== id);
      renderClipboard();
      showToast('Deleted note', 'info');
    } else {
      showToast(data.error || 'Failed to delete note', 'error');
    }
  } catch (err) {
    showToast('Network error while deleting note', 'error');
  }
}

async function clearAllClipboard() {
  if (state.clipboard.length === 0) return;
  if (!confirm('Are you sure you want to delete all shared notes?')) return;

  try {
    const res = await authFetch('/api/clipboard', { method: 'DELETE' });
    const data = await res.json();
    if (data.success) {
      state.clipboard = [];
      renderClipboard();
      showToast('All notes cleared', 'info');
    } else {
      showToast(data.error || 'Failed to clear notes', 'error');
    }
  } catch (err) {
    showToast('Network error while clearing notes', 'error');
  }
}

// -------------------------------------------------------------
// Event Listeners & Initialization
// -------------------------------------------------------------
function initEventListeners() {
  // Tabs switching
  el.tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTabId = btn.getAttribute('data-tab');
      el.tabBtns.forEach((b) => b.classList.remove('active'));
      el.tabContents.forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(targetTabId).classList.add('active');
    });
  });

  // Copy server URL
  el.copyUrlBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(el.serverUrlInput.value).then(() => {
      showToast('URL copied to clipboard!', 'success');
    }).catch(() => {
      showToast('Failed to copy URL', 'error');
    });
  });

  // Open Windows Folder
  el.openFolderBtn.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/open-folder', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        showToast('Opening folder on Windows...', 'info');
      } else {
        showToast(data.error || 'Failed to open folder', 'error');
      }
    } catch (e) {
      showToast('Could not open folder', 'error');
    }
  });

  // Toggle QR Code Card
  el.toggleQrCollapse.addEventListener('click', () => {
    const isHidden = el.qrContainer.style.display === 'none';
    if (isHidden) {
      el.qrContainer.style.display = 'flex';
      el.toggleQrCollapse.textContent = 'Hide QR Code';
    } else {
      el.qrContainer.style.display = 'none';
      el.toggleQrCollapse.textContent = 'Show QR Code';
    }
  });

  // Filter & Download files
  el.fileSearchInput.addEventListener('input', renderFiles);
  el.refreshFilesBtn.addEventListener('click', fetchFiles);
  if (el.downloadAllBtn) {
    el.downloadAllBtn.addEventListener('click', downloadAllFiles);
  }

  // Clipboard actions
  el.sendClipboardBtn.addEventListener('click', sendClipboardText);
  if (el.clearAllClipboardBtn) {
    el.clearAllClipboardBtn.addEventListener('click', clearAllClipboard);
  }
  el.pasteClipboardBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      el.clipboardInput.value = text;
      showToast('Pasted from device clipboard', 'info');
    } catch (e) {
      showToast('Clipboard access denied by browser', 'error');
    }
  });

  // PIN Unlock Modal actions
  el.unlockBtn.addEventListener('click', () => {
    verifyPin(el.pinInput.value);
  });
  el.pinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      verifyPin(el.pinInput.value);
    }
  });
  el.pinInput.addEventListener('input', () => {
    el.pinErrorMsg.classList.add('hidden');
    // Auto submit once 6 digits are typed
    if (el.pinInput.value.length === 6) {
      verifyPin(el.pinInput.value);
    }
  });

  // Regenerate PIN button
  if (el.regenPinBtn) {
    el.regenPinBtn.addEventListener('click', regeneratePin);
  }

  // Modal close
  el.closeModalBtn.addEventListener('click', closePreviewModal);
  el.modalBackdrop.addEventListener('click', closePreviewModal);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.previewModal.classList.contains('active')) {
      closePreviewModal();
    }
  });
}

// Startup Flow
document.addEventListener('DOMContentLoaded', async () => {
  initTheme();
  initEventListeners();
  initUploadHandlers();

  // Check if PIN was passed in the URL (e.g. from scanning QR code)
  const urlParams = new URLSearchParams(window.location.search);
  const urlPin = urlParams.get('pin');

  if (urlPin && urlPin.length === 6) {
    // Auto pair with PIN from QR code
    await verifyPin(urlPin);
  } else if (state.pin) {
    // Try cached session PIN
    const success = await verifyPin(state.pin);
    if (!success) {
      showPinLock();
    }
  } else {
    // Check if localhost (PC host)
    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (isLocalhost) {
      // Localhost is auto-authorized
      fetchServerInfo();
      fetchFiles();
      fetchClipboard();
      initWebSocket();
    } else {
      // Remote phone without PIN in URL: show PIN Lock screen
      showPinLock();
    }
  }
});
