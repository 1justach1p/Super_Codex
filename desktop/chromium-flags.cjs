'use strict';

// Chromium switches shared by the Electron shell and the browser-window fallback.
//
// MacType renders text in Chromium-based windows through its DirectWrite hooks: its DLL has
// to be loaded into the *renderer* processes, where Skia asks DirectWrite to rasterise glyphs.
// Chromium restricts renderers to Microsoft-signed DLLs ("renderer code integrity").
//
// What was measured (Windows 10 LTSC, MacType 2021.1 in tray mode, HookChildProcesses=1):
//  - Electron 45 / Chromium 156 no longer has the RendererCodeIntegrity feature (the name is
//    absent from electron.exe), so the switch below is a harmless no-op there. Renderers still
//    end up with "Microsoft-signed only", but that policy is applied *after* start-up, and
//    MacType injects its DLL into each child process when it is created — so MacType64.dll is
//    loaded in the renderer with or without the switch.
//  - Chrome 157 behaves like Electron (MacType in the renderers). Edge 157 does not: its
//    renderers stay "Microsoft-signed only" without MacType, switch or not — which is why
//    browser-app.mjs prefers Chrome when MacType support is on.
// The switch is kept because it is harmless and still helps Chromium builds that have the
// feature. The sandbox itself always stays on. See docs/desktop.md.

const IS_WIN = process.platform === 'win32';

/** MacType support is on by default on Windows; SUPER_CODEX_NO_MACTYPE=1 or `"mactype": false` in desktop.json turns it off. */
function mactypeEnabled(state) {
  if (!IS_WIN) return false;
  if (process.env.SUPER_CODEX_NO_MACTYPE === '1') return false;
  return !(state && state.mactype === false);
}

/** Features to pass to --disable-features. */
function disabledFeatures(state) {
  const list = [];
  if (mactypeEnabled(state)) list.push('RendererCodeIntegrity');
  return list;
}

/** Command-line arguments for a Chromium browser started in app mode. */
function browserArgs(state) {
  const args = [];
  const off = disabledFeatures(state);
  if (off.length) args.push(`--disable-features=${off.join(',')}`);
  return args;
}

/** Apply the switches to an Electron `app` before it is ready, merging with anything given on the command line. */
function applyToElectron(app, state) {
  const off = disabledFeatures(state);
  if (!off.length) return [];
  const existing = app.commandLine.getSwitchValue('disable-features');
  const merged = [...new Set([...(existing ? existing.split(',') : []), ...off].filter(Boolean))];
  app.commandLine.appendSwitch('disable-features', merged.join(','));
  return [`--disable-features=${merged.join(',')}`];
}

module.exports = { mactypeEnabled, disabledFeatures, browserArgs, applyToElectron };
