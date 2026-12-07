'use strict';
const {
  app, BrowserWindow, ipcMain, dialog, globalShortcut, session, desktopCapturer,
  screen, shell, safeStorage, net, systemPreferences, Menu
} = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Store } = require('./store');
const { Retrieval } = require('./retrieval');
const { Copilot } = require('./copilot');
const { ingestFile, SUPPORTED_EXTENSIONS } = require('./ingest');
const providers = require('./providers');
const { pcm16ToWav } = require('./audio-utils');

const APP_NAME = 'Meeting Copilot';
const PRELOAD = path.join(__dirname, '../preload/preload.js');
const RENDERER = path.join(__dirname, '../renderer');
const OPACITY_STEPS = [1, 0.94, 0.82, 0.68, 0.5];
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const RESUME_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md'];
const BUBBLE = 64;

// Audio must keep running while the setup window is hidden during a meeting.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// System audio capture on newer macOS versions.
if (IS_MAC) app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');

if (!app.requestSingleInstanceLock()) app.quit();

let store;
let retrieval;
let copilot;
let setupWin = null;
let overlayWin = null;
let expandedBounds = null;
const state = { meeting: false, paused: false, clickThrough: false, collapsed: false, audio: {} };

/* Electron's net.fetch uses the Windows proxy settings and certificate store,
   which matters on office networks. */
const fetchImpl = (url, init) => net.fetch(url, init);

const KEY = IS_MAC ? 'Cmd+Option' : 'Ctrl+Alt';
const HOTKEYS = [
  { accel: 'CommandOrControl+Alt+A', keys: `${KEY}+A`, label: 'Answer what was just heard', run: () => copilot.answerNow() },
  { accel: 'CommandOrControl+Alt+S', keys: `${KEY}+S`, label: 'Screenshot and answer', run: () => takeScreenshot({ note: '', fromHotkey: true }) },
  { accel: 'CommandOrControl+Alt+K', keys: `${KEY}+K`, label: 'Type a question', run: () => focusAsk() },
  { accel: 'CommandOrControl+Alt+L', keys: `${KEY}+L`, label: 'Pause or resume listening', run: () => togglePause() },
  { accel: 'CommandOrControl+Alt+G', keys: `${KEY}+G`, label: 'Collapse or expand the popup', run: () => toggleCollapse() },
  { accel: 'CommandOrControl+Alt+H', keys: `${KEY}+H`, label: 'Hide or show the popup', run: () => toggleOverlay() },
  { accel: 'CommandOrControl+Alt+O', keys: `${KEY}+O`, label: 'Change transparency', run: () => cycleOpacity() },
  { accel: 'CommandOrControl+Alt+T', keys: `${KEY}+T`, label: 'Click-through on or off', run: () => toggleClickThrough() },
  { accel: 'CommandOrControl+Alt+PageUp', keys: `${KEY}+PageUp`, label: 'Previous answer', run: () => sendOverlay('overlay:nav', -1) },
  { accel: 'CommandOrControl+Alt+PageDown', keys: `${KEY}+PageDown`, label: 'Next answer', run: () => sendOverlay('overlay:nav', 1) }
];

/* ---------------- windows ---------------- */

function webPrefs() {
  return {
    preload: PRELOAD,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
    autoplayPolicy: 'no-user-gesture-required',
    spellcheck: false
  };
}

function lockDown(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

/** Hides the windows from screen sharing, recordings and screenshots (Windows 10 2004+ and macOS). */
function applyStealth() {
  const on = Boolean(store.getSettings().stealth);
  for (const w of [setupWin, overlayWin]) if (w && !w.isDestroyed()) w.setContentProtection(on);
}

function createSetupWindow() {
  setupWin = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: '#f4f6fb',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '../assets/icon.png'),
    webPreferences: webPrefs()
  });
  lockDown(setupWin);
  setupWin.loadFile(path.join(RENDERER, 'setup.html'));
  setupWin.once('ready-to-show', () => setupWin.show());
  setupWin.on('closed', () => {
    setupWin = null;
    app.isQuitting = true;
    app.quit();
  });
}

