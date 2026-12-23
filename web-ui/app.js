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
  wsLostConnection: false,
  wsLastMessageAt: 0,
  chosenIp: null,
  sentNames: new Set(),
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
  progressSpinner: document.getElementById('progressSpinner'),
  progressHint: document.getElementById('progressHint'),
  uploadErrors: document.getElementById('uploadErrors'),
  cancelUploadBtn: document.getElementById('cancelUploadBtn'),
  retryUploadBtn: document.getElementById('retryUploadBtn'),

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
  lobbyDivider: document.getElementById('lobbyDivider'),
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
  if (!(bytes >= 1)) return '0 B';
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

// Phones open this page over plain http, where browsers switch the clipboard API off
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // fall through to the older way
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true; // keeps the phone keyboard closed
  area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (e) {
    ok = false;
  }
  area.remove();
  return ok;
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

  // On a home server only a device that is already paired may open a private room
  const canCreate = Boolean(state.bootstrap?.publicMode || (allowClose && state.roomId));
  el.createRoomLobbyBtn.classList.toggle('hidden', !canCreate);
  el.lobbyDivider.classList.toggle('hidden', !canCreate);
  document.getElementById('lobbyTitle').textContent = canCreate ? 'Join or Create Room' : 'Enter the PIN';
  el.lobbySubtitle.textContent = canCreate
    ? 'Enter the Room Code & 6-digit PIN, or create a new private room to transfer between PC & Phones.'
    : 'The 6-digit PIN is shown by LocalDrop on the other device. Scanning its QR code fills it in.';

  setTimeout(() => {
    if (el.roomCodeInput.value) {
      el.pinInput.focus();
    } else {
      el.roomCodeInput.focus();
    }
  }, 100);
}

function hidePinLock() {
  el.pinInput.blur(); // closes the phone's keyboard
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
function setConnected(connected) {
  document.body.classList.toggle('disconnected', !connected);
  if (connected) {
    el.modeBadgeText.textContent = state.serverInfo?.publicMode ? 'Public Multi-Room' : 'Offline LAN';
  } else {
    el.modeBadgeText.textContent = 'Reconnecting...';
  }
}

function scheduleReconnect() {
  clearTimeout(state.wsReconnectTimer);
  if (state.roomId) state.wsReconnectTimer = setTimeout(initWebSocket, 3000);
}

function initWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const roomQuery = state.roomId ? `?room=${encodeURIComponent(state.roomId)}` : '';
  clearTimeout(state.wsReconnectTimer);

  if (state.ws) {
    state.ws.onclose = null;
    state.ws.onmessage = null;
    state.ws.close();
  }

  let ws;
  try {
    ws = new WebSocket(`${protocol}//${window.location.host}/${roomQuery}`);
  } catch (err) {
    scheduleReconnect();
    return;
  }
  state.ws = ws;

  ws.onopen = () => {
    state.wsLastMessageAt = Date.now();
    setConnected(true);
    const dev = getDeviceInfo();
    if (state.roomId) {
      ws.send(JSON.stringify({
        event: 'auth',
        data: { roomId: state.roomId, deviceName: dev.name, deviceType: dev.type }
      }));
    }
    if (state.wsLostConnection) {
      // Whatever happened while we were away was not announced to us
      state.wsLostConnection = false;
      refreshRoom();
    }
  };

  ws.onmessage = (event) => {
    state.wsLastMessageAt = Date.now();
    try {
      const message = JSON.parse(event.data);
      handleWsEvent(message.event, message.data);
    } catch (e) {
      console.error('Failed to parse WS message', e);
    }
  };

  ws.onclose = () => {
    state.wsLostConnection = true;
    setConnected(false);
    scheduleReconnect();
  };
  ws.onerror = () => ws.close();
}

function refreshRoom() {
  return Promise.all([fetchServerInfo(), fetchFiles(), fetchClipboard()]);
}

// A phone that was asleep or changed Wi-Fi often holds a socket that looks open but is dead
function checkConnection() {
  if (!state.roomId || document.visibilityState === 'hidden') return;
  const ws = state.ws;
  if (!ws || ws.readyState > 1) {
    initWebSocket();
    return;
  }
  if (ws.readyState !== 1) return;
  const askedAt = Date.now();
  ws.send(JSON.stringify({ event: 'ping' }));
  setTimeout(() => {
    if (state.ws === ws && ws.readyState === 1 && state.wsLastMessageAt < askedAt) {
      state.wsLostConnection = true;
      setConnected(false);
      initWebSocket();
    }
  }, 4000);
}

