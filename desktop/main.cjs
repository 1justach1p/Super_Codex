'use strict';

// Super Codex desktop shell.
//
// A frameless Electron window around the web UI served by the local Node server. The shell
// finds a running server or starts one (and then owns its lifetime), exposes a small bridge
// to the page (`window.scDesktop`, see shared/desktop.ts) and keeps Chromium configured so
// that MacType can render the text (see chromium-flags.cjs and docs/desktop.md).

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, screen, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { ROOT, IS_WIN, dataHome, serverHome, readJson, writeJson, readSettings, ensureServer, runningServer, probeUrl } = require('./server-control.cjs');
const flags = require('./chromium-flags.cjs');

const HOME = dataHome();
const STATE_FILE = path.join(HOME, 'desktop.json');
const SPLASH = path.join(__dirname, 'splash.html');
const ICON = path.join(__dirname, IS_WIN ? 'icon.ico' : 'icon.png');
const VERSION = readJson(path.join(ROOT, 'package.json'), {}).version || '0.0.0';
const APP_ID = 'com.supercodex.desktop';
const BG = '#111313';
const IS_MAC = process.platform === 'darwin';

// Test hooks: a directory to write self-test results into, and an alternative URL to load.
const SELFTEST_DIR = process.env.SUPER_CODEX_DESKTOP_SELFTEST || '';
const URL_OVERRIDE = process.env.SUPER_CODEX_DESKTOP_URL || '';

/** @type {{bounds?: {x?: number, y?: number, width: number, height: number}, maximized?: boolean, controls?: 'mac'|'native', mactype?: boolean, zoom?: number, allowNotifications?: boolean}} */
let state = readJson(STATE_FILE, {});
if (!state || typeof state !== 'object') state = {};

// ───────────── identity and Chromium switches (must happen before `ready`) ─────────────

app.setName('Super Codex');
// Keep the browser profile next to the rest of the app's data instead of %APPDATA%\Electron.
app.setPath('userData', path.join(HOME, 'desktop-profile'));
if (IS_WIN) app.setAppUserModelId(APP_ID);
const appliedSwitches = flags.applyToElectron(app, state);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** @type {Awaited<ReturnType<typeof ensureServer>> | null} */
let server = null;
let appOrigin = '';
let quitting = false;
let swapping = false;
let starting = false;
/**
 * Closed to the tray with its window let go: the app (and the server behind it) keeps running
 * without a page, which is what takes most of a window's memory.
 */
let parked = false;
let releaseTimer;
/** A window closed to the tray is kept this long (opening it again is instant), then released. */
const RELEASE_AFTER_MS = Math.max(0, Number(process.env.SUPER_CODEX_TRAY_RELEASE_MS ?? 60_000) || 0);
/** Last status shown on the start-up page, replayed when that page (re)loads. */
let shellStatus = { state: 'starting' };

function saveState(patch) {
  state = { ...state, ...patch };
  writeJson(STATE_FILE, state);
}

function settings() {
  return readSettings() || {};
}

/** Window-button style: the server-side setting wins, then what the page last asked for. */
function controlsStyle() {
  if (IS_MAC) return 'mac';
  const s = settings()?.desktop?.controls;
  if (s === 'mac' || s === 'native') return s;
  return state.controls === 'native' ? 'native' : 'mac';
}

let currentControls = 'mac';

function uiLanguage() {
  const s = settings()?.locale;
  const l = String(s && s !== 'auto' ? s : app.getLocale()).toLowerCase();
  return l.startsWith('zh') ? 'zh' : l.startsWith('fr') ? 'fr' : 'en';
}

