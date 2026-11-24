'use strict';

// Starting, finding and stopping the Super Codex server. Shared by the Electron shell
// (main.cjs) and the browser-window fallback (browser-app.mjs).

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { serverEntry } = require('../bin/server-entry.cjs');

const ROOT = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Same rule as server/paths.ts: SUPER_CODEX_HOME or ~/.super-codex. */
function dataHome() {
  return path.resolve(expandHome(process.env.SUPER_CODEX_HOME || path.join(os.homedir(), '.super-codex')));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.writeFileSync(file, JSON.stringify(value, null, 1));
    } catch {
      /* preferences are best-effort */
    }
  }
}

function readSettings() {
  return readJson(path.join(dataHome(), 'settings.json'), {});
}

/** Port given through SUPER_CODEX_PORT, if valid. */
function envPort() {
  const env = Number(process.env.SUPER_CODEX_PORT);
  return Number.isInteger(env) && env > 0 && env < 65536 ? env : undefined;
}

function configuredPort() {
  const env = envPort();
  if (env) return env;
  const p = Number(readSettings()?.lan?.port);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 4680;
}

/** Resolves to the server's status object when a Super Codex server answers on `port`. */
function probe(port, timeoutMs = 900) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/auth/status', timeout: timeoutMs, headers: { accept: 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        if (body.length < 4096) body += d;
      });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          // Make sure it is our server and not something else that happens to listen here.
          resolve(res.statusCode === 200 && typeof j.version === 'string' && 'authorized' in j ? j : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function versionAtLeast(v, major, minor) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(v));
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a > major || (a === major && b >= minor);
}

/** Node can run the server's TypeScript sources directly from 22.18 (and 23.6+). */
function runsTypeScript(version) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(version));
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major >= 24;
}