function initConnectionWatch() {
  document.addEventListener('visibilitychange', checkConnection);
  window.addEventListener('pageshow', checkConnection);
  window.addEventListener('online', checkConnection);
  setInterval(checkConnection, 20000);

  // The host's address changes when it joins another Wi-Fi or turns its hotspot on: keep the QR right
  setInterval(async () => {
    if (!state.serverInfo?.isLocalHostClient || document.visibilityState === 'hidden') return;
    try {
      const data = await (await fetch('/api/info')).json();
      if (data.addresses && JSON.stringify(data.addresses) !== JSON.stringify(state.serverInfo.addresses)) {
        await fetchServerInfo();
        showToast('Network changed. Use the new QR code.', 'info');
      }
    } catch (e) {
      // the socket reports connection problems
    }
  }, 10000);
}

// Several files arriving together make one message, and our own uploads make none
let receivedNames = [];
let receivedTimer = null;
function announceReceived(files) {
  receivedNames.push(...files.map((f) => f.name));
  clearTimeout(receivedTimer);
  receivedTimer = setTimeout(() => {
    const fromOthers = receivedNames.filter((n) => !state.sentNames.delete(n));
    receivedNames = [];
    if (fromOthers.length === 0) return;
    playChime('success');
    showToast(fromOthers.length === 1 ? `Received ${fromOthers[0]}` : `Received ${fromOthers.length} new files!`, 'success');
  }, 900);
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
    announceReceived(data.files || []);
  } else if (event === 'file_deleted') {
    fetchFiles();
  } else if (event === 'clipboard_update') {
    fetchClipboard();
    if (data.item?.text !== state.sentClipText) {
      playChime('info');
      showToast('New text shared!', 'info');
    }
  } else if (event === 'clipboard_item_deleted') {
    state.clipboard = state.clipboard.filter((c) => c.id !== data.id);
    renderClipboard();
  } else if (event === 'clipboard_cleared') {
    state.clipboard = [];
    renderClipboard();
  } else if (event === 'auth_failed') {
    if (data.rateLimited) {
      showToast(data.error, 'error', 5000);
    } else {
      showPinLock({ allowClose: false, prefillRoom: state.roomId });
    }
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
    if (state.ws && state.ws.readyState > 1) setConnected(false);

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
            state.chosenIp = newIp;
            el.qrImage.src = qrData.qrCodeDataUrl;
            el.serverUrlInput.value = qrData.pairUrl;
          }
        } catch (err) {
          // ignore
        } finally {
          el.qrPlaceholder.style.display = 'none';
        }
      };

      // Keep the address the user picked for as long as it exists
      if (state.chosenIp && state.chosenIp !== data.primaryIp && data.addresses.some((a) => a.ip === state.chosenIp)) {
        el.networkSelect.value = state.chosenIp;
        await el.networkSelect.onchange({ target: el.networkSelect });
      }
    } else {
      el.networkSelectWrap.style.display = 'none';
    }

    // Open Windows folder button only available when viewing on the local PC host
    if (!isHostDevice()) {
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
      dropzone.classList.remove('dragover');
    });
  });

  // A file dropped beside the box must not replace this page with the file
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && state.roomId) droppedFiles(e.dataTransfer).then(uploadFiles);
  });

  el.browseFilesBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });

  dropzone.addEventListener('click', (e) => {
    // Buttons and inputs inside the box do their own thing (e.g. Take Photo)
    if (!e.target.closest('button, label, input')) el.fileInput.click();
  });

  el.fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
      uploadFiles([...e.target.files]);
      el.fileInput.value = '';
    }
  });

  // Inside the Android app the system file picker is used, which cannot open the camera
  if (/LocalDropApp/.test(navigator.userAgent)) document.querySelector('label[for=cameraInput]').remove();

  if (el.cameraInput) {
    el.cameraInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        uploadFiles([...e.target.files]);
        el.cameraInput.value = '';
      }
    });
  }

  el.cancelUploadBtn.addEventListener('click', cancelUploads);
  el.retryUploadBtn.addEventListener('click', retryFailedUploads);
  window.addEventListener('beforeunload', (e) => {
    if (uploads.running) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// Files from a drop, looking inside dropped folders
async function droppedFiles(dataTransfer) {
  const entries = [...(dataTransfer.items || [])]
    .map((i) => (i.kind === 'file' && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (!entries.some((e) => e.isDirectory)) return [...dataTransfer.files];

  const files = [];
  const walk = async (entry) => {
    if (entry.isFile) {
      const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
      if (file) files.push(file);
      return;
    }
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
      if (batch.length === 0) return;
      for (const child of batch) await walk(child);
    }
  };
  for (const entry of entries) await walk(entry);
  return files;
}

// One request per file, one after another: a lost connection costs one file, not all of them
const uploads = {
  queue: [],
  failed: [], // { file, reason }
  running: false,
  cancelled: false,
  xhr: null,
  current: null,
  currentLoaded: 0,
  sentCount: 0,
  finishedBytes: 0,
  totalBytes: 0,
  totalCount: 0
};
const UPLOAD_ATTEMPTS = 5;
const STALL_MS = 45000;

function uploadFiles(files) {
  if (!files || files.length === 0) return;
  const max = state.serverInfo?.limits?.maxFileSizeBytes;
  if (!uploads.running) {
    Object.assign(uploads, { failed: [], cancelled: false, sentCount: 0, finishedBytes: 0, totalBytes: 0, totalCount: 0 });
  }
  for (const file of files) {
    uploads.totalCount += 1;
    if (max && file.size > max) {
      uploads.failed.push({ file, reason: `larger than the ${formatBytes(max)} limit`, permanent: true });
    } else {
      uploads.queue.push(file);
      uploads.totalBytes += file.size;
    }
  }
  if (!uploads.running) runUploads();
}

async function runUploads() {
  uploads.running = true;
  el.uploadProgressCard.classList.remove('hidden');
  el.cancelUploadBtn.classList.remove('hidden');
  el.retryUploadBtn.classList.add('hidden');
  el.progressSpinner.classList.remove('hidden');
  el.progressHint.classList.remove('hidden');
  el.progressSpeed.textContent = '';
  renderUploadErrors();

  let lastBytes = 0;
  const speedTimer = setInterval(() => {
    const bytes = uploads.finishedBytes + uploads.currentLoaded;
    if (uploads.xhr) el.progressSpeed.textContent = `${formatBytes(Math.max(0, bytes - lastBytes))}/s`;
    lastBytes = bytes;
  }, 1000);

  while (uploads.queue.length > 0 && !uploads.cancelled) {
    const file = uploads.queue.shift();
    uploads.current = file;
    const result = await uploadWithRetry(file);
    uploads.finishedBytes += file.size;
    uploads.currentLoaded = 0;
    if (result.ok) {
      uploads.sentCount += 1;
    } else if (!uploads.cancelled) {
      uploads.failed.push({ file, reason: result.error });
      if (result.status === 401) {
        showPinLock({ allowClose: false });
        uploads.queue.splice(0).forEach((f) => uploads.failed.push({ file: f, reason: 'not paired' }));
      }
    }
    renderUploadProgress();
  }

  clearInterval(speedTimer);
  uploads.running = false;
  uploads.current = null;
  finishUploads();
}

async function uploadWithRetry(file) {
  let result = { ok: false, error: 'connection lost' };
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS && !uploads.cancelled; attempt++) {
    if (attempt > 1) {
      el.progressSpeed.textContent = 'Connection lost. Trying again...';
      uploads.currentLoaded = 0;
      await new Promise((r) => setTimeout(r, 2000 * (attempt - 1)));
      if (uploads.cancelled) break;
    }
    // A moved or deleted file, or a folder, fails just like a lost connection: tell them apart
    if (file.size > 0) {
      try {
        await file.slice(0, 1).arrayBuffer();
      } catch (e) {
        return { ok: false, error: 'this device can no longer read the file' };
      }
    }
    if (uploads.cancelled) break;
    result = await sendFile(file);
    if (result.ok || result.status) break; // the server answered: trying again would not change it
  }
  return result;
}

function sendFile(file) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    uploads.xhr = xhr;
    let lastProgress = Date.now();
    let bodySent = false;
    const stallTimer = setInterval(() => {
      if (!bodySent && Date.now() - lastProgress > STALL_MS) xhr.abort();
    }, 5000);
    const done = (result) => {
      clearInterval(stallTimer);
      uploads.xhr = null;
      resolve(result);
    };

    xhr.open('POST', '/api/upload', true);
    if (state.roomId) xhr.setRequestHeader('x-room-id', state.roomId);
    xhr.upload.onprogress = (e) => {
      lastProgress = Date.now();
      uploads.currentLoaded = Math.min(e.loaded, file.size);
      renderUploadProgress();
    };
    xhr.upload.onload = () => { bodySent = true; };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch (e) {
        // keep the status text
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        (data.files || []).forEach((f) => state.sentNames.add(f.name));
        done({ ok: true });
      } else {
        done({ ok: false, status: xhr.status, error: data.error || xhr.statusText || `error ${xhr.status}` });
      }
    };
    xhr.onerror = () => done({ ok: false, error: 'connection lost' });
    xhr.onabort = () => done({ ok: false, error: uploads.cancelled ? 'cancelled' : 'connection too slow or lost' });

    const form = new FormData();
    form.append('files', file, file.name);
    xhr.send(form);
  });
}

