import { app, BrowserWindow, WebContentsView, ipcMain, session, clipboard, dialog } from 'electron';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { captureSnapshot } from './snapshot.mjs';
import { createPermissionPrompts } from './permission-prompts.mjs';

process.umask(0o077);
const HOST_VERSION = '0.3.0';
const SDK_VERSION = '2.3.0';
const root = path.dirname(fileURLToPath(import.meta.url));
const runtime = process.env.EGO_LINUX_RUNTIME;
if (process.getuid() === 0 || !runtime || !path.isAbsolute(runtime)) throw new Error('An unprivileged desktop runtime is required');
const runtimeInfo = fs.lstatSync(runtime);
if (runtimeInfo.isSymbolicLink() || runtimeInfo.uid !== process.getuid() || runtimeInfo.mode & 0o077) throw new Error('Unsafe runtime directory');
const config = JSON.parse(fs.readFileSync(path.join(runtime, 'runtime.json'), 'utf8'));
app.setName('ego lite');
app.setPath('userData', config.userData);
app.commandLine.appendSwitch('disable-dev-shm-usage');
const primary = app.requestSingleInstanceLock();
const browserInstanceId = `linux-host:${randomUUID()}`;

const TOP_CHROME_HEIGHT = 84;
const ERROR_BAR_HEIGHT = 34;
const FIND_BAR_HEIGHT = 42;
const DOWNLOAD_BAR_HEIGHT = 34;

let window;
let server;
let nextSpace = 1;
let activeSpaceId;
let desktopHuman = false;
let desktopControlHeld = false;
let overviewOpen = false;
let sidebarCollapsed = false;
let theme = 'light';
let capturingPreviews = false;
let stateReady = false;
let quitReady = false;
let shutdown;
let clipboardTransaction;
let downloadBanner = null;
let downloadHideTimer;
const findState = { open: false, text: '', activeMatchOrdinal: 0, matches: 0 };
const spaces = new Map();
const targets = new Map();
const clients = new Set();
const stateFile = path.join(config.userData, 'spaces.json');
const socketPath = path.join(runtime, 'bridge.sock');
const failure = (message, code = 'EGO_OPERATION_FAILED') => Object.assign(new Error(message), { error_code: code });
const permissionPrompts = createPermissionPrompts(({ permission, origin, signal }) =>
  dialog.showMessageBox(window, {
    type: 'question',
    buttons: ['拒绝 / Deny', '允许 / Allow'],
    defaultId: 0,
    cancelId: 0,
    message: `网站权限 / Site permission: ${permission}`,
    detail: origin,
    signal,
  }).then(result => result.response === 1));

function writeState() {
  if (!stateReady) return;
  const state = [...spaces.values()].map(space => ({
    id: space.id,
    name: space.name,
    createdBy: space.createdBy,
    ownership: space.ownership,
    taskStatus: space.taskStatus,
    activeIndex: [...space.pages.keys()].indexOf(space.activeTarget),
    urls: [...space.pages.values()].map(page => {
      // Keep a restored URL while Chromium is still loading its first document.
      // Reading getURL() here can otherwise replace it with about:blank.
      const url = page.savedUrl;
      try {
        const saved = new URL(url);
        for (const key of [...saved.searchParams.keys()]) {
          if (/token|secret|password|authorization|^code$/i.test(key)) saved.searchParams.delete(key);
        }
        saved.hash = '';
        return saved.href;
      } catch { return 'about:blank'; }
    }),
  }));
  const temp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ nextSpace, activeSpaceId, sidebarCollapsed, theme, spaces: state }), { mode: 0o600, flag: 'w' });
  fs.renameSync(temp, stateFile);
}

function uiState() {
  const currentSpace = spaces.get(activeSpaceId);
  const currentPage = currentSpace?.pages.get(currentSpace.activeTarget);
  const activeWebContents = currentPage && !currentPage.view.webContents.isDestroyed() ? currentPage.view.webContents : null;
  const anyPermissionPending = [...spaces.values()].some(space => space.pendingPermissionReasons.length > 0);
  return {
    activeSpaceId,
    desktopHuman,
    desktopControlHeld,
    permissionPending: anyPermissionPending,
    overviewOpen,
    sidebarCollapsed,
    theme,
    version: HOST_VERSION,
    sdkVersion: SDK_VERSION,
    find: { ...findState },
    download: downloadBanner ? { ...downloadBanner } : null,
    navigation: {
      canGoBack: Boolean(activeWebContents?.navigationHistory?.canGoBack?.()),
      canGoForward: Boolean(activeWebContents?.navigationHistory?.canGoForward?.()),
      isLoading: Boolean(activeWebContents?.isLoading?.()),
      zoomFactor: activeWebContents ? Math.round(activeWebContents.getZoomFactor() * 100) / 100 : 1,
    },
    spaces: [...spaces.values()].map(space => ({
      id: space.id,
      name: space.name,
      createdBy: space.createdBy,
      ownership: space.ownership,
      activeTabId: space.activeTarget,
      running: !desktopHuman && !anyPermissionPending && space.ownership === 'agent' && [...clients].some(client => client.spaceId === space.id),
      taskStatus: space.taskStatus,
      action: space.action || '',
      permissionReason: space.pendingPermissionReasons[0] || '',
      preview: space.preview && space.preview.targetId === space.activeTarget ? space.preview.data : '',
      tabs: [...space.pages.values()].map(page => {
        const wc = page.view.webContents;
        const alive = !wc.isDestroyed();
        return {
          id: page.targetId,
          title: alive ? wc.getTitle() : '',
          url: alive ? (wc.getURL() || 'about:blank') : 'about:blank',
          favicon: page.favicon || '',
          loading: alive ? wc.isLoading() : false,
          error: page.error,
        };
      }),
    })),
  };
}

function update() {
  if (window && !window.isDestroyed()) window.webContents.send('ego-state', uiState());
  layout();
}

function sendUiCommand(command) {
  if (window && !window.isDestroyed()) window.webContents.send('ego-command', command);
}