function onScreen(b) {
  if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return false;
  return screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width - 60 && b.x + b.width > a.x + 60 && b.y >= a.y - 10 && b.y < a.y + a.height - 60);
}

function createOverlayWindow() {
  const s = store.getSettings();
  const wa = screen.getPrimaryDisplay().workArea;
  const bounds = onScreen(s.overlay.bounds)
    ? s.overlay.bounds
    : { width: 560, height: 520, x: wa.x + wa.width - 580, y: wa.y + 50 };
  overlayWin = new BrowserWindow({
    ...bounds,
    minWidth: 380,
    minHeight: 240,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#14161c',
    title: `${APP_NAME} popup`,
    ...(IS_WIN ? { type: 'toolbar' } : {}), // keeps it out of Alt+Tab
    ...(IS_MAC ? { type: 'panel' } : {}), // floats over full screen apps
    webPreferences: webPrefs()
  });
  lockDown(overlayWin);
  overlayWin.setAlwaysOnTop(true, 'screen-saver'); // stays above PowerPoint slideshows
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWin.setOpacity(s.overlay.opacity || 0.94);
  overlayWin.loadFile(path.join(RENDERER, 'overlay.html'));
  let t;
  const saveBounds = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (overlayWin && !overlayWin.isDestroyed() && !state.collapsed) {
        store.saveSettings({ overlay: { bounds: overlayWin.getBounds() } });
      }
    }, 400);
  };
  overlayWin.on('moved', saveBounds);
  overlayWin.on('resized', saveBounds);
  overlayWin.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      endMeeting();
    }
  });
}

function send(win, channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}
const sendOverlay = (channel, data) => send(overlayWin, channel, data);
const sendSetup = (channel, data) => send(setupWin, channel, data);

function pushStatus(message) {
  sendOverlay('overlay:status', {
    meeting: state.meeting,
    paused: state.paused,
    clickThrough: state.clickThrough,
    collapsed: state.collapsed,
    audio: state.audio,
    opacity: overlayWin ? overlayWin.getOpacity() : 1,
    message: message || ''
  });
}

/* ---------------- meeting controls ---------------- */

function registerHotkeys() {
  const failed = [];
  for (const h of HOTKEYS) {
    try {
      if (!globalShortcut.register(h.accel, h.run)) failed.push(h.keys);
    } catch (_) {
      failed.push(h.keys);
    }
  }
  if (failed.length) pushStatus(`These shortcuts are taken by another app: ${failed.join(', ')}`);
}

function startMeeting(audio = {}) {
  if (state.meeting) return { ok: true };
  copilot.startSession();
  Object.assign(state, { meeting: true, paused: false, clickThrough: false, audio });
  if (state.collapsed) toggleCollapse();
  overlayWin.setIgnoreMouseEvents(false);
  applyStealth();
  const ws = store.getWorkspace();
  sendOverlay('meeting:started', {
    hotkeys: HOTKEYS.map(({ keys, label }) => ({ keys, label })),
    answerMode: store.getSettings().answerMode,
    hasResume: Boolean(ws.resume),
    docCount: ws.docs.length
  });
  overlayWin.showInactive(); // does not steal focus from Teams or PowerPoint
  if (setupWin) setupWin.hide();
  registerHotkeys();
  pushStatus();
  return { ok: true };
}

function endMeeting() {
  if (!state.meeting) return null;
  state.meeting = false;
  globalShortcut.unregisterAll();
  sendSetup('audio:control', { cmd: 'stop' });
  let notesPath = null;
  try {
    notesPath = copilot.endSession();
  } catch (e) {
    console.error('Could not save meeting notes', e);
  }
  if (overlayWin) {
    if (state.collapsed) toggleCollapse();
    overlayWin.setIgnoreMouseEvents(false);
    overlayWin.hide();
  }
  sendOverlay('meeting:ended', {});
  if (setupWin) {
    setupWin.show();
    setupWin.focus();
  }
  sendSetup('meeting:ended', { notesPath });
  return notesPath;
}