const TEXT = {
  zh: { cut: '剪切', copy: '复制', paste: '粘贴', selectAll: '全选', copyLink: '复制链接', openLink: '在浏览器中打开链接', inspect: '检查元素', open: '打开 Super Codex', quit: '退出', pickFolder: '选择文件夹', restartServer: '重启服务端' },
  fr: { cut: 'Couper', copy: 'Copier', paste: 'Coller', selectAll: 'Tout sélectionner', copyLink: 'Copier le lien', openLink: 'Ouvrir le lien dans le navigateur', inspect: 'Inspecter', open: 'Ouvrir Super Codex', quit: 'Quitter', pickFolder: 'Choisir un dossier', restartServer: 'Redémarrer le serveur' },
  en: { cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select all', copyLink: 'Copy link', openLink: 'Open link in browser', inspect: 'Inspect element', open: 'Open Super Codex', quit: 'Quit', pickFolder: 'Choose a folder', restartServer: 'Restart the server' },
};
const t = (key) => TEXT[uiLanguage()][key];

// ───────────── URL policy ─────────────

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function isAppUrl(url) {
  return !!appOrigin && originOf(url) === appOrigin;
}

function isApiUrl(url) {
  try {
    return new URL(String(url)).pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

function isSplashUrl(url) {
  try {
    if (!String(url).startsWith('file:')) return false;
    const a = path.resolve(fileURLToPath(String(url).split(/[?#]/)[0]));
    const b = path.resolve(SPLASH);
    return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

function isTrustedFrame(frame) {
  const url = frame?.url || '';
  return isAppUrl(url) || isSplashUrl(url);
}

function openExternalSafe(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (SELFTEST_DIR) selftest.external.push(u.toString());
    else void shell.openExternal(u.toString());
    return true;
  } catch {
    return false;
  }
}

// ───────────── window ─────────────

function initialBounds() {
  const b = state.bounds;
  const fallback = { width: 1200, height: 780 };
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return fallback;
  const width = Math.max(420, Math.round(b.width));
  const height = Math.max(480, Math.round(b.height));
  if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) return { width, height };
  // Only restore the position when the window would still be on a connected display.
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x + width > a.x + 60 && b.x < a.x + a.width - 60 && b.y >= a.y - 10 && b.y < a.y + a.height - 60;
  });
  return visible ? { x: Math.round(b.x), y: Math.round(b.y), width, height } : { width, height };
}

let saveTimer;
function rememberBounds() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    saveState({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
  }, 400);
}

function createWindow(style = controlsStyle()) {
  currentControls = IS_MAC ? 'mac' : style;
  /** @type {Electron.BrowserWindowConstructorOptions} */
  const opts = {
    ...initialBounds(),
    minWidth: 420,
    minHeight: 480,
    show: false,
    backgroundColor: BG,
    title: 'Super Codex',
    icon: ICON,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      additionalArguments: [`--sc-version=${VERSION}`],
    },
  };
  if (IS_MAC) {
    // macOS draws its own traffic lights inside the page's title bar.
    opts.titleBarStyle = 'hiddenInset';
    opts.trafficLightPosition = { x: 14, y: 13 };
  } else if (currentControls === 'native') {
    // OS-drawn caption buttons floating over the page (Window Controls Overlay).
    opts.titleBarStyle = 'hidden';
    opts.titleBarOverlay = { color: BG, symbolColor: '#cfcfcf', height: 40 };
  } else {
    // Fully frameless: the page draws the traffic lights and calls the bridge.
    opts.frame = false;
  }

  const w = new BrowserWindow(opts);
  w.setMenuBarVisibility(false);
  if (IS_WIN) {
    // Pinning the running window to the taskbar must relaunch *this* app, not a bare electron.exe.
    try {
      w.setAppDetails({ appId: APP_ID, appIconPath: ICON, appIconIndex: 0, relaunchCommand: `"${process.execPath}" "${__dirname}"`, relaunchDisplayName: 'Super Codex' });
    } catch {
      /* cosmetic */
    }
  }

  w.once('ready-to-show', () => {
    if (state.maximized) w.maximize();
    w.show();
  });
  w.on('resize', rememberBounds);
  w.on('move', rememberBounds);
  const notifyMax = () => {
    if (!w.isDestroyed()) w.webContents.send('sc:maximize-change', w.isMaximized());
    rememberBounds();
  };
  w.on('maximize', notifyMax);
  w.on('unmaximize', notifyMax);
  w.on('enter-full-screen', notifyMax);
  w.on('leave-full-screen', notifyMax);

  w.on('close', (e) => {
    if (quitting || swapping) return;
    if (!w.isMinimized() && !w.isFullScreen()) saveState({ bounds: w.getNormalBounds(), maximized: w.isMaximized() });
    if (settings()?.desktop?.closeToTray && ensureTray()) {
      e.preventDefault();
      w.hide();
      // Hidden, the page would go on holding its memory for nothing. It is kept for a moment
      // (so that opening the window again right away is instant) and then let go; the server
      // keeps running, a phone stays connected, and the window is rebuilt when it is asked for.
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        if (quitting || w.isDestroyed() || w.isVisible()) return;
        parked = true;
        w.destroy();
      }, RELEASE_AFTER_MS);
    }
  });
  w.on('show', () => clearTimeout(releaseTimer));
  w.on('closed', () => {
    if (win === w) win = null;
  });

  const wc = w.webContents;
  // The window only ever shows the app itself (or the shell's own start-up page).
  // A file the app serves (a picture, a song, a download under /api/) never replaces the app:
  // the window has no back button, so there would be no way out of it.
  wc.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      if (!isApiUrl(url)) void wc.loadURL(url);
    } else openExternalSafe(url);
    return { action: 'deny' };
  });
  const guard = (e, url) => {
    if ((isAppUrl(url) && !isApiUrl(url)) || isSplashUrl(url)) return;
    e.preventDefault();
    if (!isAppUrl(url)) openExternalSafe(url);
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('will-attach-webview', (e) => e.preventDefault());

  wc.on('did-finish-load', () => {
    if (Number.isFinite(state.zoom) && isAppUrl(wc.getURL())) wc.setZoomLevel(state.zoom);
    wc.send('sc:maximize-change', w.isMaximized());
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    // -3 is ERR_ABORTED (a navigation we replaced ourselves).
    if (!isMainFrame || code === -3 || quitting || !isAppUrl(url)) return;
    // The server may only have moved to another port (Remote access): follow it rather than
    // report it stopped.
    void refreshServerUrl().then((moved) => {
      if (w.isDestroyed() || quitting) return;
      if (moved && server) void w.loadURL(`${server.url}/`).catch(() => {});
      else showFailure('stopped', `${desc} (${code})`);
    });
  });
  const crashes = [];
  wc.on('render-process-gone', (_e, details) => {
    if (quitting || details.reason === 'clean-exit') return;
    // Reloaded after a crash, but not in a loop: a page whose renderer cannot run (or cannot
    // even start) would otherwise go on failing a few times a second.
    const now = Date.now();
    while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
    crashes.push(now);
    if (crashes.length > 3) {
      if (!isSplashUrl(wc.getURL())) showFailure('failed', `The window's page stopped ${crashes.length} times in a minute (${details.reason}).`);
      return;
    }
    setTimeout(() => {
      if (!w.isDestroyed()) wc.reload();
    }, 300);
  });

  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const mod = IS_MAC ? input.meta : input.control;
    const key = String(input.key || '').toLowerCase();
    // Match on the character *and* the physical key, so zoom works on AZERTY too (Ctrl+0 there is the "à" key).
    const code = String(input.code || '');
    const isPlus = key === '=' || key === '+' || code === 'NumpadAdd' || code === 'Equal';
    const isMinus = key === '-' || code === 'NumpadSubtract';
    const isZero = key === '0' || code === 'Digit0' || code === 'Numpad0';
    const zoomBy = (delta) => {
      const z = delta === 0 ? 0 : Math.max(-3, Math.min(4, wc.getZoomLevel() + delta));
      wc.setZoomLevel(z);
      saveState({ zoom: z });
    };
    if ((mod && !input.shift && !input.alt && key === 'r') || key === 'f5') {
      e.preventDefault();
      wc.reload();
    } else if (mod && input.shift && key === 'r') {
      e.preventDefault();
      wc.reloadIgnoringCache();
    } else if ((mod && input.shift && key === 'i') || key === 'f12') {
      e.preventDefault();
      wc.toggleDevTools();
    } else if (key === 'f11') {
      e.preventDefault();
      w.setFullScreen(!w.isFullScreen());
    } else if (mod && !input.alt && isPlus) {
      e.preventDefault();
      zoomBy(0.5);
    } else if (mod && !input.alt && isMinus) {
      e.preventDefault();
      zoomBy(-0.5);
    } else if (mod && !input.alt && isZero) {
      e.preventDefault();
      zoomBy(0);
    }
  });

  wc.on('context-menu', (_e, p) => {
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const items = [];
    if (p.linkURL && /^https?:/i.test(p.linkURL)) {
      items.push({ label: t('openLink'), click: () => openExternalSafe(p.linkURL) }, { label: t('copyLink'), click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    }
    if (p.isEditable) {
      items.push({ label: t('cut'), role: 'cut', enabled: p.editFlags.canCut }, { label: t('copy'), role: 'copy', enabled: p.editFlags.canCopy }, { label: t('paste'), role: 'paste', enabled: p.editFlags.canPaste }, { type: 'separator' }, { label: t('selectAll'), role: 'selectAll' });
    } else if (p.selectionText && p.selectionText.trim()) {
      items.push({ label: t('copy'), role: 'copy' }, { type: 'separator' }, { label: t('selectAll'), role: 'selectAll' });
    }
    if (wc.isDevToolsOpened()) {
      if (items.length) items.push({ type: 'separator' });
      items.push({ label: t('inspect'), click: () => wc.inspectElement(p.x, p.y) });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: w });
  });

  return w;
}

