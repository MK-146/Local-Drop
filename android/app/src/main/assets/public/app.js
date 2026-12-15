/**
 * LocalDrop - Client Application
 * Fast, offline-first & public-ready multi-room file transfer (PC <-> Phone & Phone <-> Phone)
 * Authenticated via HttpOnly session cookies
 */

// Application State
const state = {
  bootstrap: null,
  serverInfo: null,
  roomId: null,
  pin: null,
  files: [],
  clipboard: [],
  devices: [],
  deviceName: localStorage.getItem('localdrop_device_name') || '',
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
  modeBadgeText: document.getElementById('modeBadgeText'),
  roomBadge: document.getElementById('roomBadge'),
  currentRoomDisplay: document.getElementById('currentRoomDisplay'),
  switchRoomBtn: document.getElementById('switchRoomBtn'),
  deviceStatus: document.getElementById('deviceStatus'),
  connectedCount: document.getElementById('connectedCount'),
  pinBadge: document.getElementById('pinBadge'),
  currentPinDisplay: document.getElementById('currentPinDisplay'),
  regenPinBtn: document.getElementById('regenPinBtn'),

  // Connect / QR
  connectCard: document.getElementById('connectCard'),
  connectTitle: document.getElementById('connectTitle'),
  connectSubtitle: document.getElementById('connectSubtitle'),
  serverUrlInput: document.getElementById('serverUrlInput'),
  copyUrlBtn: document.getElementById('copyUrlBtn'),
  networkSelectWrap: document.getElementById('networkSelectWrap'),
  networkSelect: document.getElementById('networkSelect'),
  roomDevicesList: document.getElementById('roomDevicesList'),
  editDeviceNameBtn: document.getElementById('editDeviceNameBtn'),
  qrContainer: document.getElementById('qrContainer'),
  qrImage: document.getElementById('qrImage'),
  qrPlaceholder: document.getElementById('qrPlaceholder'),
  openFolderBtn: document.getElementById('openFolderBtn'),
  createRoomInlineBtn: document.getElementById('createRoomInlineBtn'),
  toggleQrCollapse: document.getElementById('toggleQrCollapse'),

  // Tabs
  tabBtns: document.querySelectorAll('.tab-btn'),
  tabContents: document.querySelectorAll('.tab-content'),
  fileCountBadge: document.getElementById('fileCountBadge'),

  // Dropzone & Upload
  dropzone: document.getElementById('dropzone'),
  dropzoneLimitSub: document.getElementById('dropzoneLimitSub'),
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

  // PIN Lock & Room Lobby Modal
  pinLockModal: document.getElementById('pinLockModal'),
  closeLobbyBtn: document.getElementById('closeLobbyBtn'),
  lobbyTitle: document.getElementById('lobbyTitle'),
  lobbySubtitle: document.getElementById('lobbySubtitle'),
  roomCodeFieldWrap: document.getElementById('roomCodeFieldWrap'),
  roomCodeInput: document.getElementById('roomCodeInput'),
  pinInput: document.getElementById('pinInput'),
  unlockBtn: document.getElementById('unlockBtn'),
  createRoomLobbyBtn: document.getElementById('createRoomLobbyBtn'),
  pinErrorMsg: document.getElementById('pinErrorMsg'),

  // Toasts
  toastContainer: document.getElementById('toastContainer')
};

// -------------------------------------------------------------
// Device Identity Helpers (PC vs Phone-to-Phone)
// -------------------------------------------------------------
function getDeviceInfo() {
  const ua = navigator.userAgent || '';
  let type = 'desktop';
  let defaultName = 'Windows PC';
  if (/Android/i.test(ua)) {
    type = 'phone';
    defaultName = 'Android Phone';
  } else if (/iPhone|iPad|iPod/i.test(ua)) {
    type = 'phone';
    defaultName = 'iPhone';
  } else if (/Macintosh|Mac OS/i.test(ua)) {
    type = 'desktop';
    defaultName = 'Mac';
  } else if (/Linux/i.test(ua)) {
    type = 'desktop';
    defaultName = 'Linux PC';
  }

  return {
    name: state.deviceName || defaultName,
    type
  };
}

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
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.setValueAtTime(880.00, now + 0.1);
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