function toggleOverlay() {
  if (!overlayWin || !state.meeting) return;
  if (overlayWin.isVisible()) overlayWin.hide();
  else overlayWin.showInactive();
}

function togglePause() {
  if (!state.meeting) return;
  state.paused = !state.paused;
  sendSetup('audio:control', { cmd: state.paused ? 'pause' : 'resume' });
  pushStatus(state.paused ? 'Listening paused' : 'Listening again');
}

function toggleClickThrough() {
  if (!overlayWin || !state.meeting) return;
  state.clickThrough = !state.clickThrough;
  overlayWin.setIgnoreMouseEvents(state.clickThrough, { forward: true });
  pushStatus(state.clickThrough ? `Click-through on. Press ${KEY}+T to use the popup again` : 'Click-through off');
}

function cycleOpacity() {
  if (!overlayWin) return;
  const cur = overlayWin.getOpacity();
  const i = OPACITY_STEPS.findIndex((o) => Math.abs(o - cur) < 0.02);
  const next = OPACITY_STEPS[(i + 1) % OPACITY_STEPS.length];
  overlayWin.setOpacity(next);
  store.saveSettings({ overlay: { opacity: next } });
  pushStatus(`Transparency ${Math.round((1 - next) * 100)}%`);
}

/** Shrinks the popup into a small floating button and back. */
function toggleCollapse() {
  if (!overlayWin) return;
  if (!state.collapsed) {
    expandedBounds = overlayWin.getBounds();
    state.collapsed = true;
    overlayWin.setMinimumSize(BUBBLE, BUBBLE);
    overlayWin.setResizable(false);
    overlayWin.setBounds({ x: expandedBounds.x + expandedBounds.width - BUBBLE, y: expandedBounds.y, width: BUBBLE, height: BUBBLE });
  } else {
    state.collapsed = false;
    const b = overlayWin.getBounds();
    const w = (expandedBounds && expandedBounds.width) || 560;
    const h = (expandedBounds && expandedBounds.height) || 520;
    overlayWin.setResizable(true);
    overlayWin.setBounds({ x: b.x + b.width - w, y: b.y, width: w, height: h });
    overlayWin.setMinimumSize(380, 240);
  }
  sendOverlay('overlay:collapsed', state.collapsed);
  pushStatus();
}

function focusAsk() {
  if (!overlayWin || !state.meeting) return;
  if (state.clickThrough) toggleClickThrough();
  if (state.collapsed) toggleCollapse();
  overlayWin.show();
  overlayWin.focus();
  sendOverlay('overlay:focusAsk');
}

/* ---------------- screenshot ---------------- */

/**
 * Captures one display. With the shortcut it is the display under the mouse.
 * With the button (the mouse is on the popup) it prefers a display the popup is not on,
 * which is usually the one being shared. The popup itself is excluded from the capture
 * on Windows because of content protection.
 */
async function captureScreen({ fromHotkey }) {
  const displays = screen.getAllDisplays();
  let display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  if (!fromHotkey && overlayWin && displays.length > 1) {
    const b = overlayWin.getBounds();
    const center = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const popupDisplay = screen.getDisplayNearestPoint(center);
    display = displays.find((d) => d.id !== popupDisplay.id) || display;
  }
  const px = { width: display.size.width * display.scaleFactor, height: display.size.height * display.scaleFactor };
  const scale = Math.min(1, 1600 / px.width);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(px.width * scale), height: Math.round(px.height * scale) }
  });
  const src = sources.find((s) => s.display_id === String(display.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) {
    throw new Error(IS_MAC ? 'Allow Screen Recording for Meeting Copilot in System Settings' : 'Could not capture the screen');
  }
  return {
    image: src.thumbnail.toJPEG(80).toString('base64'),
    thumb: 'data:image/jpeg;base64,' + src.thumbnail.resize({ width: 360 }).toJPEG(70).toString('base64')
  };
}

async function takeScreenshot({ note = '', fromHotkey = false } = {}) {
  if (!state.meeting) return { ok: false };
  try {
    const shot = await captureScreen({ fromHotkey });
    copilot.screenshot({ ...shot, note, origin: 'overlay' });
    return { ok: true };
  } catch (e) {
    sendOverlay('copilot:event', { type: 'error', where: 'Screenshot', message: e.message });
    return { ok: false, error: e.message };
  }
}