function layout() {
  if (!window || window.isDestroyed()) return;
  const [width, height] = window.getContentSize();
  const sidebar = sidebarCollapsed ? 0 : (width <= 840 ? 196 : 232);
  const current = spaces.get(activeSpaceId);
  const findHeight = findState.open ? FIND_BAR_HEIGHT : 0;
  const bottomHeight = downloadBanner ? DOWNLOAD_BAR_HEIGHT : 0;
  for (const space of spaces.values()) {
    for (const page of space.pages.values()) {
      const alive = !page.view.webContents.isDestroyed();
      const url = alive ? page.view.webContents.getURL() : 'about:blank';
      const visible = !overviewOpen && space === current && page.targetId === current.activeTarget && url !== 'about:blank' && url !== '';
      const errorHeight = page.error ? ERROR_BAR_HEIGHT : 0;
      const top = TOP_CHROME_HEIGHT + findHeight + errorHeight;
      page.view.setVisible(visible);
      page.view.setBounds({
        x: sidebar,
        y: top,
        width: Math.max(1, width - sidebar),
        height: Math.max(1, height - top - bottomHeight),
      });
    }
  }
}

async function capturePreviews() {
  if (!overviewOpen || capturingPreviews || !window || window.isDestroyed()) return;
  capturingPreviews = true;
  try {
    for (const space of spaces.values()) {
      if (!overviewOpen) break;
      const page = space.pages.get(space.activeTarget);
      if (!page || page.view.webContents.isDestroyed() || page.view.webContents.getURL() === 'about:blank') continue;
      const targetId = page.targetId;
      try {
        const capture = await page.view.webContents.capturePage(undefined, { stayHidden: true });
        if (!capture.isEmpty() && spaces.has(space.id) && space.activeTarget === targetId) {
          const data = capture.resize({ width: 720 }).toJPEG(80).toString('base64');
          space.preview = { targetId, data: 'data:image/jpeg;base64,' + data };
        }
      } catch { /* A closing or navigating page is refreshed on the next pass. */ }
    }
    if (overviewOpen) update();
  } finally { capturingPreviews = false; }
}

function select(space, page) {
  const pageChanged = activeSpaceId !== space.id || (page && space.activeTarget !== page.targetId);
  if (pageChanged && findState.open) stopFind(false);
  activeSpaceId = space.id;
  if (page) space.activeTarget = page.targetId;
  update();
}

function validUrl(input) {
  if (input === 'about:blank' || input === '') return 'about:blank';
  if (typeof input !== 'string' || input.length > 16384) throw failure('Invalid URL', 'EGO_INVALID_ARGUMENT');
  let url;
  try { url = new URL(input); } catch { throw failure('An absolute HTTP, HTTPS, or workspace file URL is required', 'EGO_INVALID_ARGUMENT'); }
  if (!['http:', 'https:', 'file:'].includes(url.protocol) || url.username || url.password) throw failure('Unsupported URL', 'EGO_INVALID_ARGUMENT');
  if (url.protocol === 'file:') {
    const file = fs.realpathSync(fileURLToPath(url));
    if (![config.workspace, config.downloads, config.outputDir].some(allowedRoot => file === allowedRoot || file.startsWith(allowedRoot + path.sep))) {
      throw failure('File is outside the workspace', 'EGO_INVALID_ARGUMENT');
    }
  }
  return url.href;
}

function normalizeAddressInput(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw || raw === 'about:blank') return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return validUrl(raw);
  const looksLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(raw);
  if (looksLocal) return validUrl('http://' + raw);
  const looksHost = !/\s/.test(raw) && /^([a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(raw);
  if (looksHost) return validUrl('https://' + raw);
  return validUrl('https://duckduckgo.com/?q=' + encodeURIComponent(raw));
}

async function desktopState() {
  // Optional local supervisor integration. Without it, the per-space ownership
  // controls below remain authoritative; this package exposes no remote API.
  if (!config.controlFile) return { ready: true, boot_id: config.bootId, control_mode: 'agent' };
  let state;
  for (let attempt = 0; attempt < 3; attempt++) {
    let descriptor;
    try {
      const directory = fs.lstatSync(path.dirname(config.controlFile));
      if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || directory.mode & 0o077) throw Error('Unsafe control directory');
      descriptor = fs.openSync(config.controlFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const info = fs.fstatSync(descriptor);
      if (info.isFile() && info.nlink === 0 && attempt < 2) continue;
      if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.nlink !== 1 || info.size > 8192 || Math.abs(Date.now() - info.mtimeMs) > 5000) {
        throw Error('Unsafe or stale control state');
      }
      state = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
      break;
    } catch {
      desktopHuman = true;
      desktopControlHeld = false;
      throw failure('Desktop supervisor state is unavailable', 'EGO_BROWSER_UNAVAILABLE');
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }
  if (!state.ready || state.boot_id !== config.bootId || !['agent', 'human'].includes(state.control_mode)) {
    desktopHuman = true;
    desktopControlHeld = false;
    throw failure('Desktop boot has changed; reconnect the browser', 'EGO_BROWSER_UNAVAILABLE');
  }
  desktopControlHeld = state.control_mode === 'human';
  desktopHuman = state.control_mode === 'human';
  return state;
}

async function guard(space, allowUser = false, spaceId) {
  if (!space || spaces.get(space.id) !== space) {
    throw failure(spaceId !== undefined ? `Task space not found: ${spaceId}` : 'Task space not found', 'EGO_TASK_SPACE_NOT_FOUND');
  }
  await desktopState();
  if (space.pendingPermissionReasons.length > 0) {
    throw failure(space.pendingPermissionReasons[0], 'EGO_TASK_SPACE_USER_IN_CONTROL');
  }
  if (desktopHuman || (!allowUser && space.ownership !== 'agent')) {
    throw failure('manual_takeover', 'EGO_TASK_SPACE_USER_IN_CONTROL');
  }
}

function descriptor(space) {
  return {
    id: space.id,
    taskId: space.name,
    name: space.name,
    ownership: space.ownership,
    createdBy: space.createdBy,
    active: true,
    profileId: 'Default',
    profileName: 'Linux session',
    recentTabTitles: [...space.pages.values()].map(p => (p.view.webContents.isDestroyed() ? '' : p.view.webContents.getTitle())).filter(Boolean),
  };
}

function emit(page, method, params, childSession) {
  for (const client of clients) {
    const sessionId = childSession || client.roots.get(page.targetId);
    if (!sessionId || !client.roots.has(page.targetId)) continue;
    send(client, { kind: 'cdp', message: { method, params, sessionId } });
  }
}

function updateDownloadBanner(next, autoHide = false) {
  if (downloadHideTimer) { clearTimeout(downloadHideTimer); downloadHideTimer = undefined; }
  downloadBanner = next;
  if (autoHide && next) {
    downloadHideTimer = setTimeout(() => {
      downloadHideTimer = undefined;
      downloadBanner = null;
      update();
    }, 4500);
    downloadHideTimer.unref?.();
  }
  update();
}

function configureSession(ses, space) {
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    permissionPrompts.request(contents, permission, callback, details);
  });
  ses.on('will-download', (_event, item, contents) => {
    const page = [...space.pages.values()].find(p => p.view.webContents === contents);
    if (!page) { item.cancel(); return; }
    const guid = randomUUID();
    const directory = page.downloadDirectory || path.join(config.downloads, String(space.id));
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    item.setSavePath(path.join(directory, guid));
    const filename = item.getFilename() || 'download';
    const begin = { frameId: page.mainFrameId, guid, url: item.getURL(), suggestedFilename: filename };
    emit(page, 'Page.downloadWillBegin', begin);
    updateDownloadBanner({ guid, filename, receivedBytes: 0, totalBytes: item.getTotalBytes(), state: 'inProgress' });
    const progress = state => {
      const receivedBytes = item.getReceivedBytes();
      const totalBytes = item.getTotalBytes();
      emit(page, 'Page.downloadProgress', { guid, state, totalBytes, receivedBytes });
      updateDownloadBanner({ guid, filename, receivedBytes, totalBytes, state }, state !== 'inProgress');
    };
    item.on('updated', (_event, state) => progress(state === 'interrupted' ? 'canceled' : 'inProgress'));
    item.once('done', (_event, state) => progress(state === 'completed' ? 'completed' : 'canceled'));
  });
}