// Authenticated fetch wrapper (cookies sent automatically by browser)
async function authFetch(url, options = {}) {
  options.headers = options.headers || {};
  if (state.roomId) {
    options.headers['x-room-id'] = state.roomId;
  }
  const res = await fetch(url, options);
  if (res.status === 401) {
    showPinLock({ allowClose: false });
    throw new Error('Unauthorized: Room & 6-Digit PIN required');
  }
  return res;
}

// -------------------------------------------------------------
// Room Lobby & PIN Authentication
// -------------------------------------------------------------
function showPinLock({ allowClose = false, prefillRoom = '' } = {}) {
  el.pinLockModal.classList.remove('hidden');
  el.pinErrorMsg.classList.add('hidden');
  el.pinInput.value = '';

  const defaultRoom = state.bootstrap?.defaultRoomId || '';
  el.roomCodeInput.value = prefillRoom || state.roomId || defaultRoom || '';

  if (allowClose && state.roomId) {
    el.closeLobbyBtn.classList.remove('hidden');
  } else {
    el.closeLobbyBtn.classList.add('hidden');
  }

  setTimeout(() => {
    if (el.roomCodeInput.value) {
      el.pinInput.focus();
    } else {
      el.roomCodeInput.focus();
    }
  }, 100);
}

function hidePinLock() {
  el.pinLockModal.classList.add('hidden');
  el.pinErrorMsg.classList.add('hidden');
}

async function verifyRoomAndPin(roomId, pinToVerify) {
  const cleanRoom = (roomId || state.bootstrap?.defaultRoomId || '').toString().trim().toLowerCase();
  const cleanPin = (pinToVerify || '').toString().trim();

  if (!cleanRoom) {
    el.pinErrorMsg.textContent = 'Please enter a Room Code (e.g. main or create a new room).';
    el.pinErrorMsg.classList.remove('hidden');
    return false;
  }

  if (cleanPin.length !== 6 || !/^\d{6}$/.test(cleanPin)) {
    el.pinErrorMsg.textContent = 'Please enter a valid 6-digit PIN';
    el.pinErrorMsg.classList.remove('hidden');
    return false;
  }

  try {
    const res = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: cleanRoom, pin: cleanPin })
    });
    const data = await res.json();
    if (data.success) {
      state.roomId = data.roomId;
      state.pin = data.pin;
      updateUrlWithoutPin(data.roomId);
      hidePinLock();
      playChime('success');
      showToast(`Joined room ${data.roomId.toUpperCase()}!`, 'success');

      await loadActiveRoom();
      return true;
    } else {
      el.pinErrorMsg.textContent = data.error || 'Incorrect Room Code or PIN.';
      el.pinErrorMsg.classList.remove('hidden');
      return false;
    }
  } catch (err) {
    el.pinErrorMsg.textContent = 'Connection error. Check your network connection.';
    el.pinErrorMsg.classList.remove('hidden');
    return false;
  }
}

async function createNewRoom() {
  try {
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      showToast(data.error || 'Failed to create room', 'error');
      return;
    }

    state.roomId = data.room.id;
    state.pin = data.room.pin;
    updateUrlWithoutPin(data.room.id);
    hidePinLock();
    playChime('success');
    showToast(`Private Room ${data.room.id.toUpperCase()} created! Share QR or PIN.`, 'success', 4500);

    await loadActiveRoom();
  } catch (err) {
    showToast('Failed to create room', 'error');
  }
}