/* ---------------- resume and documents ---------------- */

async function parseInto(filePath, allowed) {
  const ext = path.extname(filePath).toLowerCase();
  if (!allowed.includes(ext)) throw new Error(`Unsupported file type. Use ${allowed.join(', ')}`);
  const id = crypto.randomBytes(6).toString('hex');
  const parsed = await ingestFile(filePath, { docId: id });
  return { id, name: parsed.name, ext: parsed.ext, size: fs.statSync(filePath).size, chars: parsed.chars, chunks: parsed.chunks };
}

async function addResume(filePath) {
  try {
    store.setResume(await parseInto(filePath, RESUME_EXTENSIONS));
    retrieval.invalidate();
    return { workspace: store.getWorkspace(), errors: [] };
  } catch (e) {
    return { workspace: store.getWorkspace(), errors: [{ name: path.basename(filePath), message: e.message }] };
  }
}

async function addDocs(paths) {
  const added = [];
  const errors = [];
  for (const p of paths || []) {
    try {
      store.addDoc(await parseInto(p, SUPPORTED_EXTENSIONS));
      added.push(path.basename(p));
    } catch (e) {
      errors.push({ name: path.basename(p), message: e.message });
    }
  }
  retrieval.invalidate();
  return { workspace: store.getWorkspace(), added, errors };
}