function stopFind(clearSelection = true) {
  const space = spaces.get(activeSpaceId);
  const page = space?.pages.get(space.activeTarget);
  if (page && !page.view.webContents.isDestroyed()) {
    try { page.view.webContents.stopFindInPage(clearSelection ? 'clearSelection' : 'keepSelection'); } catch {}
  }
  findState.open = false;
  findState.text = '';
  findState.activeMatchOrdinal = 0;
  findState.matches = 0;
}

function handlePageShortcut(event, input, space, page) {
  if (input.type !== 'keyDown') return;
  const primaryModifier = process.platform === 'darwin' ? input.meta : input.control;
  const key = (input.key || '').toLowerCase();
  if (input.alt && !primaryModifier && (input.key === 'ArrowLeft' || input.key === 'ArrowRight')) {
    event.preventDefault();
    if (input.key === 'ArrowLeft' && page.view.webContents.navigationHistory.canGoBack()) page.view.webContents.navigationHistory.goBack();
    if (input.key === 'ArrowRight' && page.view.webContents.navigationHistory.canGoForward()) page.view.webContents.navigationHistory.goForward();
    return;
  }
  if (input.key === 'F5') {
    event.preventDefault();
    page.view.webContents.reload();
    return;
  }
  if (input.key === 'Escape' && findState.open) {
    event.preventDefault();
    stopFind();
    update();
    return;
  }
  if (!primaryModifier) return;
  if (key === 'l') {
    event.preventDefault();
    window.webContents.focus();
    sendUiCommand({ type: 'focus-address' });
  } else if (key === 't') {
    event.preventDefault();
    void newPage(space).catch(() => {});
  } else if (key === 'w') {
    event.preventDefault();
    closePage(page);
  } else if (key === 'r') {
    event.preventDefault();
    if (input.shift) page.view.webContents.reloadIgnoringCache();
    else page.view.webContents.reload();
  } else if (key === 'f') {
    event.preventDefault();
    findState.open = true;
    update();
    window.webContents.focus();
    sendUiCommand({ type: 'focus-find' });
  } else if (key === 'o' && input.shift) {
    event.preventDefault();
    overviewOpen = !overviewOpen;
    update();
    if (overviewOpen) void capturePreviews();
  } else if (key === 's' && input.shift) {
    event.preventDefault();
    sidebarCollapsed = !sidebarCollapsed;
    update();
    writeState();
  } else if (key === 'tab') {
    event.preventDefault();
    const list = [...space.pages.values()];
    if (list.length > 1) {
      const idx = list.findIndex(item => item.targetId === space.activeTarget);
      const next = list[(idx + (input.shift ? -1 : 1) + list.length) % list.length];
      select(space, next);
      writeState();
    }
  } else if (key === '=' || key === '+') {
    event.preventDefault();
    const nextZoom = Math.min(2.5, Math.round((page.view.webContents.getZoomFactor() + 0.1) * 10) / 10);
    page.view.webContents.setZoomFactor(nextZoom);
    update();
  } else if (key === '-') {
    event.preventDefault();
    const nextZoom = Math.max(0.5, Math.round((page.view.webContents.getZoomFactor() - 0.1) * 10) / 10);
    page.view.webContents.setZoomFactor(nextZoom);
    update();
  } else if (key === '0') {
    event.preventDefault();
    page.view.webContents.setZoomFactor(1);
    update();
  }
}