function renderUploadProgress() {
  const bytes = Math.min(uploads.finishedBytes + uploads.currentLoaded, uploads.totalBytes);
  const percent = uploads.totalBytes > 0 ? Math.floor((bytes / uploads.totalBytes) * 100) : 0;
  const position = uploads.totalCount - uploads.queue.length;
  if (uploads.current) {
    el.progressFilename.textContent = uploads.totalCount > 1
      ? `Sending ${position} of ${uploads.totalCount}: ${uploads.current.name}`
      : `Sending ${uploads.current.name}`;
  }
  el.progressPercent.textContent = `${percent}%`;
  el.progressBarFill.style.width = `${percent}%`;
  el.progressStats.textContent = `${formatBytes(bytes)} / ${formatBytes(uploads.totalBytes)}`;
}

function renderUploadErrors() {
  el.uploadErrors.innerHTML = '';
  uploads.failed.slice(0, 20).forEach(({ file, reason }) => {
    const li = document.createElement('li');
    li.textContent = `${file.name}: ${reason}`;
    el.uploadErrors.appendChild(li);
  });
  if (uploads.failed.length > 20) {
    const li = document.createElement('li');
    li.textContent = `and ${uploads.failed.length - 20} more`;
    el.uploadErrors.appendChild(li);
  }
}