/** Replace the window (used when the window-button style changes, which is a creation-time option). */
function recreateWindow(style) {
  if (!win || win.isDestroyed()) return;
  const old = win;
  const url = old.webContents.getURL();
  saveState({ bounds: old.getNormalBounds(), maximized: old.isMaximized() });
  swapping = true;
  win = createWindow(style);
  void win.loadURL(url || SPLASH_URL());
  win.once('show', () => {
    old.destroy();
    swapping = false;
    // Asked for again while this swap was under way: apply the last request now.
    const again = pendingControls;
    pendingControls = null;
    if (again && again !== currentControls) recreateWindow(again);
  });
}

/** A window-button style asked for while a swap was under way. */
let pendingControls = null;

function SPLASH_URL() {
  return pathToFileURL(SPLASH).toString();
}

function sendShellStatus(status) {
  shellStatus = status;
  if (win && !win.isDestroyed() && isSplashUrl(win.webContents.getURL())) win.webContents.send('sc:shell-status', status);
}

function showFailure(kind, message, log) {
  shellStatus = { state: kind, message, log: log ?? (server ? server.logTail() : '') };
  // A server that comes back (or another one for this data) is picked up without a click.
  watchForServer();
  if (!win || win.isDestroyed()) {
    // Sitting in the tray without a window: something the user has to know about brings one back.
    if (!parked || quitting) return;
    parked = false;
    win = createWindow();
    void win.loadFile(SPLASH);
    return;
  }
  if (isSplashUrl(win.webContents.getURL())) win.webContents.send('sc:shell-status', shellStatus);
  else void win.loadFile(SPLASH);
}

/** Bring the window to the front, building it again when it was let go while in the tray. */
function showWindow() {
  if (quitting) return;
  if (!win || win.isDestroyed()) {
    parked = false;
    win = createWindow();
    const url = URL_OVERRIDE || (server ? `${server.url}/` : '');
    if (url) void win.loadURL(url);
    else void win.loadFile(SPLASH).then(() => start());
    return;
  }
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
}