async function highlightMouse(page, x, y, label) {
  if (!page || page.view.webContents.isDestroyed()) return;
  const payload = JSON.stringify({ x, y, label: label ? String(label).slice(0, 64) : '' });
  const script = `(() => {
    const data = ${payload};
    let host = document.getElementById('__ego_linux_cursor_host__');
    if (!host) {
      host = document.createElement('div');
      host.id = '__ego_linux_cursor_host__';
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = \`
        .ego-ring {
          position: fixed; left: 0; top: 0; width: 32px; height: 32px;
          margin: -16px 0 0 -16px; border-radius: 999px;
          border: 2px solid rgba(0, 122, 255, 0.85);
          background: radial-gradient(circle, rgba(0, 122, 255, 0.24) 0%, rgba(0, 122, 255, 0) 70%);
          box-shadow: 0 0 0 1px rgba(255,255,255,0.65), 0 4px 14px rgba(0, 122, 255, 0.28);
          transform: translate3d(var(--x), var(--y), 0) scale(0.55);
          animation: egoPulse 1.15s cubic-bezier(0.2, 0.85, 0.25, 1) forwards;
        }
        .ego-dot {
          position: fixed; left: 0; top: 0; width: 10px; height: 10px;
          margin: -5px 0 0 -5px; border-radius: 999px;
          background: #007AFF; border: 2px solid #ffffff;
          box-shadow: 0 2px 8px rgba(0, 122, 255, 0.45);
          transform: translate3d(var(--x), var(--y), 0);
          animation: egoDotFade 1.4s ease-out forwards;
        }
        .ego-tag {
          position: fixed; left: 0; top: 0;
          transform: translate3d(calc(var(--x) + 14px), calc(var(--y) + 14px), 0);
          padding: 4px 9px; border-radius: 8px;
          background: rgba(24, 28, 36, 0.86); color: #f5f7fb;
          border: 1px solid rgba(255,255,255,0.16);
          backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
          font: 500 11px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
          letter-spacing: -0.01em; white-space: nowrap; max-width: 240px;
          overflow: hidden; text-overflow: ellipsis;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.22);
          animation: egoDotFade 1.5s ease-out forwards;
        }
        @keyframes egoPulse {
          0% { opacity: 0.95; transform: translate3d(var(--x), var(--y), 0) scale(0.45); }
          55% { opacity: 0.7; transform: translate3d(var(--x), var(--y), 0) scale(1.35); }
          100% { opacity: 0; transform: translate3d(var(--x), var(--y), 0) scale(1.85); }
        }
        @keyframes egoDotFade {
          0% { opacity: 0; }
          12% { opacity: 1; }
          78% { opacity: 1; }
          100% { opacity: 0; }
        }
      \`;
      shadow.appendChild(style);
      const layer = document.createElement('div');
      shadow.appendChild(layer);
      host.__egoLayer = layer;
      (document.documentElement || document.body).appendChild(host);
    }
    const layer = host.__egoLayer;
    if (!layer) return;
    layer.textContent = '';
    const ring = document.createElement('div');
    ring.className = 'ego-ring';
    ring.style.setProperty('--x', data.x + 'px');
    ring.style.setProperty('--y', data.y + 'px');
    const dot = document.createElement('div');
    dot.className = 'ego-dot';
    dot.style.setProperty('--x', data.x + 'px');
    dot.style.setProperty('--y', data.y + 'px');
    layer.append(ring, dot);
    if (data.label) {
      const tag = document.createElement('div');
      tag.className = 'ego-tag';
      tag.style.setProperty('--x', data.x + 'px');
      tag.style.setProperty('--y', data.y + 'px');
      tag.textContent = data.label;
      layer.appendChild(tag);
    }
    clearTimeout(host.__egoTimer);
    host.__egoTimer = setTimeout(() => { layer.textContent = ''; }, 1600);
  })();`;
  try { await page.view.webContents.executeJavaScript(script, false); } catch {}
}