async function regeneratePin() {
  if (!confirm('Generate a new 6-digit PIN? Other devices in this room will need the new PIN.')) return;
  try {
    const res = await authFetch('/api/auth/regenerate-pin', { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      state.pin = data.pin;
      el.currentPinDisplay.textContent = data.pin;
      showToast(`New PIN generated: ${data.pin}`, 'info');
      await fetchServerInfo();
    }
  } catch (e) {
    showToast('Failed to regenerate PIN', 'error');
  }
}

function updateUrlWithoutPin(roomId) {
  try {
    const target = roomId && roomId !== 'main' ? `/?room=${encodeURIComponent(roomId)}` : '/';
    window.history.replaceState({}, document.title, target);
  } catch (e) {
    // ignore
  }
}

async function loadActiveRoom() {
  await fetchServerInfo();
  await Promise.all([fetchFiles(), fetchClipboard()]);
  initWebSocket();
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
// WebSocket Realtime Channel (Room-scoped)
// -------------------------------------------------------------
function initWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const roomQuery = state.roomId ? `?room=${encodeURIComponent(state.roomId)}` : '';
  const wsUrl = `${protocol}//${window.location.host}${roomQuery}`;

  try {
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
    }
    state.ws = new WebSocket(wsUrl);

    state.ws.onopen = () => {
      clearTimeout(state.wsReconnectTimer);
      const dev = getDeviceInfo();
      if (state.roomId) {
        state.ws.send(JSON.stringify({
          event: 'auth',
          data: {
            roomId: state.roomId,
            deviceName: dev.name,
            deviceType: dev.type
          }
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
      if (state.roomId) {
        state.wsReconnectTimer = setTimeout(initWebSocket, 3000);
      }
    };

    state.ws.onerror = () => {
      state.ws.close();
    };
  } catch (err) {
    clearTimeout(state.wsReconnectTimer);
    if (state.roomId) {
      state.wsReconnectTimer = setTimeout(initWebSocket, 3000);
    }
  }
}

function handleWsEvent(event, data) {
  if (event === 'room_devices') {
    state.devices = data.devices || [];
    renderRoomDevices();
  } else if (event === 'client_count') {
    const count = data.count || 1;
    el.connectedCount.textContent = count === 1 ? '1 Device' : `${count} Devices`;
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
    showToast('Room PIN was changed. Please enter the new PIN.', 'error');
    state.pin = null;
    showPinLock({ allowClose: false, prefillRoom: state.roomId });
  }
}

function renderRoomDevices() {
  const count = state.devices.length || 1;
  el.connectedCount.textContent = count === 1 ? '1 Device' : `${count} Devices`;

  if (!el.roomDevicesList) return;
  if (state.devices.length === 0) {
    el.roomDevicesList.innerHTML = '<span class="device-chip">Waiting for devices...</span>';
    return;
  }

  el.roomDevicesList.innerHTML = '';
  state.devices.forEach((dev) => {
    const icon = dev.type === 'phone' ? '📱' : dev.type === 'desktop' ? '💻' : '🌐';
    const chip = document.createElement('span');
    chip.className = 'device-chip';
    chip.textContent = `${icon} ${dev.name}`;
    el.roomDevicesList.appendChild(chip);
  });
}

// -------------------------------------------------------------
// Fetch Server Information & QR Code
// -------------------------------------------------------------
async function fetchServerInfo() {
  try {
    const res = await authFetch('/api/info');
    const data = await res.json();
    state.serverInfo = data;

    if (data.room) {
      state.roomId = data.room.id;
      state.pin = data.room.pin;
      el.currentRoomDisplay.textContent = data.room.id.toUpperCase();
      el.currentPinDisplay.textContent = data.room.pin;
    }

    if (data.publicMode) {
      el.modeBadgeText.textContent = 'Public Multi-Room';
      el.connectTitle.textContent = 'Share Room for PC or Phone-to-Phone';
      const ttl = data.limits?.fileTtlMinutes;
      const maxSize = data.limits?.maxFileSizeBytes ? formatBytes(data.limits.maxFileSizeBytes) : '';
      el.connectSubtitle.textContent = ttl
        ? `Scan QR or share Room Code & PIN. Files auto-delete after ${ttl} mins.`
        : 'Scan QR or share Room Code & PIN with your other device.';
      if (maxSize) {
        el.dropzoneLimitSub.textContent = `Max ${maxSize} per file · Private room`;
      }
    } else {
      el.modeBadgeText.textContent = 'Offline LAN';
      el.connectTitle.textContent = 'Pair PC or Another Phone';
      el.connectSubtitle.textContent = 'Both devices must be on the same Wi-Fi or Mobile Hotspot (no internet needed).';
    }

    el.serverUrlInput.value = data.pairUrl || data.url;

    if (data.qrCodeDataUrl) {
      el.qrImage.src = data.qrCodeDataUrl;
      el.qrPlaceholder.style.display = 'none';
    }

    // Network interface selector (only for local PC host with multiple interfaces)
    if (data.addresses && data.addresses.length > 1 && data.isLocalHostClient) {
      el.networkSelectWrap.style.display = 'flex';
      el.networkSelect.innerHTML = '';
      data.addresses.forEach((addr) => {
        const option = document.createElement('option');
        option.value = addr.ip;
        option.textContent = `${addr.interface} (${addr.ip})`;
        if (addr.ip === data.primaryIp) option.selected = true;
        el.networkSelect.appendChild(option);
      });

      el.networkSelect.onchange = async (e) => {
        const newIp = e.target.value;
        try {
          el.qrPlaceholder.style.display = 'flex';
          const qrRes = await authFetch(`/api/qr?ip=${encodeURIComponent(newIp)}`);
          const qrData = await qrRes.json();
          if (qrData.qrCodeDataUrl) {
            el.qrImage.src = qrData.qrCodeDataUrl;
            el.serverUrlInput.value = qrData.pairUrl;
          }
        } catch (err) {
          // ignore
        } finally {
          el.qrPlaceholder.style.display = 'none';
        }
      };
    } else {
      el.networkSelectWrap.style.display = 'none';
    }

    // Open Windows folder button only available when viewing on the local PC host
    if (!data.isLocalHostClient || data.publicMode) {
      el.openFolderBtn.style.display = 'none';
    } else {
      el.openFolderBtn.style.display = 'inline-flex';
    }
    renderFiles();

    if (data.devices) {
      state.devices = data.devices;
      renderRoomDevices();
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
  if (state.roomId) {
    xhr.setRequestHeader('x-room-id', state.roomId);
  }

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
      showPinLock({ allowClose: false });
      el.uploadProgressCard.classList.add('hidden');
    } else {
      let msg = xhr.statusText;
      try {
        const parsed = JSON.parse(xhr.responseText);
        if (parsed.error) msg = parsed.error;
      } catch (e) {}
      showToast('Upload failed: ' + msg, 'error', 5000);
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
    // Handled in authFetch
  }
}

// The host PC already has every file on disk, so it gets "Show in folder" instead of download buttons
function isHostDevice() {
  const info = state.serverInfo;
  return Boolean(info && info.isLocalHostClient && !info.publicMode);
}

async function openHostFolder() {
  try {
    const res = await authFetch('/api/open-folder', { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      showToast('Opening folder...', 'info');
    } else {
      showToast(data.error || 'Failed to open folder', 'error');
    }
  } catch (e) {
    showToast('Could not open folder', 'error');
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
    el.downloadAllBtn.style.display = isHostDevice() ? 'none' : '';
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
        ${isHostDevice() ? `
          <button class="btn btn-primary btn-sm show-folder-btn" title="Already saved on this PC">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
            Show in folder
          </button>
        ` : `
          <a href="${file.url}" class="btn btn-primary btn-sm" download="${escapeHtml(file.name)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            Save
          </a>
        `}
        <button class="btn btn-ghost btn-sm delete-btn" title="Delete file" data-name="${escapeHtml(file.name)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </div>
    `;

    const previewBtn = card.querySelector('.preview-btn');
    if (previewBtn) {
      previewBtn.addEventListener('click', () => openPreviewModal(file));
    }

    const showFolderBtn = card.querySelector('.show-folder-btn');
    if (showFolderBtn) {
      showFolderBtn.addEventListener('click', openHostFolder);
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
    a.href = file.url;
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
  el.previewDownloadBtn.href = file.url;
  el.previewDownloadBtn.setAttribute('download', file.name);
  el.previewDownloadBtn.style.display = isHostDevice() ? 'none' : '';

  el.previewModalBody.innerHTML = '';
  const separator = file.url.includes('?') ? '&' : '?';
  const inlineUrl = `${file.url}${separator}inline=true`;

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
    // Handled in authFetch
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

  const dev = getDeviceInfo();

  try {
    const res = await authFetch('/api/clipboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, sender: dev.name })
    });
    const data = await res.json();
    if (data.success) {
      el.clipboardInput.value = '';
      showToast('Text sent to room!', 'success');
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
  if (!confirm('Are you sure you want to delete all shared notes in this room?')) return;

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
  el.tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTabId = btn.getAttribute('data-tab');
      el.tabBtns.forEach((b) => b.classList.remove('active'));
      el.tabContents.forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(targetTabId).classList.add('active');
    });
  });

  el.copyUrlBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(el.serverUrlInput.value).then(() => {
      showToast('Pair link copied! Open or scan on your other device.', 'success');
    }).catch(() => {
      showToast('Failed to copy link', 'error');
    });
  });

  el.openFolderBtn.addEventListener('click', openHostFolder);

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

  el.fileSearchInput.addEventListener('input', renderFiles);
  el.refreshFilesBtn.addEventListener('click', fetchFiles);
  if (el.downloadAllBtn) {
    el.downloadAllBtn.addEventListener('click', downloadAllFiles);
  }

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

  // Room Lobby & Switching
  if (el.switchRoomBtn) {
    el.switchRoomBtn.addEventListener('click', () => {
      showPinLock({ allowClose: Boolean(state.roomId) });
    });
  }
  if (el.createRoomInlineBtn) {
    el.createRoomInlineBtn.addEventListener('click', createNewRoom);
  }
  if (el.createRoomLobbyBtn) {
    el.createRoomLobbyBtn.addEventListener('click', createNewRoom);
  }
  if (el.closeLobbyBtn) {
    el.closeLobbyBtn.addEventListener('click', hidePinLock);
  }

  // Rename device (great for Phone-to-Phone clarity)
  if (el.editDeviceNameBtn) {
    el.editDeviceNameBtn.addEventListener('click', () => {
      const current = getDeviceInfo();
      const nextName = prompt('Enter a name for this device (visible to others in your room):', current.name);
      if (nextName && nextName.trim()) {
        state.deviceName = nextName.trim().slice(0, 40);
        localStorage.setItem('localdrop_device_name', state.deviceName);
        if (state.ws && state.ws.readyState === 1) {
          state.ws.send(JSON.stringify({
            event: 'set_device',
            data: { deviceName: state.deviceName, deviceType: current.type }
          }));
        }
        showToast(`Renamed device to "${state.deviceName}"`, 'success');
      }
    });
  }

  // PIN Unlock Modal actions
  el.unlockBtn.addEventListener('click', () => {
    verifyRoomAndPin(el.roomCodeInput.value, el.pinInput.value);
  });
  el.pinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      verifyRoomAndPin(el.roomCodeInput.value, el.pinInput.value);
    }
  });
  el.pinInput.addEventListener('input', () => {
    el.pinErrorMsg.classList.add('hidden');
    if (el.pinInput.value.length === 6 && el.roomCodeInput.value.trim()) {
      verifyRoomAndPin(el.roomCodeInput.value, el.pinInput.value);
    }
  });

  if (el.regenPinBtn) {
    el.regenPinBtn.addEventListener('click', regeneratePin);
  }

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

  // Check URL for room (?room=xyz or /r/xyz) and hash PIN (#pin=123456 or ?pin=123456)
  const urlParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
  const pathMatch = window.location.pathname.match(/^\/r\/([a-zA-Z0-9_-]{3,24})$/);

  const urlRoom = urlParams.get('room') || (pathMatch ? pathMatch[1] : null);
  const urlPin = hashParams.get('pin') || urlParams.get('pin');

  try {
    const bootRes = await fetch('/api/bootstrap');
    state.bootstrap = await bootRes.json();
  } catch (e) {
    state.bootstrap = { publicMode: false, defaultRoomId: 'main', isAuthorized: false };
  }

  const targetRoom = urlRoom || state.bootstrap.currentRoomId || state.bootstrap.defaultRoomId || '';

  if (urlPin && /^\d{6}$/.test(urlPin)) {
    await verifyRoomAndPin(targetRoom, urlPin);
  } else if (state.bootstrap.isAuthorized && (!urlRoom || urlRoom === state.bootstrap.currentRoomId)) {
    state.roomId = state.bootstrap.currentRoomId;
    await loadActiveRoom();
  } else {
    showPinLock({ allowClose: false, prefillRoom: urlRoom || state.bootstrap.defaultRoomId || '' });
  }
});