function which(cmd) {
  const exts = IS_WIN ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

function nodeVersion(file) {
  try {
    const r = spawnSync(file, ['-p', 'process.versions.node'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    return r.status === 0 ? r.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The built server is plain JavaScript: any Node 22 runs it. */
function runsBuild(version) {
  return versionAtLeast(version, 22, 0);
}

/**
 * The Node binary that will run the server: SUPER_CODEX_NODE, then `node` on PATH, then
 * (inside Electron) Electron's own Node. `accept` says which versions will do: by default
 * those that run the TypeScript sources, for the built server any Node 22.
 */
function findNode(accept = runsTypeScript) {
  const tried = [];
  const candidates = [];
  if (process.env.SUPER_CODEX_NODE) candidates.push(process.env.SUPER_CODEX_NODE);
  // Outside Electron we are already running in a suitable Node.
  if (!process.versions.electron) candidates.push(process.execPath);
  const onPath = which('node');
  if (onPath && !/\.cmd$/i.test(onPath)) candidates.push(onPath);
  for (const file of candidates) {
    const v = file === process.execPath && !process.versions.electron ? process.versions.node : nodeVersion(file);
    tried.push(`${file} (${v ?? 'not runnable'})`);
    if (v && accept(v)) return { file, version: v, env: {}, tried };
  }
  if (process.versions.electron && accept(process.versions.node)) {
    return { file: process.execPath, version: process.versions.node, env: { ELECTRON_RUN_AS_NODE: '1' }, tried };
  }
  return { file: undefined, version: undefined, env: {}, tried };
}

/**
 * What to start and with which Node: the built server when it is up to date (building it
 * first when it is not), otherwise the TypeScript sources, which need a newer Node.
 */
function serverCommand() {
  const any = findNode(runsBuild);
  let entry = { file: path.join(ROOT, 'server', 'main.ts'), built: false };
  if (any.file) {
    try {
      entry = serverEntry(ROOT, { node: any.file, env: any.env });
    } catch (e) {
      entry.note = e.message;
    }
  }
  if (entry.built) return { node: any, entry };
  return { node: findNode(runsTypeScript), entry };
}

function rotateLog(file) {
  try {
    if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
  } catch {
    /* no log yet */
  }
}

/**
 * Find a running server or start one.
 * @returns {Promise<{url: string, port: number, owned: boolean, stop(): Promise<void>, logTail(): string, onExit(cb: (code: number|null) => void): void}>}
 */
async function ensureServer(opts = {}) {
  const want = configuredPort();
  // The server moves up to the next free port when its own is taken, so look a little further.
  for (let p = want; p < want + 6; p++) {
    if (await probe(p)) return { url: `http://127.0.0.1:${p}`, port: p, owned: false, stop: async () => {}, logTail: () => '', onExit: () => {} };
  }

  const { node, entry } = serverCommand();
  if (!node.file) {
    const e = new Error(`Node.js 22.18 or newer is required to run the Super Codex server.\nLooked at: ${node.tried.join('; ') || 'nothing on PATH'}\nInstall a current Node.js, or set SUPER_CODEX_NODE to its path.`);
    e.code = 'NO_NODE';
    throw e;
  }

  const logDir = path.join(dataHome(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'server.log');
  rotateLog(logFile);
  const log = fs.createWriteStream(logFile, { flags: 'a' });
  log.on('error', () => {});
  log.write(`\n===== ${new Date().toISOString()}  starting server with ${node.file} (Node ${node.version}), ${entry.built ? 'built' : 'from sources'}${entry.note ? ` — ${entry.note}` : ''} =====\n`);

  const env = { ...process.env, ...node.env, SUPER_CODEX_EXIT_ON_STDIN_CLOSE: '1' };
  // Electron's own switches must not leak into a plain Node process.
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;

  const args = [entry.file, ...(opts.args || [])];
  // The server itself does not read SUPER_CODEX_PORT; hand it over explicitly.
  if (envPort() && !args.some((a) => a === '--port' || a === '-p' || a.startsWith('--port='))) args.push('--port', String(envPort()));
  const child = spawn(node.file, args, { cwd: ROOT, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});

  let tail = '';
  let exited = false;
  let exitCode = null;
  const exitListeners = [];
  const keep = (s) => {
    tail = (tail + s).slice(-6000);
    log.write(s);
    if (opts.onLog) opts.onLog(s);
  };

  const ready = new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, Object.assign(new Error('The server did not become ready within 45 seconds.'), { code: 'TIMEOUT' })), 45_000);
    // Belt and braces: besides reading the banner, poll the expected ports.
    const poll = setInterval(async () => {
      for (let p = want; p < want + 6; p++) {
        if (await probe(p, 500)) return finish(resolve, p);
      }
    }, 700);
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      keep(s);
      buf = (buf + s).slice(-4000);
      const m = /This computer:\s+https?:\/\/localhost:(\d+)/.exec(buf);
      if (m) finish(resolve, Number(m[1]));
    });
    child.stderr.on('data', (d) => keep(d.toString('utf8')));
    child.on('error', (e) => {
      keep(`\n[spawn error] ${e.message}\n`);
      finish(reject, Object.assign(new Error(`Could not start the server: ${e.message}`), { code: 'SPAWN' }));
    });
    child.on('close', (code) => {
      exited = true;
      exitCode = code;
      log.write(`\n===== server exited with code ${code} =====\n`);
      finish(reject, Object.assign(new Error(`The server stopped while starting (exit code ${code}).`), { code: 'EXITED' }));
      for (const cb of exitListeners) {
        try {
          cb(code);
        } catch {
          /* listener errors are not ours */
        }
      }
    });
  });

  const stop = () =>
    new Promise((resolve) => {
      if (exited) return resolve();
      const hard = setTimeout(() => {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 8000);
      child.once('close', () => {
        clearTimeout(hard);
        resolve();
      });
      // Closing stdin asks the server for a graceful shutdown (it flushes its state first).
      try {
        child.stdin.end();
      } catch {
        child.kill();
      }
    });

  let port;
  try {
    port = await ready;
  } catch (e) {
    e.logTail = tail;
    e.logFile = logFile;
    if (!exited) await stop();
    throw e;
  }
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    owned: true,
    stop,
    logTail: () => tail,
    logFile,
    get exited() {
      return exited;
    },
    get exitCode() {
      return exitCode;
    },
    onExit: (cb) => {
      if (exited) cb(exitCode);
      else exitListeners.push(cb);
    },
  };
}

module.exports = { ROOT, IS_WIN, dataHome, readJson, writeJson, readSettings, configuredPort, envPort, probe, findNode, serverCommand, runsTypeScript, runsBuild, versionAtLeast, which, ensureServer };