async function newPage(space, input = 'about:blank', focus = true) {
  if (space.pages.size >= 20) throw failure('Task page limit reached', 'EGO_OPERATION_FAILED');
  const url = validUrl(input);
  const view = new WebContentsView({
    webPreferences: {
      session: space.session,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  window.contentView.addChildView(view);
  view.webContents.debugger.attach('1.3');
  const { targetInfo } = await view.webContents.debugger.sendCommand('Target.getTargetInfo');
  const page = {
    view,
    targetId: targetInfo.targetId,
    space,
    savedUrl: url,
    favicon: '',
    childTargets: new Map(),
    openDialog: undefined,
    error: null,
  };
  permissionPrompts.track(
    view.webContents,
    reason => {
      space.pendingPermissionReasons.push(reason || 'permission_prompt');
      if (space.ownership === 'user') { update(); return; }
      const previousOwnership = space.ownership;
      space.ownership = 'user';
      try { update(); writeState(); } catch (error) {
        space.ownership = previousOwnership;
        space.pendingPermissionReasons.pop();
        try { update(); } catch {}
        throw error;
      }
    },
    reason => {
      const idx = space.pendingPermissionReasons.indexOf(reason || 'permission_prompt');
      if (idx >= 0) space.pendingPermissionReasons.splice(idx, 1);
      else if (space.pendingPermissionReasons.length > 0) space.pendingPermissionReasons.shift();
      update();
    },
  );
  space.pages.set(page.targetId, page);
  targets.set(page.targetId, page);
  view.webContents.debugger.on('message', (_event, method, params, sessionId) => {
    if (method === 'Target.attachedToTarget') page.childTargets.set(params.sessionId, { targetInfo: params.targetInfo });
    if (method === 'Target.detachedFromTarget') page.childTargets.delete(params.sessionId);
    if (method === 'Page.frameNavigated' && !params.frame?.parentId) page.mainFrameId = params.frame.id;
    if (method === 'Page.javascriptDialogOpening' && !sessionId) page.openDialog = { ...params };
    if (method === 'Page.javascriptDialogClosed' && !sessionId) page.openDialog = undefined;
    if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress') return; // emitted from the scoped Electron download handler
    emit(page, method, params, sessionId);
  });
  view.webContents.on('page-title-updated', update);
  view.webContents.on('page-favicon-updated', (_event, favicons) => {
    const candidate = Array.isArray(favicons) ? favicons.find(item => /^https?:|^data:image\//i.test(item)) : '';
    if (candidate && candidate !== page.favicon) { page.favicon = candidate; update(); }
  });
  view.webContents.on('did-start-loading', update);
  view.webContents.on('did-stop-loading', update);
  view.webContents.on('did-start-navigation', (_event, _url, _inPlace, main) => {
    if (main) { page.error = null; page.favicon = ''; page.openDialog = undefined; update(); }
  });
  view.webContents.on('did-navigate', (_event, destination) => { page.savedUrl = destination; page.openDialog = undefined; update(); writeState(); });
  view.webContents.on('did-navigate-in-page', (_event, destination, main) => { if (main) page.savedUrl = destination; update(); writeState(); });
  view.webContents.on('did-fail-load', (_event, code, description, _url, main) => { if (main && code !== -3) { page.error = description; update(); } });
  view.webContents.on('render-process-gone', () => { page.openDialog = undefined; });
  view.webContents.on('found-in-page', (_event, result) => {
    if (spaces.get(activeSpaceId)?.activeTarget !== page.targetId) return;
    findState.activeMatchOrdinal = result.activeMatchOrdinal ?? 0;
    findState.matches = result.matches ?? 0;
    update();
  });
  view.webContents.on('will-navigate', (event, destination) => { try { validUrl(destination); } catch { event.preventDefault(); } });
  view.webContents.setWindowOpenHandler(({ url: destination }) => {
    try { validUrl(destination); void newPage(space, destination).catch(() => {}); } catch {}
    return { action: 'deny' };
  });
  view.webContents.on('before-input-event', (event, input) => handlePageShortcut(event, input, space, page));
  if (focus) select(space, page);
  void view.webContents.loadURL(url).catch(() => {});
  return page;
}

async function newSpace(name, ownership = 'agent', id) {
  if (typeof name !== 'string' || !name.trim() || name.length > 160) throw failure('Invalid task-space name', 'EGO_INVALID_ARGUMENT');
  if (spaces.size >= 16) throw failure('Task-space limit reached', 'EGO_OPERATION_FAILED');
  const space = {
    id: id ?? nextSpace++,
    name: name.trim(),
    createdBy: ownership === 'user' ? 'user' : 'agent',
    ownership,
    taskStatus: ownership === 'user' ? 'manual' : 'idle',
    pendingPermissionReasons: [],
    pages: new Map(),
  };
  nextSpace = Math.max(nextSpace, space.id + 1);
  space.session = session.fromPartition(`persist:ego-linux-space-${space.id}`);
  configureSession(space.session, space);
  spaces.set(space.id, space);
  return space;
}

function closePage(page) {
  permissionPrompts.forget(page.view.webContents);
  page.openDialog = undefined;
  window.contentView.removeChildView(page.view);
  page.space.pages.delete(page.targetId);
  targets.delete(page.targetId);
  page.view.webContents.close();
  for (const client of clients) client.roots.delete(page.targetId);
  if (page.space.activeTarget === page.targetId) page.space.activeTarget = page.space.pages.keys().next().value;
  update();
  writeState();
}

function pageFor(space, targetId) {
  const page = space.pages.get(targetId ?? space.activeTarget);
  if (!page) throw failure('Page is not in this task space', 'EGO_WEB_CONTENTS_UNAVAILABLE');
  return page;
}

function childTargetFor(space, targetId, sessionId) {
  for (const page of space.pages.values()) {
    for (const [nativeSession, child] of page.childTargets) {
      if ((targetId && child.targetInfo?.targetId === targetId) || (sessionId && nativeSession === sessionId)) {
        return { page, nativeSession, targetInfo: child.targetInfo };
      }
    }
  }
}

async function cdp(client, space, packet, spaceId) {
  await guard(space, false, spaceId);
  const { id, method, params = {}, sessionId } = packet;
  try {
    let page, nativeSession;
    if (sessionId) {
      const target = [...client.roots].find(([, value]) => value === sessionId)?.[0];
      if (target) page = pageFor(space, target);
      else {
        page = [...space.pages.values()].find(p => p.childTargets.has(sessionId) && client.roots.has(p.targetId));
        if (!page) throw failure('Session is not in this task space', 'EGO_WEB_CONTENTS_UNAVAILABLE');
        nativeSession = sessionId;
      }
    }
    let result;
    if (method === 'Target.getTargets') {
      result = {
        targetInfos: [...space.pages.values()].flatMap(p => [
          { targetId: p.targetId, type: 'page', title: p.view.webContents.getTitle(), url: p.view.webContents.getURL(), attached: true },
          ...[...p.childTargets.values()].filter(child => child.targetInfo?.type === 'iframe').map(child => ({ ...child.targetInfo, attached: true })),
        ]),
      };
    } else if (method === 'Target.getTargetInfo') {
      const child = childTargetFor(space, params.targetId, params.targetId ? undefined : nativeSession);
      if (child?.targetInfo?.type === 'iframe') result = { targetInfo: { ...child.targetInfo, attached: true } };
      else {
        const target = pageFor(space, params.targetId ?? page?.targetId);
        result = { targetInfo: { targetId: target.targetId, type: 'page', title: target.view.webContents.getTitle(), url: target.view.webContents.getURL(), attached: true } };
      }
    } else if (method === 'Target.attachToTarget') {
      const child = childTargetFor(space, params.targetId);
      if (child?.targetInfo?.type === 'iframe') {
        if (!client.roots.has(child.page.targetId)) throw failure('Attach the owning Page first', 'EGO_WEB_CONTENTS_UNAVAILABLE');
        result = { sessionId: child.nativeSession };
      } else {
        const target = pageFor(space, params.targetId);
        let attached = client.roots.get(target.targetId);
        if (!attached) { attached = `ego-linux-${randomUUID()}`; client.roots.set(target.targetId, attached); }
        result = { sessionId: attached };
      }
    } else if (method === 'Target.detachFromTarget') {
      const target = [...client.roots].find(([, value]) => value === params.sessionId)?.[0];
      if (target) client.roots.delete(target);
      // Native child sessions belong to the shared host debugger. A client
      // detaches locally without destroying a session used by another client.
      else {
        const child = childTargetFor(space, undefined, params.sessionId);
        if (!child || !client.roots.has(child.page.targetId)) throw failure('Unknown target session');
      }
      result = {};
    } else if (method === 'Target.activateTarget') {
      const target = pageFor(space, params.targetId); select(space, target); target.view.webContents.focus(); result = {};
    } else if (method === 'Target.closeTarget') {
      closePage(pageFor(space, params.targetId)); result = { success: true };
    } else if (method === 'Target.createTarget') {
      if (params.browserContextId) throw failure('External browser contexts are unavailable', 'EGO_INVALID_ARGUMENT');
      result = { targetId: (await newPage(space, params.url ?? 'about:blank')).targetId };
    } else if (method === 'Target.setDiscoverTargets') result = {};
    else if (method === 'Browser.getVersion') {
      result = {
        protocolVersion: '1.3',
        product: `Chrome/${process.versions.chrome}`,
        revision: `ego-linux-desktop-host-${HOST_VERSION}`,
        userAgent: pageFor(space).view.webContents.getUserAgent(),
        jsVersion: process.versions.v8,
      };
    } else if (method.startsWith('Browser.') || (method.startsWith('Target.') && !['Target.setAutoAttach', 'Target.autoAttachRelated'].includes(method))) {
      throw failure('Browser-wide operation is outside this task space', 'EGO_INVALID_ARGUMENT');
    } else if (method.startsWith('egoAutomated.')) {
      result = {}; // stock Chromium has no custom Ego engine domain
    } else {
      page ??= pageFor(space);
      if (method === 'Page.enable' && !nativeSession && page.openDialog) {
        // Chromium blocks Page.enable while a JS dialog is open; answer immediately
        // and replay the open dialog so the next CLI invocation can handle it.
        result = {};
        const replaySession = sessionId || client.roots.get(page.targetId);
        const dialogParams = { ...page.openDialog };
        queueMicrotask(() => {
          if (replaySession && client.roots.has(page.targetId)) {
            send(client, { kind: 'cdp', message: { method: 'Page.javascriptDialogOpening', params: dialogParams, sessionId: replaySession } });
          }
        });
      } else if (method === 'Page.setDownloadBehavior') {
        if (params.behavior === 'default') page.downloadDirectory = undefined;
        else if (params.behavior === 'allowAndName' || params.behavior === 'allow') {
          if (typeof params.downloadPath !== 'string' || !path.isAbsolute(params.downloadPath)) throw failure('Absolute download directory required', 'EGO_INVALID_ARGUMENT');
          page.downloadDirectory = params.downloadPath;
        } else throw failure('Unsupported download behavior', 'EGO_INVALID_ARGUMENT');
        result = {};
      } else {
        if (method === 'Page.navigate') validUrl(params.url);
        result = await page.view.webContents.debugger.sendCommand(method, params, nativeSession);
        if (method === 'Page.handleJavaScriptDialog' && !nativeSession) page.openDialog = undefined;
      }
    }
    return { id, result, ...(sessionId ? { sessionId } : {}) };
  } catch (error) {
    if (error.error_code === 'EGO_TASK_SPACE_USER_IN_CONTROL') throw error;
    return { id, error: { code: -32000, message: String(error.message).slice(0, 500) }, ...(sessionId ? { sessionId } : {}) };
  }
}

async function rpc(client, request) {
  const args = request.args ?? [];
  const space = spaces.get(request.spaceId);
  if (space && client.spaceId !== space.id) { client.spaceId = space.id; update(); }
  if (request.method === 'getBrowserVersion') {
    return { currentVersion: HOST_VERSION, updateAvailable: false, host: 'Linux SDK-compatible reference host', sdkVersion: SDK_VERSION, browserInstanceId };
  }
  if (request.method === 'listProfiles') return { profiles: [{ id: 'Default', name: 'Linux session', isDefault: true }] };
  if (request.method === 'listTaskSpaces') return { taskSpaces: [...spaces.values()].map(descriptor) };
  if (request.method === 'createTaskSpace') {
    await desktopState();
    if (desktopHuman) throw failure('manual_takeover', 'EGO_TASK_SPACE_USER_IN_CONTROL');
    if (args.length < 1 || args.length > 2 || typeof args[0] !== 'string' || !args[0].trim()) {
      throw failure('Task-space name must be a non-empty string', 'EGO_INVALID_ARGUMENT');
    }
    if (args[1] !== undefined && typeof args[1] !== 'string') throw failure('Profile id must be a string', 'EGO_INVALID_ARGUMENT');
    if (args[1] && !['Default', 'default'].includes(args[1])) throw failure('Profile not found', 'EGO_PROFILE_NOT_FOUND');
    const created = await newSpace(args[0]);
    client.spaceId = created.id;
    await newPage(created);
    writeState();
    return descriptor(created);
  }
  if (request.method === 'claimTaskSpace') {
    if (args.length < 1 || args.length > 2 || !Number.isSafeInteger(args[0])) throw failure('Task-space id must be an integer', 'EGO_INVALID_ARGUMENT');
    if (args[1] !== undefined && typeof args[1] !== 'string') throw failure('Task-space name must be a string', 'EGO_INVALID_ARGUMENT');
    const claimed = spaces.get(args[0]);
    await guard(claimed, true, args[0]);
    claimed.ownership = 'agent';
    claimed.taskStatus = 'idle';
    if (args[1] && args[1].trim()) claimed.name = args[1].trim().slice(0, 160);
    select(claimed);
    writeState();
    return descriptor(claimed);
  }
  if (request.method === 'cdp') return cdp(client, space, args[0], request.spaceId);
  if (request.method === 'takeOverTaskSpace') {
    await guard(space, true, request.spaceId);
    space.ownership = 'agent';
    space.taskStatus = 'idle';
    update();
    writeState();
    return descriptor(space);
  }
  await guard(space, false, request.spaceId);
  if (request.method === 'createTab') {
    if (typeof args[0] !== 'string') throw failure('Tab URL must be a string', 'EGO_INVALID_ARGUMENT');
    const page = await newPage(space, args[0]);
    writeState();
    return { targetId: page.targetId };
  }
  if (request.method === 'listTabs') {
    return {
      tabs: [...space.pages.values()].map((p, index) => ({
        index,
        targetId: p.targetId,
        title: p.view.webContents.getTitle(),
        url: p.view.webContents.getURL(),
        active: p.targetId === space.activeTarget,
      })),
    };
  }
  if (request.method === 'snapshot') {
    const options = args[0] && typeof args[0] === 'object' ? args[0] : {};
    const targetId = typeof options.targetId === 'string' && options.targetId ? options.targetId : request.targetId;
    return captureSnapshot(pageFor(space, targetId), options, () => guard(space, false, request.spaceId));
  }
  if (request.method === 'handOffTaskSpace') { space.ownership = 'user'; space.taskStatus = 'awaiting_user'; update(); writeState(); return `${space.id} has been handed off to the user.`; }
  if (request.method === 'completeTaskSpace') { space.ownership = 'user'; space.taskStatus = 'completed'; update(); writeState(); return `${space.id} task space completed.`; }
  if (request.method === 'closeTaskSpace') {
    for (const page of [...space.pages.values()]) closePage(page);
    spaces.delete(space.id);
    activeSpaceId = spaces.keys().next().value;
    update();
    writeState();
    return `${space.id} task space closed.`;
  }
  if (request.method === 'setAgentTaskState') {
    if (typeof args[0] !== 'string') throw failure('Task state must be a string', 'EGO_INVALID_ARGUMENT');
    space.action = args[0].replace(/[\u0000-\u001f]/g, ' ').slice(0, 160);
    update();
    return `${space.id} state updated.`;
  }
  if (request.method === 'animationHighlightMouseToPosition') {
    if (args.length < 2 || typeof args[0] !== 'number' || !Number.isFinite(args[0]) || typeof args[1] !== 'number' || !Number.isFinite(args[1])) {
      throw failure('Highlight coordinates must be finite numbers', 'EGO_INVALID_ARGUMENT');
    }
    const page = pageFor(space, request.targetId);
    void highlightMouse(page, args[0], args[1], space.action);
    return `${space.id} mouse highlight shown.`;
  }
  if (request.method === 'clipboard.begin') {
    if (clipboardTransaction) throw failure('Another clipboard transaction is active', 'EGO_OPERATION_FAILED');
    const formats = clipboard.availableFormats();
    if (formats.some(format => !/^(text\/(plain(?:;.*)?|html|rtf|bookmark)|image\/(png|jpeg|bmp)|UTF8_STRING|STRING|TEXT|TARGETS|TIMESTAMP|SAVE_TARGETS|COMPOUND_TEXT|public\.utf8-plain-text|public\.html|public\.rtf|public\.png|public\.tiff|NSStringPboardType)$/i.test(format))) {
      throw failure('Clipboard contains an unsupported format; use insertText to preserve it', 'EGO_OPERATION_FAILED');
    }
    const previous = { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF() };
    const image = clipboard.readImage();
    if (!image.isEmpty()) previous.image = image;
    const input = typeof args[0] === 'string' ? { text: args[0] } : args[0];
    if (!input || typeof input.text !== 'string' || input.text.length > 2_000_000) throw failure('Invalid clipboard input', 'EGO_INVALID_ARGUMENT');
    clipboard.write({ text: input.text, ...(typeof input.html === 'string' ? { html: input.html } : {}) });
    const published = clipboard.availableFormats().map(format => [format, clipboard.readBuffer(format)]);
    clipboardTransaction = { id: randomUUID(), client, previous, published };
    return { id: clipboardTransaction.id };
  }
  if (request.method === 'clipboard.finish') return restoreClipboard(client, args[0]);
  throw failure('Unknown native host operation', 'EGO_INVALID_ARGUMENT');
}

function restoreClipboard(client, id) {
  const tx = clipboardTransaction;
  if (!tx || tx.client !== client || tx.id !== id) throw failure('Clipboard transaction not found', 'EGO_INVALID_ARGUMENT');
  clipboardTransaction = undefined;
  const formats = clipboard.availableFormats();
  if (formats.length !== tx.published.length || tx.published.some(([name, data]) => !clipboard.readBuffer(name).equals(data))) return 'changed';
  clipboard.clear();
  clipboard.write(tx.previous);
  return 'restored';
}

function send(client, value) { if (!client.socket.destroyed) client.socket.write(JSON.stringify(value) + '\n'); }

function connect(socket) {
  if (clients.size >= 32) { socket.destroy(); return; }
  const client = { socket, roots: new Map() };
  clients.add(client);
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 8 * 1024 * 1024) { socket.destroy(); return; }
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let request;
      try {
        request = JSON.parse(line);
        if (!Number.isSafeInteger(request.id) || typeof request.method !== 'string' || !Array.isArray(request.args ?? [])) throw Error();
      } catch { socket.destroy(); return; }
      void rpc(client, request).then(
        result => send(client, { id: request.id, result }),
        error => send(client, { id: request.id, error: { message: String(error.message).slice(0, 500), error_code: error.error_code ?? 'EGO_OPERATION_FAILED' } }),
      );
    }
  });
  socket.on('error', () => {});
  socket.once('close', () => {
    if (clipboardTransaction?.client === client) restoreClipboard(client, clipboardTransaction.id);
    clients.delete(client);
    update();
  });
}

