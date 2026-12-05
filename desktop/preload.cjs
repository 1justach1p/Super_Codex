'use strict';

// Runs in the page's (sandboxed, context-isolated) renderer before any page script.
// Exposes `window.scDesktop` exactly as declared in shared/desktop.ts.

const { contextBridge, ipcRenderer } = require('electron');

function arg(name) {
  const prefix = `--sc-${name}=`;
  const hit = (process.argv || []).find((a) => typeof a === 'string' && a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

contextBridge.exposeInMainWorld('scDesktop', {
  platform: process.platform,
  version: arg('version') || '0.0.0',
  minimize: () => ipcRenderer.send('sc:minimize'),
  toggleMaximize: () => ipcRenderer.send('sc:toggle-maximize'),
  close: () => ipcRenderer.send('sc:close'),
  isMaximized: () => ipcRenderer.invoke('sc:is-maximized'),
  onMaximizeChange: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, maximized) => cb(!!maximized);
    ipcRenderer.on('sc:maximize-change', handler);
    return () => ipcRenderer.removeListener('sc:maximize-change', handler);
  },
  pickFolder: (defaultPath) => ipcRenderer.invoke('sc:pick-folder', typeof defaultPath === 'string' ? defaultPath : undefined),
  openExternal: (url) => ipcRenderer.send('sc:open-external', String(url)),
  showInFolder: (target) => ipcRenderer.send('sc:show-in-folder', String(target)),
  openPath: (target) => ipcRenderer.invoke('sc:open-path', String(target)),
  setControls: (style) => ipcRenderer.send('sc:set-controls', style === 'native' ? 'native' : 'mac'),
  restartServer: () => ipcRenderer.invoke('sc:restart-server'),
  serverInfo: () => ipcRenderer.invoke('sc:server-info'),
});

// The shell's own start-up / error page (a local file) gets a little more: status updates and a retry button.
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('scShell', {
    retry: () => ipcRenderer.send('sc:shell-retry'),
    quit: () => ipcRenderer.send('sc:shell-quit'),
    openLog: () => ipcRenderer.send('sc:shell-open-log'),
    onStatus: (cb) => {
      if (typeof cb !== 'function') return;
      ipcRenderer.on('sc:shell-status', (_event, status) => cb(status));
      ipcRenderer.send('sc:shell-ready');
    },
  });
}