function ensureTray() {
  if (tray) return tray;
  try {
    tray = new Tray(nativeImage.createFromPath(ICON));
    tray.setToolTip('Super Codex');
    const show = () => showWindow();
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t('open'), click: show },
        { label: t('restartServer'), click: () => void restartFromMenu() },
        { type: 'separator' },
        {
          label: t('quit'),
          click: () => {
            quitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', show);
  } catch {
    tray = null;
  }
  return tray;
}

// ───────────── server ─────────────

/** `back`: the app page to show once the server is up (after a restart), instead of the start page. */
async function start(back = '') {
  if (starting) return;
  starting = true;
  stopWatching();
  sendShellStatus({ state: restarting ? 'restarting' : 'starting' });
  try {
    if (URL_OVERRIDE) {
      appOrigin = originOf(URL_OVERRIDE);
      await win.loadURL(URL_OVERRIDE);
    } else {
      if (server && server.owned && !server.exited) {
        // The server this shell started is still running (the page failed to load, say): it is
        // not replaced — a second one would share its data — at most it has moved to another port.
        await refreshServerUrl();
        if (!(await probeUrl(server.url, 3000))) {
          // Running but not answering: stopped first, then started again below.
          const hung = server;
          server = null;
          await hung.stop();
        }
      }
      if (!server || !server.owned || server.exited) {
        const s = await ensureServer({ args: serverArgs() });
        server = s;
        appOrigin = originOf(s.url);
        s.onExit((code) => {
          // Only the server the window is on right now; one that was replaced says nothing.
          if (quitting || server !== s) return;
          const tail = s.logTail();
          server = null;
          showFailure('stopped', `exit code ${code}`, tail);
        });
      }
      watchServerFile();
      sendShellStatus({ state: 'connecting' });
      if (win && !win.isDestroyed()) await win.loadURL(samePageAt(back, server.url));
    }
    // Once: the self-test restarts the server itself, which comes through here again.
    if (SELFTEST_DIR && !selftest.started) {
      selftest.started = true;
      void runSelfTest();
    }
  } catch (e) {
    showFailure('failed', String((e && e.message) || e), e && e.logTail);
    if (SELFTEST_DIR && !selftest.started) {
      selftest.started = true;
      void selfTestFailure(e);
    }
  } finally {
    starting = false;
  }
}

function serverArgs() {
  return SELFTEST_DIR ? selftestServerArgs() : [];
}

/** `page` (an app URL, possibly at an old address) at `base`; the start page when there is none. */
function samePageAt(page, base) {
  if (!page) return `${base}/`;
  try {
    const u = new URL(page);
    return `${base}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return `${base}/`;
  }
}

let restarting = false;

/**
 * Stop the server this shell started and start it again — rebuilt first when its sources or the
 * web UI's changed — then show the page that was open. Running turns are interrupted (the server
 * saves its state first), as when the app is closed. A server someone else started (a terminal,
 * another launcher) is not ours to stop.
 * @returns {Promise<{ok: boolean, reason?: 'external' | 'override' | 'busy'}>}
 */
async function restartServer() {
  if (URL_OVERRIDE) return { ok: false, reason: 'override' };
  if (restarting || starting) return { ok: false, reason: 'busy' };
  if (server && !server.owned) return { ok: false, reason: 'external' };
  restarting = true;
  try {
    const page = win && !win.isDestroyed() ? win.webContents.getURL() : '';
    const back = isAppUrl(page) ? page : '';
    shellStatus = { state: 'restarting' };
    if (win && !win.isDestroyed() && !isSplashUrl(page)) await win.loadFile(SPLASH).catch(() => {});
    const old = server;
    // Its exit is expected: cleared first, so it does not bring up the "stopped" page.
    server = null;
    if (old && old.owned && !old.exited) await old.stop();
    await start(back);
    return { ok: true };
  } finally {
    restarting = false;
  }
}

/**
 * While the window says the server stopped, look every couple of seconds for one that answers
 * for this data directory (restarted from a terminal, say) and go back to the app when there is.
 */
let watchTimer;
function watchForServer() {
  stopWatching();
  if (URL_OVERRIDE || quitting) return;
  const home = serverHome(serverArgs());
  let looking = false;
  watchTimer = setInterval(async () => {
    if (looking || quitting || starting || restarting) return;
    if (shellStatus.state !== 'stopped' && shellStatus.state !== 'failed') return stopWatching();
    looking = true;
    try {
      if ((await runningServer(home)) && (shellStatus.state === 'stopped' || shellStatus.state === 'failed')) {
        stopWatching();
        void start();
      }
    } finally {
      looking = false;
    }
  }, 2000);
}

function stopWatching() {
  clearInterval(watchTimer);
  watchTimer = undefined;
}

/** For the tray and the app's menu: restart, and say why when that is not possible. */
async function restartFromMenu() {
  const r = await restartServer();
  if (r.ok || r.reason === 'busy') return;
  const lang = uiLanguage();
  const message =
    r.reason === 'external'
      ? { zh: '这个服务端不是由桌面版启动的（例如在终端里运行的），请在启动它的地方重启。', fr: 'Ce serveur n’a pas été démarré par l’application (dans un terminal, par exemple) : redémarrez-le là où il a été lancé.', en: 'This server was not started by the desktop app (it runs in a terminal, say): restart it where it was started.' }[lang]
      : { zh: '窗口连接的是 SUPER_CODEX_DESKTOP_URL 指定的地址，桌面版无法重启它。', fr: 'La fenêtre affiche l’adresse donnée par SUPER_CODEX_DESKTOP_URL : l’application ne peut pas la redémarrer.', en: 'The window shows the address given by SUPER_CODEX_DESKTOP_URL: the app cannot restart it.' }[lang];
  void dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, { type: 'info', message, buttons: ['OK'] });
}

/**
 * Take the server's address from its server.json again. It changes when the port is changed
 * under Remote access: the server listens on the new port and gives up the old one. Resolves
 * to true when the address moved (and `server.url` / `appOrigin` now point at the new one).
 */
async function refreshServerUrl() {
  const s = server;
  if (!s) return false;
  const info = await runningServer(serverHome(serverArgs()));
  // Another process's file (the server we use is not the one holding the data directory).
  if (!info || server !== s || (s.pid && info.pid !== s.pid) || info.url === s.url) return false;
  s.url = info.url;
  s.port = info.port;
  appOrigin = originOf(info.url);
  return true;
}

/** Follows the server to its new port while the window shows the app at the old one. */
let serverFileWatcher = null;
let serverFileTimer;
function watchServerFile() {
  if (serverFileWatcher) return;
  const home = serverHome(serverArgs());
  try {
    // The folder, not the file: the server replaces server.json (write + rename), which a watch
    // on the file itself would not survive.
    serverFileWatcher = fs.watch(home, { persistent: false }, (_event, name) => {
      if (name && String(name) !== 'server.json') return;
      clearTimeout(serverFileTimer);
      serverFileTimer = setTimeout(() => void followServer(), 300);
    });
    serverFileWatcher.on('error', () => {});
  } catch {
    /* no folder to watch: a failed page load still finds the new port (did-fail-load) */
  }
}

async function followServer() {
  const before = appOrigin;
  if (quitting || !(await refreshServerUrl()) || !win || win.isDestroyed() || !server) return;
  const current = win.webContents.getURL();
  if (originOf(current) !== before) return;
  // The same page at the new address.
  let next = `${server.url}/`;
  try {
    const u = new URL(current);
    next = `${server.url}${u.pathname}${u.search}${u.hash}`;
  } catch {
    /* the start page then */
  }
  void win.loadURL(next).catch(() => {});
}

let serverStopped = false;
async function stopServer() {
  if (serverStopped) return;
  serverStopped = true;
  const s = server;
  server = null;
  if (s && s.owned) await s.stop();
}

// ───────────── bridge (window.scDesktop) ─────────────

function senderWindow(e) {
  return BrowserWindow.fromWebContents(e.sender);
}

/** The window of a message from the app or its splash page; null for any other page. */
function trustedWindow(e) {
  return isTrustedFrame(e.senderFrame) ? senderWindow(e) : null;
}

ipcMain.on('sc:minimize', (e) => trustedWindow(e)?.minimize());
ipcMain.on('sc:toggle-maximize', (e) => {
  const w = trustedWindow(e);
  if (!w) return;
  if (w.isFullScreen()) w.setFullScreen(false);
  else if (w.isMaximized()) w.unmaximize();
  else w.maximize();
});
ipcMain.on('sc:close', (e) => trustedWindow(e)?.close());
ipcMain.handle('sc:is-maximized', (e) => !!trustedWindow(e)?.isMaximized());
ipcMain.handle('sc:restart-server', (e) => (isTrustedFrame(e.senderFrame) ? restartServer() : { ok: false, reason: 'untrusted' }));
// Whether "Restart the server" can do anything here: only for the server this shell started.
ipcMain.handle('sc:server-info', (e) => (isTrustedFrame(e.senderFrame) ? { owned: !!(server && server.owned), override: !!URL_OVERRIDE } : null));

ipcMain.handle('sc:pick-folder', async (e, defaultPath) => {
  if (!isTrustedFrame(e.senderFrame)) return null;
  if (SELFTEST_DIR) return selftest.pickFolderResult;
  const w = senderWindow(e);
  const options = {
    title: t('pickFolder'),
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: typeof defaultPath === 'string' && defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
  };
  const r = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options);
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

ipcMain.on('sc:open-external', (e, url) => {
  if (isTrustedFrame(e.senderFrame)) openExternalSafe(url);
});

ipcMain.on('sc:show-in-folder', (e, target) => {
  if (!isTrustedFrame(e.senderFrame) || typeof target !== 'string' || !target) return;
  const p = path.resolve(target);
  if (!fs.existsSync(p)) return;
  if (SELFTEST_DIR) selftest.shown.push(p);
  else shell.showItemInFolder(p);
});

/**
 * Kinds of file the system would run rather than show (programs, scripts, shortcuts, installers):
 * a page never opens these, whoever wrote the link it was clicked from.
 */
const RUNNABLE = /\.(exe|com|bat|cmd|msi|msp|msix|appx|appinstaller|ps1|psm1|psd1|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|hta|scr|pif|cpl|lnk|url|website|reg|inf|jar|py|pyw|pyz|rb|pl|php|sh|bash|command|tool|app|appref-ms|application|gadget|msc|scf|settingcontent-ms|library-ms|search-ms|xll|xlam|ppam|docm|xlsm|pptm|dll|sys|drv|ocx|iso|img|vhd|vhdx)$/i;

ipcMain.handle('sc:open-path', async (e, target) => {
  if (!isTrustedFrame(e.senderFrame) || typeof target !== 'string' || !target || /^\s*[\\/]{2}/.test(target)) return 'refused';
  const p = path.resolve(target);
  if (RUNNABLE.test(p)) return 'runnable';
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return 'missing';
  }
  if (!st.isFile()) return 'refused';
  if (SELFTEST_DIR) {
    selftest.opened.push(p);
    return '';
  }
  // '' when it opened, else the system's reason.
  return shell.openPath(p);
});

ipcMain.on('sc:set-controls', (e, style) => {
  if (!isTrustedFrame(e.senderFrame) || IS_MAC) return;
  const next = style === 'native' ? 'native' : 'mac';
  if (state.controls !== next) saveState({ controls: next });
  // The frame is fixed when a window is created, so switching styles swaps the window. The
  // page's call is authoritative: the server writes the same choice to settings.json a little
  // later (debounced), so reading that file here would still see the old value.
  // During a swap the window being replaced is still on screen and can ask again: swapping
  // the new window before it has shown would leave the old one behind for good.
  if (swapping) pendingControls = next;
  else if (next !== currentControls) recreateWindow(next);
});

// Start-up page only.
ipcMain.on('sc:shell-ready', (e) => {
  if (isSplashUrl(e.senderFrame?.url || '')) e.sender.send('sc:shell-status', shellStatus);
});
ipcMain.on('sc:shell-retry', (e) => {
  if (isSplashUrl(e.senderFrame?.url || '')) void start();
});
ipcMain.on('sc:shell-quit', (e) => {
  if (!isSplashUrl(e.senderFrame?.url || '')) return;
  quitting = true;
  app.quit();
});
ipcMain.on('sc:shell-open-log', (e) => {
  if (!isSplashUrl(e.senderFrame?.url || '')) return;
  const file = path.join(HOME, 'logs', 'server.log');
  if (fs.existsSync(file)) void shell.openPath(file);
});

// ───────────── self-test (SUPER_CODEX_DESKTOP_SELFTEST=<dir>) ─────────────

const selftest = { external: [], shown: [], opened: [], secondInstance: 0, pickFolderResult: path.join(ROOT, 'desktop') };

/** Extra server arguments for the self-test (JSON array), e.g. to exercise the error page. */
function selftestServerArgs() {
  try {
    const v = JSON.parse(process.env.SUPER_CODEX_DESKTOP_SELFTEST_SERVER_ARGS || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function processList() {
  return app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, name: m.name || m.serviceName || '', sandboxed: m.sandboxed, integrity: m.integrityLevel }));
}

async function capture(file) {
  const image = await win.webContents.capturePage();
  fs.mkdirSync(SELFTEST_DIR, { recursive: true });
  fs.writeFileSync(path.join(SELFTEST_DIR, file), image.toPNG());
  return image.getSize();
}

async function selfTestFailure(e) {
  const out = { ok: false, failurePath: true, error: String((e && e.message) || e), logTail: String((e && e.logTail) || '').slice(-1500), switches: appliedSwitches };
  try {
    await wait(1500);
    out.splashUrl = win.webContents.getURL();
    out.splashState = await win.webContents.executeJavaScript('document.body.className + " | " + document.getElementById("status").textContent + " | " + document.getElementById("message").textContent', true);
    out.logShown = (await win.webContents.executeJavaScript('document.getElementById("log").textContent.length', true)) > 0;
    out.captureSize = await capture('capture-error.png');
  } catch (err) {
    out.captureError = String(err);
  }
  writeSelfTest(out);
  quitting = true;
  app.quit();
}

function writeSelfTest(result) {
  try {
    fs.mkdirSync(SELFTEST_DIR, { recursive: true });
    fs.writeFileSync(path.join(SELFTEST_DIR, 'result.json'), JSON.stringify(result, null, 1));
  } catch (e) {
    console.error('[selftest]', e);
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for `cond` (polled), at most `ms`; resolves to whether it held. */
async function waitFor(cond, ms = 60_000, every = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await wait(every);
  }
  return false;
}

/** "Restart the server" from the page: a new server process, and the window back on the same page. */
async function selfTestRestart() {
  const r = { ok: false };
  try {
    const js = (code) => win.webContents.executeJavaScript(code, true);
    await js('history.replaceState(null, "", "/#selftest-restart"); 1');
    const before = { pid: server && server.pid, url: win.webContents.getURL() };
    r.info = await js('window.scDesktop.serverInfo()');
    const t0 = Date.now();
    // Not awaited in the page: the page goes away while the server restarts.
    void js('window.scDesktop.restartServer(); 1').catch(() => {});
    r.sawSplash = await waitFor(() => isSplashUrl(win.webContents.getURL()), 10_000, 50);
    r.splashText = r.sawSplash ? await js('document.getElementById("status").textContent').catch(() => '') : '';
    r.back = await waitFor(() => !restarting && !!server && server.pid !== before.pid && isAppUrl(win.webContents.getURL()));
    r.ms = Date.now() - t0;
    r.newPid = server && server.pid !== before.pid;
    r.oldGone = !!before.pid && !pidAlive(before.pid);
    r.page = win.webContents.getURL();
    // (Informational: the app may rewrite its own address once loaded.)
    r.samePage = r.page.includes('selftest-restart');
    r.ok = !!(r.info && r.info.owned && r.sawSplash && r.back && r.newPid && r.oldGone);
  } catch (e) {
    r.error = String((e && e.stack) || e);
  }
  return r;
}

/**
 * The server goes away (killed), the window shows "stopped"; a server started for the same data
 * from elsewhere is picked up without a click.
 */
async function selfTestReconnect() {
  const r = { ok: false };
  let other;
  try {
    const old = server;
    process.kill(old.pid);
    r.stopped = await waitFor(() => shellStatus.state === 'stopped' && isSplashUrl(win.webContents.getURL()), 20_000);
    r.watchText = await win.webContents.executeJavaScript('document.getElementById("watching").textContent', true).catch(() => '');
    // Started "by hand", as from a terminal: the shell did not start this one.
    const { spawn } = require('node:child_process');
    const { serverCommand } = require('./server-control.cjs');
    const { node, entry } = await serverCommand();
    const args = [entry.file, ...serverArgs()];
    if (process.env.SUPER_CODEX_PORT) args.push('--port', process.env.SUPER_CODEX_PORT);
    other = spawn(node.file, args, { cwd: ROOT, env: { ...process.env, ...node.env }, windowsHide: true, stdio: 'ignore' });
    r.reconnected = await waitFor(() => !!server && !server.owned && isAppUrl(win.webContents.getURL()), 60_000, 500);
    r.external = !!server && !server.owned;
    // A server the shell did not start cannot be restarted from it.
    r.restartRefused = await win.webContents.executeJavaScript('window.scDesktop.restartServer()', true).catch((e) => String(e));
    r.ok = !!(r.stopped && r.reconnected && r.external && r.restartRefused && r.restartRefused.reason === 'external');
  } catch (e) {
    r.error = String((e && e.stack) || e);
  } finally {
    // Ours to stop after all: the test started it.
    if (other && !other.killed) {
      try {
        other.stdin && other.stdin.end();
        process.kill(other.pid);
      } catch {
        /* gone */
      }
    }
  }
  return r;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runSelfTest() {
  const out = { ok: false, switches: appliedSwitches, electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, controls: currentControls, url: '', serverOwned: !!(server && server.owned), checks: {}, processes: [] };
  try {
    const wc = win.webContents;
    await wait(1200);
    out.url = wc.getURL();
    const js = (code) => wc.executeJavaScript(code, true);
    const c = out.checks;
    c.bridgeType = await js('typeof window.scDesktop');
    c.platform = await js('window.scDesktop.platform');
    c.version = await js('window.scDesktop.version');
    c.methods = await js('["minimize","toggleMaximize","close","isMaximized","onMaximizeChange","pickFolder","openExternal","showInFolder","setControls"].filter(function(k){return typeof window.scDesktop[k]!=="function"})');
    c.nodeLeak = await js('typeof require + "/" + typeof process');
    await js('window.__max = []; window.__off = window.scDesktop.onMaximizeChange(function(v){ window.__max.push(v); }); 1');
    const before = win.isMaximized();
    await js('window.scDesktop.toggleMaximize(); 1');
    await wait(900);
    c.toggledOnce = win.isMaximized() !== before;
    c.isMaximizedMatches = (await js('window.scDesktop.isMaximized()')) === win.isMaximized();
    await js('window.scDesktop.toggleMaximize(); 1');
    await wait(900);
    c.toggledBack = win.isMaximized() === before;
    c.maximizeEvents = await js('window.__max.slice()');
    c.unsubscribeIsFunction = (await js('typeof window.__off')) === 'function';
    // After unsubscribing, a further change must not reach the callback.
    await js('window.__off(); window.scDesktop.toggleMaximize(); 1');
    await wait(900);
    c.unsubscribed = (await js('window.__max.length')) === c.maximizeEvents.length;
    await js('window.scDesktop.toggleMaximize(); 1');
    await wait(900);
    await js('window.scDesktop.minimize(); 1');
    await wait(700);
    c.minimized = win.isMinimized();
    win.restore();
    await wait(500);
    c.pickFolder = await js('window.scDesktop.pickFolder()');
    await js('window.scDesktop.openExternal("https://example.com/x"); window.scDesktop.openExternal("file:///C:/Windows/win.ini"); window.scDesktop.openExternal("javascript:alert(1)"); 1');
    await js(`window.scDesktop.showInFolder(${JSON.stringify(path.join(ROOT, 'package.json'))}); window.scDesktop.showInFolder("Z:/definitely/not/here"); 1`);
    await js('window.scDesktop.setControls("mac"); 1');
    await wait(300);
    c.externalOpened = selftest.external.slice();
    c.shownInFolder = selftest.shown.slice();
    // Navigation must stay inside the app; an outside link is handed to the browser instead.
    await js('location.href = "https://example.org/outside"; 1');
    await wait(500);
    c.stayedInApp = wc.getURL() === out.url;
    c.externalAfterNav = selftest.external.slice();
    // Informational: how the page uses the frameless window (drag regions, its own window buttons).
    c.page = await js(`(function(){
      var region = function(el){ var cs = getComputedStyle(el); return cs.getPropertyValue('app-region') || cs.getPropertyValue('-webkit-app-region') || ''; };
      var out = { bodyClass: document.body.className, drag: [], lights: null };
      var all = document.querySelectorAll('body *');
      for (var i = 0; i < all.length && out.drag.length < 12; i++) {
        if (region(all[i]) !== 'drag' || (all[i].parentElement && region(all[i].parentElement) === 'drag')) continue;
        var r = all[i].getBoundingClientRect();
        out.drag.push((all[i].tagName.toLowerCase() + '.' + String(all[i].className).split(' ').join('.')).slice(0, 50) + ' @' + Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
      }
      var t = document.querySelector('.traffic');
      if (t) { var b = t.getBoundingClientRect(); out.lights = { region: region(t), x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; }
      return out;
    })()`);
    // Permissions as the page sees them: microphone yes, the rest no.
    c.permissions = await js(`Promise.all(["microphone","camera","geolocation","notifications"].map(function(n){return navigator.permissions.query({name:n}).then(function(s){return n+"="+s.state},function(e){return n+"=error"})}))`);
    // A second launch must hand over to this instance and exit.
    // (Asynchronously: the first instance's main thread has to answer the second one.)
    const { spawn } = require('node:child_process');
    const env = { ...process.env };
    delete env.SUPER_CODEX_DESKTOP_SELFTEST;
    const t0 = Date.now();
    const secondExit = await new Promise((resolve) => {
      const p = spawn(process.execPath, [__dirname], { env, windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => {
        p.kill();
        resolve('timeout');
      }, 20_000);
      p.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      p.on('error', () => resolve('spawn-error'));
    });
    await wait(500);
    c.secondInstance = { exitCode: secondExit, ms: Date.now() - t0, handedOver: selftest.secondInstance > 0 };
    win.focus();
    await wait(400);
    c.captureSize = await capture('capture.png');
    out.processes = processList();
    out.bounds = win.getBounds();
    // Switching the window-button style swaps the window (frameless <-> Windows caption-button overlay).
    if (!IS_MAC) {
      const swapTo = async (style) => {
        const before = win;
        await win.webContents.executeJavaScript(`window.scDesktop.setControls(${JSON.stringify(style)}); 1`, true);
        for (let i = 0; i < 40 && (win === before || swapping); i++) await wait(150);
        await wait(600);
        return { swapped: win !== before && before.isDestroyed(), visible: win.isVisible(), controls: currentControls, saved: state.controls, bridge: await win.webContents.executeJavaScript('typeof window.scDesktop', true), url: win.webContents.getURL() === out.url };
      };
      c.swapNative = await swapTo('native');
      c.nativeCaptureSize = await capture('capture-native.png');
      c.swapMac = await swapTo('mac');
    }
    let serverChecks = true;
    if (process.env.SUPER_CODEX_DESKTOP_SELFTEST_RESTART === '1') {
      c.restart = await selfTestRestart();
      c.reconnect = await selfTestReconnect();
      serverChecks = c.restart.ok && c.reconnect.ok;
    }
    out.ok = serverChecks && c.bridgeType === 'object' && c.methods.length === 0 && c.nodeLeak === 'undefined/undefined' && c.toggledOnce && c.toggledBack && c.isMaximizedMatches && c.unsubscribed && c.minimized && c.stayedInApp && c.secondInstance.handedOver && c.secondInstance.exitCode === 0;
  } catch (e) {
    out.error = String((e && e.stack) || e);
  }
  writeSelfTest(out);
  const hold = Number(process.env.SUPER_CODEX_DESKTOP_SELFTEST_HOLD || 0);
  if (hold > 0) await wait(hold);
  if (process.env.SUPER_CODEX_DESKTOP_SELFTEST_KEEP === '1') return;
  // Close the way a user would: through the page's own close button.
  try {
    await win.webContents.executeJavaScript('window.scDesktop.close(); 1', true);
  } catch {
    app.quit();
  }
}

// ───────────── lifecycle ─────────────

app.on('second-instance', () => {
  selftest.secondInstance++;
  // Started again while sitting in the tray (the shortcut, usually): that is asking for the window.
  showWindow();
});

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

app.whenReady().then(() => {
  if (IS_MAC) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]),
    );
  } else Menu.setApplicationMenu(null);

  // Only the app itself may ask for anything, and only for what it needs: the microphone
  // (dictation), writing to the clipboard (copy buttons) and element fullscreen. Everything
  // else — camera, screen capture, location, devices… — is denied. Notifications ("turn finished")
  // follow the app's own Notifications setting; `"allowNotifications": false` in desktop.json
  // turns them off whatever that setting says.
  const allowed = (permission, url, details) => {
    if (!isAppUrl(url)) return false;
    if (permission === 'media') {
      const types = details?.mediaTypes ?? (details?.mediaType ? [details.mediaType] : []);
      return types.length > 0 && types.every((x) => x === 'audio');
    }
    if (permission === 'notifications') return typeof state.allowNotifications === 'boolean' ? state.allowNotifications : settings()?.notifications !== false;
    return permission === 'fullscreen' || permission === 'clipboard-sanitized-write';
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => callback(allowed(permission, details?.requestingUrl || wc?.getURL() || '', details)));
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin, details) => allowed(permission, origin || details?.requestingUrl || wc?.getURL() || '', details));
  session.defaultSession.setDevicePermissionHandler(() => false);

  if (settings()?.desktop?.closeToTray) ensureTray();
  win = createWindow();
  void win.loadFile(SPLASH).then(() => start());
});

app.on('window-all-closed', () => {
  // No window is not the end when one is being swapped, or when the app sits in the tray.
  if (swapping || (parked && tray && !quitting)) return;
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
});

app.on('will-quit', (e) => {
  if (serverStopped || !server || !server.owned) return;
  // Give the server the chance to flush its state before the process tree goes away.
  e.preventDefault();
  stopServer().finally(() => app.exit(0));
});