async function ui(request) {
  const space = spaces.get(activeSpaceId);
  const page = space?.pages.get(space.activeTarget);
  if (request.action === 'state') return uiState();
  if (request.action === 'overview') { overviewOpen = !overviewOpen; update(); if (overviewOpen) void capturePreviews(); return uiState(); }
  if (request.action === 'close-overview') { overviewOpen = false; update(); return uiState(); }
  if (request.action === 'toggle-sidebar') { sidebarCollapsed = !sidebarCollapsed; update(); writeState(); return uiState(); }
  if (request.action === 'set-theme') {
    if (request.value === 'light' || request.value === 'dark') {
      theme = request.value;
      window?.setBackgroundColor(theme === 'dark' ? '#16171b' : '#f5f5f7');
      update();
      writeState();
    }
    return uiState();
  }
  if (request.action === 'dismiss-download') { updateDownloadBanner(null); return uiState(); }
  if (request.action === 'find-open') { findState.open = true; update(); return uiState(); }
  if (request.action === 'find-close') { stopFind(); update(); return uiState(); }
  if (request.action === 'find-query') {
    const query = String(request.value?.text ?? '');
    const forward = request.value?.forward !== false;
    const findNext = Boolean(request.value?.findNext);
    findState.open = true;
    findState.text = query;
    if (!query) {
      findState.activeMatchOrdinal = 0;
      findState.matches = 0;
      if (page && !page.view.webContents.isDestroyed()) page.view.webContents.stopFindInPage('clearSelection');
    } else if (page && !page.view.webContents.isDestroyed()) {
      page.view.webContents.findInPage(query, { forward, findNext });
    }
    update();
    return uiState();
  }
  if (request.action === 'zoom-reset') {
    if (page && !page.view.webContents.isDestroyed()) page.view.webContents.setZoomFactor(1);
    update();
    return uiState();
  }
  if (request.action === 'select-space') { const selected = spaces.get(request.value); if (selected) { overviewOpen = false; select(selected); } }
  else if (request.action === 'rename-space') {
    const target = spaces.get(request.value?.id);
    const nextName = String(request.value?.name ?? '').trim().slice(0, 160);
    if (target && nextName) target.name = nextName;
  } else if (request.action === 'close-space') {
    const target = spaces.get(request.value);
    if (target) {
      for (const item of [...target.pages.values()]) closePage(item);
      spaces.delete(target.id);
      if (!spaces.size) {
        const replacement = await newSpace('My Space', 'user');
        await newPage(replacement);
        activeSpaceId = replacement.id;
      } else if (activeSpaceId === target.id) {
        activeSpaceId = spaces.keys().next().value;
      }
    }
  } else if (request.action === 'select-tab') select(space, pageFor(space, request.value));
  else if (request.action === 'new-space') { overviewOpen = false; const created = await newSpace(String(request.value), 'user'); await newPage(created); }
  else if (request.action === 'new-tab') { if (space) await newPage(space); }
  else if (request.action === 'close-tab') { if (space) closePage(pageFor(space, request.value)); }
  else if (request.action === 'control') {
    if (!desktopHuman && space && space.pendingPermissionReasons.length === 0) {
      space.ownership = space.ownership === 'user' ? 'agent' : 'user';
      space.taskStatus = space.ownership === 'agent' ? 'idle' : 'manual';
    }
  } else if (request.action === 'navigate') {
    const destination = normalizeAddressInput(request.value);
    if (page) void page.view.webContents.loadURL(destination).catch(() => {});
    else if (space) await newPage(space, destination);
  } else if (request.action === 'back' && page?.view.webContents.navigationHistory.canGoBack()) page.view.webContents.navigationHistory.goBack();
  else if (request.action === 'forward' && page?.view.webContents.navigationHistory.canGoForward()) page.view.webContents.navigationHistory.goForward();
  else if (request.action === 'reload' && page) {
    if (page.view.webContents.isLoading()) page.view.webContents.stop();
    else page.view.webContents.reload();
  }
  update();
  writeState();
  return uiState();
}