function finishUploads() {
  el.progressSpinner.classList.add('hidden');
  el.progressHint.classList.add('hidden');
  el.cancelUploadBtn.classList.add('hidden');
  el.progressSpeed.textContent = '';
  if (state.roomId) fetchFiles();

  if (uploads.cancelled) {
    el.uploadProgressCard.classList.add('hidden');
    showToast(uploads.sentCount ? `Cancelled. ${uploads.sentCount} file(s) had already been sent.` : 'Sending cancelled', 'info');
    return;
  }
  renderUploadErrors();
  if (uploads.failed.length > 0) {
    el.progressFilename.textContent = `${uploads.sentCount} of ${uploads.totalCount} sent, ${uploads.failed.length} not sent`;
    el.retryUploadBtn.classList.toggle('hidden', uploads.failed.every((f) => f.permanent));
    showToast(`${uploads.failed.length} file(s) were not sent`, 'error', 5000);
    return;
  }
  el.progressFilename.textContent = 'Done!';
  playChime('success');
  showToast(uploads.sentCount === 1 ? 'File sent!' : `${uploads.sentCount} files sent!`, 'success');
  setTimeout(() => {
    if (!uploads.running) el.uploadProgressCard.classList.add('hidden');
  }, 1500);
}

function cancelUploads() {
  uploads.cancelled = true;
  uploads.queue = [];
  if (uploads.xhr) uploads.xhr.abort();
}

function retryFailedUploads() {
  const files = uploads.failed.filter((f) => !f.permanent).map((f) => f.file);
  uploads.failed = [];
  uploadFiles(files);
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
  return Boolean(info && info.isLocalHostClient && !info.publicMode && info.canOpenFolder !== false);
}

async function openHostFolder(fileName) {
  try {
    const query = fileName ? `?file=${encodeURIComponent(fileName)}` : '';
    const res = await authFetch(`/api/open-folder${query}`, { method: 'POST' });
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
      showFolderBtn.addEventListener('click', () => openHostFolder(file.name));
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

  showToast('If your browser asks, allow it to download several files.', 'info', 4000);
  el.downloadAllBtn.disabled = true;

  for (let i = 0; i < filesToDownload.length; i++) {
    const file = filesToDownload[i];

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

  showToast(`Started ${filesToDownload.length} downloads. Your browser shows their progress.`, 'success');
  el.downloadAllBtn.disabled = false;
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
    video.playsInline = true;
    el.previewModalBody.appendChild(video);
  } else if (file.isAudio) {
    const audio = document.createElement('audio');
    audio.src = inlineUrl;
    audio.controls = true;
    audio.autoplay = true;
    el.previewModalBody.appendChild(audio);
  }

  const media = el.previewModalBody.firstChild;
  if (media) {
    media.onerror = () => {
      el.previewModalBody.textContent = 'This browser cannot show this file. Save it to open it with another app.';
    };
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
      copyText(item.text).then((ok) => {
        showToast(ok ? 'Copied to clipboard!' : 'Could not copy. Select the text and copy it by hand.', ok ? 'success' : 'error');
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
    state.sentClipText = text;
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
    } else {
      showToast(data.error || 'Failed to send text', 'error');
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
    copyText(el.serverUrlInput.value).then((ok) => {
      showToast(ok ? 'Pair link copied! Open it on your other device.' : 'Could not copy the link', ok ? 'success' : 'error');
    });
  });

  el.openFolderBtn.addEventListener('click', () => openHostFolder());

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
    if (!navigator.clipboard || !window.isSecureContext) {
      el.clipboardInput.focus();
      showToast('Press and hold in the text box, then choose Paste', 'info', 4500);
      return;
    }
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
  initConnectionWatch();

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
