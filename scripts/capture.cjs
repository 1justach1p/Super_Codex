'use strict';

// Renders a page in an off-screen Electron window and saves what it looks like, without
// putting a window on the desktop. Used to compare the interface with reference pictures
// and to look at animations frame by frame.
//
//   electron scripts/capture.cjs --url=http://127.0.0.1:4680 --out=shot.png
//       [--width=1290 --height=808] [--scale=1] [--wait=2500]
//       [--storage=key=json ...]        localStorage entries set before the app starts
//       [--css=<file> ...]              extra style sheets for this capture only (a stand-in font,
//                                       for instance, to compare with a picture taken elsewhere)
//       [--js="code"]                   run in the page before capturing (may return a promise)
//       [--frames=6 --interval=60]      after --js, save shot-0.png … shot-5.png this far apart
//       [--phone]                       a phone browser's user agent
//       [--desktop]                     expose the desktop bridge, so the window buttons are drawn
//       [--cookie=name=value]           a cookie for the page's origin
//       [--dump]                        print the result of --js as JSON
//       [--window]                      a real (briefly visible) window instead of an off-screen one
//       [--profile=<dir>]               keep the browser profile in this folder between runs

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, session } = require('electron');

// Options are written `--name=value`: a bare URL or path after a switch would be taken by
// Chromium for a page to open, and the process then quits before running this script.
const argv = process.argv.slice(2);
const many = (name) => argv.filter((a) => a.startsWith(`--${name}=`)).map((a) => a.slice(name.length + 3));
const one = (name, fallback) => many(name)[0] ?? fallback;
const has = (name) => argv.includes(`--${name}`);

const url = one('url');
const out = path.resolve(one('out', 'capture.png'));
const width = Number(one('width', 1290));
const height = Number(one('height', 808));
const scale = Number(one('scale', 1));
const wait = Number(one('wait', 2500));
const frames = Number(one('frames', 1));
const interval = Number(one('interval', 60));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!url) {
  console.error('--url is required');
  process.exit(2);
}

// `--window` draws in a real window, through the same text pipeline as the desktop app (with
// MacType when it is installed); the default is an off-screen surface nobody sees.
const real = has('window');
app.commandLine.appendSwitch('force-device-scale-factor', String(scale));
// Pages under test are on this machine or this network: never route them through a system proxy.
app.commandLine.appendSwitch('no-proxy-server');
if (real) require('../desktop/chromium-flags.cjs').applyToElectron(app, {});
else app.commandLine.appendSwitch('disable-gpu');
// Its own profile, so nothing is shared with the real desktop app. `--profile=<dir>` keeps one
// across runs (cookies, storage), the way a phone's browser stays paired.
const ownProfile = !one('profile');
const profileDir = ownProfile ? path.join(app.getPath('temp'), `sc-capture-${process.pid}`) : path.resolve(one('profile'));
app.setPath('userData', profileDir);
// A throwaway profile is removed again when the process ends. Chromium's helper processes can
// still hold it at that moment, so whatever an earlier run left behind is cleared here first.
if (ownProfile) {
  try {
    const tmp = app.getPath('temp');
    for (const name of fs.readdirSync(tmp)) {
      if (!/^sc-capture-\d+$/.test(name) || name === path.basename(profileDir)) continue;
      const dir = path.join(tmp, name);
      if (Date.now() - fs.statSync(dir).mtimeMs > 60_000) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* best effort: they are in the temp folder */
  }
}
process.on('exit', () => {
  if (!ownProfile) return;
  try {
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* still locked: the next run removes it */
  }
});

// The page asks these of the desktop shell; a picture needs no real answers.
ipcMain.handle('sc:is-maximized', () => false);
ipcMain.handle('sc:pick-folder', () => null);
for (const ch of ['sc:minimize', 'sc:toggle-maximize', 'sc:close', 'sc:open-external', 'sc:show-in-folder', 'sc:set-controls']) ipcMain.on(ch, () => {});

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width,
    height,
    show: real,
    frame: false,
    useContentSize: true,
    skipTaskbar: true,
    focusable: !real,
    backgroundColor: '#111313',
    // An off-screen surface does not follow `force-device-scale-factor`: it is told its scale here.
    webPreferences: { offscreen: real ? false : { deviceScaleFactor: scale }, sandbox: true, contextIsolation: true, preload: has('desktop') ? path.join(__dirname, '..', 'desktop', 'preload.cjs') : undefined, additionalArguments: ['--sc-version=capture'] },
  });
  const wc = win.webContents;
  if (!real) wc.setFrameRate(60);
  if (has('phone')) {
    // A phone browser's user agent; the narrow window itself gives the phone layout.
    // (Device and touch emulation crash or stall an off-screen window, so they are left out.)
    wc.setUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36');
  }
  const origin = new URL(url).origin;
  for (const c of many('cookie')) {
    const eq = c.indexOf('=');
    await session.defaultSession.cookies.set({ url: origin, name: c.slice(0, eq), value: c.slice(eq + 1) });
  }
  const storage = many('storage');
  if (storage.length) {
    // Set before the app's own scripts read them: load a blank page of the same origin first.
    await wc.loadURL(`${origin}/manifest.webmanifest`).catch(() => {});
    for (const s of storage) {
      const eq = s.indexOf('=');
      await wc.executeJavaScript(`localStorage.setItem(${JSON.stringify(s.slice(0, eq))}, ${JSON.stringify(s.slice(eq + 1))})`);
    }
  }
  try {
    await wc.loadURL(url);
  } catch (e) {
    console.error(`could not load ${url}: ${e && e.message}`);
    app.exit(1);
    return;
  }
  // As the last style sheet of the page itself, so that a rule here wins over the page's rule of
  // the same weight (a sheet injected by the browser would lose to it, silently).
  for (const file of many('css')) {
    const css = fs.readFileSync(path.resolve(file), 'utf8');
    await wc.executeJavaScript(`(() => { const s = document.createElement('style'); s.dataset.capture = '1'; s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s); })()`, true);
  }
  await sleep(wait);
  let result;
  const js = one('js');
  if (js) result = await wc.executeJavaScript(`(async () => { ${js} })()`, true).catch((e) => ({ error: String(e) }));
  const shot = async (file) => fs.writeFileSync(file, (await wc.capturePage()).toPNG());
  if (frames <= 1) {
    if (js) await sleep(Number(one('settle', 400)));
    await shot(out);
  } else {
    const ext = path.extname(out);
    // (`slice(0, -0)` would be empty: an --out without extension keeps its whole name.)
    const stem = ext ? out.slice(0, -ext.length) : out;
    for (let i = 0; i < frames; i++) {
      await shot(`${stem}-${i}${ext}`);
      await sleep(interval);
    }
  }
  if (has('dump')) console.log(JSON.stringify(result ?? null));
  // Leave the way an app does: `app.exit()` cuts the helper processes loose (the network service
  // stays behind as an orphan on Windows), `app.quit()` lets them shut down with us.
  win.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 4000).unref();
});