/* ---------------- IPC ---------------- */

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    platform: process.platform,
    keyLabel: KEY,
    supported: SUPPORTED_EXTENSIONS,
    resumeTypes: RESUME_EXTENSIONS,
    presets: { stt: providers.STT_PRESETS, llm: providers.LLM_PRESETS },
    hotkeys: HOTKEYS.map(({ keys, label }) => ({ keys, label })),
    notesDir: store.sessionsDir,
    version: app.getVersion()
  }));

  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:save', (_e, patch) => {
    const s = store.saveSettings(patch || {});
    applyStealth();
    if (patch && patch.overlay && patch.overlay.opacity && overlayWin) overlayWin.setOpacity(patch.overlay.opacity);
    sendOverlay('settings:changed', s);
    return s;
  });

  ipcMain.handle('workspace:get', () => store.getWorkspace());

  ipcMain.handle('resume:addDialog', async () => {
    const r = await dialog.showOpenDialog(setupWin, {
      title: 'Add resume',
      properties: ['openFile'],
      filters: [{ name: 'Resume', extensions: RESUME_EXTENSIONS.map((x) => x.slice(1)) }]
    });
    if (r.canceled) return { workspace: store.getWorkspace(), errors: [] };
    return addResume(r.filePaths[0]);
  });
  ipcMain.handle('resume:addPath', (_e, p) => addResume(p));
  ipcMain.handle('resume:remove', () => {
    store.removeResume();
    retrieval.invalidate();
    return store.getWorkspace();
  });

  ipcMain.handle('docs:addDialog', async () => {
    const r = await dialog.showOpenDialog(setupWin, {
      title: 'Add documents',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Documents', extensions: SUPPORTED_EXTENSIONS.map((x) => x.slice(1)) }]
    });
    if (r.canceled) return { workspace: store.getWorkspace(), added: [], errors: [] };
    return addDocs(r.filePaths);
  });
  ipcMain.handle('docs:addPaths', (_e, paths) => addDocs(paths));
  ipcMain.handle('docs:remove', (_e, docId) => {
    store.removeDoc(docId);
    retrieval.invalidate();
    return store.getWorkspace();
  });
  ipcMain.handle('docs:sections', (_e, docId) => {
    const chunks = docId === 'resume' ? store.loadResume() : retrieval.get().chunks.filter((c) => c.docId === docId);
    return [...new Set(chunks.map((c) => c.heading))];
  });

  ipcMain.handle('test:llm', async () => {
    const t0 = Date.now();
    try {
      let text = '';
      for await (const d of providers.streamChat(store.getSettings({ withKeys: true }).llm, {
        systemBlocks: [{ text: 'You are a connection test. Reply with the single word OK.' }],
        user: 'Reply with OK.',
        maxTokens: 10,
        fetchImpl,
        signal: AbortSignal.timeout(20000)
      })) text += d;
      return { ok: true, text: text.trim(), ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('test:stt', async () => {
    const t0 = Date.now();
    try {
      // One second of very quiet noise: enough to prove the key, model and URL work.
      const pcm = new Int16Array(16000).map(() => Math.round((Math.random() - 0.5) * 40));
      const text = await providers.transcribe(store.getSettings({ withKeys: true }).stt, pcm16ToWav(pcm), {
        fetchImpl,
        signal: AbortSignal.timeout(20000)
      });
      return { ok: true, text: text.trim(), ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('copilot:ask', (_e, text, origin) => {
    copilot.ask(text, { origin: origin || 'overlay' });
    return true;
  });
  ipcMain.handle('copilot:answerNow', () => copilot.answerNow());
  ipcMain.handle('copilot:clearBuffer', () => copilot.clearBuffer());
  ipcMain.handle('copilot:screenshot', (_e, note) => takeScreenshot({ note, fromHotkey: false }));

  ipcMain.handle('perm:mic', async () => {
    if (IS_MAC) return systemPreferences.askForMediaAccess('microphone');
    return true;
  });

  ipcMain.handle('meeting:start', (_e, audio) => {
    try {
      return startMeeting(audio);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('meeting:end', () => endMeeting());
  ipcMain.handle('meeting:togglePause', () => togglePause());
  ipcMain.handle('overlay:toggleClickThrough', () => toggleClickThrough());
  ipcMain.handle('overlay:toggleCollapse', () => toggleCollapse());
  ipcMain.handle('overlay:hide', () => overlayWin && overlayWin.hide());
  ipcMain.handle('overlay:cycleOpacity', () => cycleOpacity());

  ipcMain.handle('notes:open', (_e, p) => (p && p.startsWith(store.sessionsDir) ? shell.openPath(p) : null));
  ipcMain.handle('notes:openFolder', () => shell.openPath(store.sessionsDir));

  ipcMain.on('audio:utterance', (_e, u) => {
    if (!state.meeting || state.paused || !u || !u.pcm) return;
    copilot.handleUtterance(u).catch((err) => sendOverlay('copilot:event', { type: 'error', where: 'Listening', message: err.message }));
  });
  ipcMain.on('audio:vad', (_e, v) => sendOverlay('copilot:event', { type: 'vad', ...v }));
  ipcMain.on('audio:error', (_e, message) => sendOverlay('copilot:event', { type: 'error', where: 'Listening', message }));
}

/* ---------------- media permissions ---------------- */

function setupMedia() {
  const ses = session.defaultSession;
  const allowed = new Set(['media', 'display-capture']);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  // getDisplayMedia() in the renderer is answered here without a picker: we only want the
  // system audio (what you hear in Teams, Zoom or Meet). The video track is stopped right away.
  ses.setDisplayMediaRequestHandler((_req, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (!sources.length) return callback({});
      callback(IS_WIN || IS_MAC ? { video: sources[0], audio: 'loopback' } : { video: sources[0] });
    }).catch(() => callback({}));
  });
}

/* ---------------- app lifecycle ---------------- */

app.whenReady().then(() => {
  if (!IS_MAC) Menu.setApplicationMenu(null);
  store = new Store(path.join(app.getPath('userData'), 'data'), { safeStorage });
  retrieval = new Retrieval(store);
  copilot = new Copilot({ store, retrieval, fetchImpl });
  copilot.on('event', (e) => {
    if (e.origin === 'setup') sendSetup('copilot:event', e);
    else sendOverlay('copilot:event', e);
  });
  setupMedia();
  registerIpc();
  createSetupWindow();
  createOverlayWindow();
  applyStealth();
});

app.on('second-instance', () => {
  if (setupWin && !state.meeting) {
    setupWin.show();
    setupWin.focus();
  }
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (state.meeting) endMeeting();
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