async function start() {
  await app.whenReady();
  console.info('[ego-linux-host] Electron ready');
  let saved;
  try {
    const info = fs.lstatSync(stateFile);
    if (!info.isSymbolicLink() && info.uid === process.getuid()) saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {}
  if (saved?.theme === 'dark' || saved?.theme === 'light') theme = saved.theme;
  if (typeof saved?.sidebarCollapsed === 'boolean') sidebarCollapsed = saved.sidebarCollapsed;

  window = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 680,
    minHeight: 420,
    title: 'ego lite',
    backgroundColor: theme === 'dark' ? '#16171b' : '#f5f5f7',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(root, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  ipcMain.handle('ego-ui', (event, request) => {
    if (event.sender !== window.webContents || event.senderFrame.url !== new URL('./index.html', import.meta.url).href) throw Error('Untrusted UI sender');
    return ui(request);
  });
  const quit = event => {
    if (quitReady) return;
    event?.preventDefault();
    if (shutdown) return;
    shutdown = (async () => {
      writeState();
      const sessions = [...new Set([...spaces.values()].map(space => space.session))];
      for (const current of sessions) current.flushStorageData();
      await Promise.all(sessions.map(current => current.cookies.flushStore()));
    })().catch(error => console.error('[ego-linux-host] State flush failed:', String(error.message).slice(0, 200))).finally(() => {
      server?.close();
      for (const client of clients) client.socket.destroy();
      try { if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath); } catch {}
      quitReady = true;
      app.quit();
    });
  };
  window.on('resize', layout);
  window.on('close', quit);
  window.on('closed', () => app.quit());
  app.on('before-quit', quit);
  process.once('SIGTERM', () => quit());
  await window.loadFile(path.join(root, 'index.html'));
  if (saved) {
    nextSpace = saved.nextSpace || 1;
    for (const item of (saved.spaces ?? []).slice(0, 16)) {
      const space = await newSpace(item.name, item.ownership, item.id);
      if (['agent', 'user'].includes(item.createdBy)) space.createdBy = item.createdBy;
      if (['idle', 'manual', 'awaiting_user', 'completed'].includes(item.taskStatus)) space.taskStatus = item.taskStatus;
      for (const url of (item.urls ?? []).slice(0, 20)) { try { await newPage(space, url, false); } catch {} }
      space.activeTarget = [...space.pages.keys()][item.activeIndex] ?? space.pages.keys().next().value;
    }
    activeSpaceId = spaces.has(saved.activeSpaceId) ? saved.activeSpaceId : spaces.keys().next().value;
  }
  if (!spaces.size) { const initial = await newSpace('My Space', 'user'); await newPage(initial); }
  if (fs.existsSync(socketPath)) {
    const info = fs.lstatSync(socketPath);
    if (!info.isSocket() || info.uid !== process.getuid()) throw Error('Unsafe bridge socket');
    fs.unlinkSync(socketPath);
  }
  server = net.createServer(connect);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  fs.chmodSync(socketPath, 0o600);
  console.info('[ego-linux-host] Browser bridge ready');
  stateReady = true;
  update();
  writeState();
  const timer = setInterval(() => {
    const before = desktopHuman;
    const held = desktopControlHeld;
    void desktopState().then(() => {
      if (before !== desktopHuman || held !== desktopControlHeld) update();
    }, error => {
      if (error.message.startsWith('Desktop boot has changed')) app.quit();
    });
  }, 500);
  timer.unref();
  const previews = setInterval(() => void capturePreviews(), 2000);
  previews.unref();
  app.on('second-instance', (_event, argv) => {
    window.show();
    window.focus();
    const url = argv.find(value => /^https?:\/\//.test(value));
    const space = spaces.get(activeSpaceId);
    if (url && space) void newPage(space, url).catch(() => {});
  });
}

// Electron waits for the ESM entry point to settle before emitting ready.
// Awaiting start() here waits for an event that module evaluation itself blocks.
if (primary) void start().catch(error => {
  console.error('[ego-linux-host] Browser host startup failed:', String(error.message).slice(0, 500));
  app.exit(1);
});
else app.quit();
